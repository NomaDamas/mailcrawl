import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import type { MailMessage, SourceReadFailure, SourceReadResult } from "./types.js";
import { redactDiagnostic } from "./redact.js";
import { hash } from "./util.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_READ_CONCURRENCY = 4;

export const DEFAULT_RETRY_ATTEMPTS = 3;

export const DEFAULT_RETRY_BASE_DELAY_MS = 250;

export const DEFAULT_READ_TIMEOUT_MS = 30_000;

export type HimalayaExec = (args: string[], maxBuffer: number, timeoutMs?: number) => Promise<{ stdout: string; stderr?: string }>;

export interface HimalayaCollectOptions {
  previous?: (providerKey: string) => string | undefined;
  checkpoint?: (message: MailMessage) => Promise<void>;
}

export interface HimalayaReadOptions {
  concurrency?: number;
  retryAttempts?: number;
  retryBaseDelayMs?: number;
  readTimeoutMs?: number;
  exec?: HimalayaExec;
}

export interface MailSource {
  collect(): Promise<SourceReadResult>;
  list(): Promise<MailMessage[]>;
}

export class FixtureSource implements MailSource {
  constructor(private readonly path: string) {}

  async collect(): Promise<SourceReadResult> {
    return { messages: await this.list(), failures: [], unchanged: 0 };
  }

  async list(): Promise<MailMessage[]> {
    const raw = await readFile(this.path, "utf8");
    return JSON.parse(raw) as MailMessage[];
  }
}

export class HimalayaSource implements MailSource {
  constructor(
    private readonly account: string,
    private readonly mailbox = "INBOX",
    private readonly backend?: string,
    private readonly pageSize = 1000,
    private readonly config?: string,
    private readonly readOptions: HimalayaReadOptions = {},
  ) {}

  async collect(options: HimalayaCollectOptions = {}): Promise<SourceReadResult> {
    return this.readPage(await this.envelopes(), options);
  }

  async list(): Promise<MailMessage[]> {
    const { messages, failures } = await this.collect();
    if (failures.length > 0) throw new Error(failures[0].error);
    return messages;
  }

  private async readPage(envelopes: HimalayaEnvelope[], options: HimalayaCollectOptions): Promise<SourceReadResult> {
    const keys = envelopes.map(envelopeKey);
    const sourceHashes = envelopes.map((envelope) => hash(JSON.stringify(envelope)));
    const rawMime = new Map<number, string>();
    const errors = new Map<number, Error>();
    const attempts = Math.max(1, Math.floor(this.readOptions.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS));
    const baseDelayMs = Math.max(0, this.readOptions.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
    const skipped = new Set(envelopes.map((_, index) => index).filter((index) => options.previous?.(keys[index]) === sourceHashes[index]));
    let pending = envelopes.map((_, index) => index).filter((index) => !skipped.has(index));
    const unchanged = skipped.size;
    for (let attempt = 1; attempt <= attempts && pending.length > 0; attempt += 1) {
      if (attempt > 1) await delay(baseDelayMs * 2 ** (attempt - 2));
      const failed: number[] = [];
      await mapWithConcurrency(pending, this.concurrency, async (index) => {
        let raw: string;
        try {
          raw = await this.read(keys[index]);
        } catch (error) {
          errors.set(index, error instanceof Error ? error : new Error(String(error)));
          failed.push(index);
          return;
        }
        rawMime.set(index, raw);
        if (options.checkpoint) {
          await options.checkpoint(envelopeMessage(this.account, this.mailbox, envelopes[index], keys[index], raw, sourceHashes[index]));
        }
      });
      pending = failed;
    }
    const messages: MailMessage[] = [];
    const failures: SourceReadFailure[] = [];
    envelopes.forEach((envelope, index) => {
      const raw = rawMime.get(index);
      if (raw !== undefined) {
        messages.push(envelopeMessage(this.account, this.mailbox, envelope, keys[index], raw, sourceHashes[index]));
        return;
      }
      if (skipped.has(index)) return;
      failures.push({ providerKey: keys[index], attempts, error: (errors.get(index) ?? new Error("message read failed")).message });
    });
    return { messages, failures, unchanged };
  }

  private get concurrency(): number {
    return Math.max(1, Math.floor(this.readOptions.concurrency ?? DEFAULT_READ_CONCURRENCY));
  }

  private async envelopes(): Promise<HimalayaEnvelope[]> {
    const args = this.baseArgs();
    args.push("envelope", "list", "--mailbox", this.mailbox, "--page-size", String(this.pageSize), "--json");
    const { stdout } = await this.run(args, 16 * 1024 * 1024, "envelope list");
    const payload = JSON.parse(stdout) as { envelopes?: HimalayaEnvelope[] };
    return payload.envelopes ?? (Array.isArray(payload) ? payload as unknown as HimalayaEnvelope[] : []);
  }

  private baseArgs(): string[] {
    const args = this.config ? ["-c", this.config, "-a", this.account] : ["-a", this.account];
    if (this.backend) args.push("-b", this.backend);
    return args;
  }

  private async read(id: string): Promise<string> {
    const args = this.baseArgs();
    args.push("--json", "message", "read", id, "--raw");
    const { stdout } = await this.run(args, 32 * 1024 * 1024, "message read", Math.max(1, Math.floor(this.readOptions.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS)));
    const payload = JSON.parse(stdout) as { message?: unknown; data?: unknown };
    if (typeof payload.message === "string") return payload.message;
    if (typeof payload.data === "string") return Buffer.from(payload.data, "base64").toString("utf8");
    throw new Error("himalaya message read returned neither a raw message nor base64 data");
  }

  private run(args: string[], maxBuffer: number, operation: string, timeoutMs?: number): Promise<{ stdout: string }> {
    return runHimalaya(args, maxBuffer, operation, this.readOptions.exec, timeoutMs);
  }
}

export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  let stopped = false;
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(Array.from({ length: width }, async () => {
    while (!stopped) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index]);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  }));
  return results;
}

function envelopeKey(envelope: HimalayaEnvelope): string {
  return String(envelope.id ?? envelope.uid ?? envelope["message-id"] ?? envelope.messageId);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function envelopeMessage(account: string, mailbox: string, envelope: HimalayaEnvelope, providerKey: string, rawMime: string, sourceHash: string): MailMessage {
  return {
    accountId: account,
    mailbox,
    providerKey,
    messageId: envelope["message-id"] ?? envelope.messageId,
    inReplyTo: (envelope["in-reply-to"] ?? envelope.inReplyTo)?.[0],
    subject: envelope.subject ?? "",
    from: address(envelope.from),
    to: addresses(envelope.to),
    cc: addresses(envelope.cc),
    date: envelope.date ?? new Date(0).toISOString(),
    text: envelope.body ?? envelope.snippet ?? "",
    labels: strings(envelope.labels),
    flags: strings(envelope.flags),
    classifications: strings(envelope.classifications),
    rawMime,
    sourceHash,
  };
}

async function runHimalaya(args: string[], maxBuffer: number, operation: string, exec?: HimalayaExec, timeoutMs?: number): Promise<{ stdout: string }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const execution = (exec ?? defaultExec)(args, maxBuffer, timeoutMs);
    if (timeoutMs === undefined) return await execution;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`himalaya ${operation} timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    return await Promise.race([execution, deadline]);
  } catch (error) {
    if (timeoutMs !== undefined && (error as { killed?: unknown } | null | undefined)?.killed === true) {
      throw new Error(`himalaya ${operation} timed out after ${timeoutMs}ms`);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`himalaya ${operation} failed: ${redactDiagnostic(detail)}${stderrDetail(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

function stderrDetail(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null | undefined)?.stderr;
  if (typeof stderr !== "string") return "";
  const text = stderr.trim();
  if (!text) return "";
  return `: ${String(redactDiagnostic(text.length > 2_000 ? `${text.slice(0, 2_000)} [truncated]` : text))}`;
}

const defaultExec: HimalayaExec = (args, maxBuffer, timeoutMs) => execFileAsync("himalaya", args, { maxBuffer, timeout: timeoutMs, killSignal: "SIGKILL" });

interface HimalayaEnvelope {
  id?: string | number;
  uid?: string | number;
  "message-id"?: string;
  "in-reply-to"?: string[];
  messageId?: string;
  inReplyTo?: string[];
  subject?: string;
  from?: unknown;
  to?: unknown;
  cc?: unknown;
  date?: string;
  body?: string;
  snippet?: string;
  labels?: unknown;
  flags?: unknown;
  classifications?: unknown;
}

function address(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.length ? address(value[0]) : "";
  if (value && typeof value === "object") {
    if ("email" in value && typeof value.email === "string") return value.email;
    if ("addr" in value && typeof value.addr === "string") return value.addr;
  }
  return "";
}

function addresses(value: unknown): string[] {
  if (!Array.isArray(value)) return value ? [address(value)] : [];
  return value.map(address).filter(Boolean);
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      result.push(item);
      continue;
    }
    if (item && typeof item === "object") {
      if ("iana" in item && typeof item.iana === "string" && item.iana.length > 0) {
        result.push(item.iana);
        continue;
      }
      if ("raw" in item && typeof item.raw === "string" && item.raw.length > 0) {
        result.push(item.raw);
        continue;
      }
      if ("name" in item && typeof item.name === "string" && item.name.length > 0) {
        result.push(item.name);
        continue;
      }
    }
  }
  return result;
}
