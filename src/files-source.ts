import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import type { FilesSnapshot, MailMessage, SourceFileSnapshot, SourceFileState, SourceReadFailure, SourceReadResult, UnlistedPath } from "./types.js";
import type { MailSource } from "./source.js";
import { parsedAttachments } from "./normalize.js";
import { makeId } from "./util.js";

export const MAX_MESSAGE_BYTES = 50 * 1024 * 1024;

export const MAX_BODY_CHARS = 1_000_000;

const MAIL_KIND_BY_EXTENSION: Record<string, "eml" | "emlx" | "mbox"> = {
  ".eml": "eml",
  ".emlx": "emlx",
  ".mbox": "mbox",
  ".mbx": "mbox",
};

const IGNORED_EXTENSIONLESS_NAMES = new Set([
  "msgfilterrules.dat",
  "popstate.dat",
  "filterlog.html",
  "folderCache.json",
  "panacea.dat",
  "virtualFolders.dat",
  "mailViews.dat",
]);

function mailKind(path: string): "eml" | "emlx" | "mbox" | undefined {
  const lowerName = basename(path).toLowerCase();
  if (lowerName.endsWith(".partial.emlx")) return "emlx";
  const extension = extname(path).toLowerCase();
  if (Object.hasOwn(MAIL_KIND_BY_EXTENSION, extension)) return MAIL_KIND_BY_EXTENSION[extension];
  return basename(path) === "mbox" && extname(dirname(path)).toLowerCase() === ".mbox" ? "mbox" : undefined;
}

const IGNORED_THUNDERBIRD_EXTENSIONS = new Set([
  ".msf",
  ".dat",
  ".json",
  ".html",
  ".htm",
  ".sqlite",
  ".db",
  ".wal",
  ".shm",
  ".plist",
  ".xml",
  ".log",
  ".txt",
  ".ini",
  ".rdf",
  ".sbd",
  ".wdseml",
  ".mozmsgs",
  ".tmp",
  ".bak",
  ".css",
  ".js",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".pdf",
  ".zip",
  ".gz",
]);

async function isExtensionlessMboxFile(path: string, size: number): Promise<boolean> {
  if (size <= 0) return false;
  const name = basename(path);
  if (name.startsWith(".") || IGNORED_EXTENSIONLESS_NAMES.has(name.toLowerCase())) return false;
  const ext = extname(name).toLowerCase();
  if (ext !== "" && IGNORED_THUNDERBIRD_EXTENSIONS.has(ext)) return false;
  let handle;
  try {
    handle = await open(path, "r");
    const sample = Buffer.alloc(Math.min(256, size));
    const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
    let view = sample.subarray(0, bytesRead);
    if (view.subarray(0, 3).equals(UTF8_BOM)) view = view.subarray(3);
    let offset = 0;
    while (offset < view.length && (view[offset] === CR || view[offset] === LF || view[offset] === 0x20 || view[offset] === 0x09)) {
      offset += 1;
    }
    return view.subarray(offset, offset + 5).equals(FROM_PREFIX);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function extractEmlxRaw(raw: Buffer): Buffer {
  const newline = raw.indexOf(LF);
  if (newline !== -1) {
    const firstLine = raw.subarray(0, newline).toString("ascii").trim();
    if (/^\d+$/u.test(firstLine)) {
      const byteLength = Number(firstLine);
      const bodyStart = newline + 1;
      if (byteLength > 0 && bodyStart + byteLength <= raw.length) {
        return raw.subarray(bodyStart, bodyStart + byteLength);
      }
      if (bodyStart < raw.length) {
        const rest = raw.subarray(bodyStart);
        const xmlIndex = rest.indexOf(XML_DECL);
        return xmlIndex > 0 ? rest.subarray(0, xmlIndex) : rest;
      }
    }
  }
  const xmlIndex = raw.indexOf(XML_DECL);
  return xmlIndex > 0 ? raw.subarray(0, xmlIndex) : raw;
}

function maildirMailboxName(filePath: string): string {
  const folderName = basename(dirname(dirname(filePath))).normalize("NFC");
  if (folderName.startsWith(".")) {
    const cleaned = folderName.replace(/^\.+/u, "").replace(/\.+/gu, "/").trim();
    if (cleaned.length > 0) return cleaned;
  }
  if (/^maildir$/iu.test(folderName)) return "INBOX";
  return folderName || "INBOX";
}

function appleMailMailboxName(filePath: string): string {
  let cursor = dirname(filePath);
  for (let depth = 0; depth < 12; depth += 1) {
    const current = basename(cursor);
    if (current.toLowerCase().endsWith(".mbox")) {
      const stripped = current.slice(0, -5).normalize("NFC");
      if (stripped.length > 0) return stripped;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return (basename(dirname(filePath)) || "INBOX").normalize("NFC");
}

export interface FilesCheckpointBatch {
  accountId: string;
  rootKeys: string[];
  messages: MailMessage[];
  files: SourceFileSnapshot[];
}

export interface FilesCollectOptions {
  checkpoint?: (batch: FilesCheckpointBatch) => Promise<void>;
  checkpointBatchSize?: number;
}

export interface FilesReadResult extends SourceReadResult {
  snapshot: FilesSnapshot;
  duplicates: string[];
  filesRead: number;
  messagesRead: number;
}

export interface FilesSourceOptions {
  paths: string[];
  account?: string;
  mailbox?: string;
  includeExtensionlessMbox?: boolean;
  previous?: (rootKey: string) => Map<string, SourceFileState>;
}

export class FilesSource implements MailSource {
  readonly account: string;

  constructor(private readonly options: FilesSourceOptions) {
    if (!options.paths.length) throw new Error("--path is required for files source");
    const first = resolve(options.paths[0]);
    this.account = options.account ?? (basename(first, extname(first)) || "files");
  }

  async collect(collectOptions?: FilesCollectOptions): Promise<FilesReadResult> {
    const messages: MailMessage[] = [];
    const failures: SourceReadFailure[] = [];
    const duplicates: string[] = [];
    const files: SourceFileSnapshot[] = [];
    const rootKeys: string[] = [];
    const unlisted: UnlistedPath[] = [];
    const seen = new Set<string>();
    const checkpoint = collectOptions?.checkpoint;
    const batchSize = Math.max(1, collectOptions?.checkpointBatchSize ?? 200);
    const pendingMessages: MailMessage[] = [];
    const pendingFiles: SourceFileSnapshot[] = [];
    let filesRead = 0;
    let messagesRead = 0;
    const flushBatch = async (): Promise<void> => {
      if (!checkpoint || (pendingMessages.length === 0 && pendingFiles.length === 0)) return;
      await checkpoint({
        accountId: this.account,
        rootKeys: [...rootKeys],
        messages: pendingMessages.splice(0),
        files: pendingFiles.splice(0),
      });
    };
    for (const input of this.options.paths) {
      const root = await resolveRoot(input);
      const rootKey = makeId(this.account, this.options.mailbox ?? "", root.path);
      rootKeys.push(rootKey);
      const previous = this.options.previous?.(rootKey) ?? new Map<string, SourceFileState>();
      const listing = await listMailFiles(root, this.options.includeExtensionlessMbox === true);
      for (const failure of listing.failures) {
        unlisted.push({ rootKey, relPath: failure.relPath });
        failures.push({ providerKey: failure.label, attempts: 1, error: failure.error });
      }
      for (const file of listing.files) {
        const stored = previous.get(file.relPath);
        const changed = !stored || stored.size !== file.size || stored.mtimeMs !== file.mtimeMs;
        const snapshot: SourceFileSnapshot = {
          rootKey, relPath: file.relPath, size: file.size, mtimeMs: file.mtimeMs,
          changed, status: "complete", messages: [],
          failures: changed ? [] : stored.failures, failedEntries: changed ? [] : stored.failedEntries,
        };
        const knownFailures = new Set(stored?.failedEntries ?? []);
        if (!changed) {
          files.push(snapshot);
          failures.push(...stored.failures);
          continue;
        }
        filesRead += 1;
        const mboxPath = basename(file.path) === "mbox" ? dirname(file.path) : file.path;
        const mailbox = (
          this.options.mailbox
          ?? (file.kind === "emlx"
            ? appleMailMailboxName(file.path)
            : file.kind === "maildir"
              ? maildirMailboxName(file.path)
              : file.kind === "eml"
                ? basename(dirname(file.path))
                : basename(mboxPath, extname(mboxPath)) || "files")
        ).normalize("NFC");
        const accept = (entry: ReadEntry): void => {
          if ("error" in entry) {
            if (entry.unreadable) snapshot.status = "unreadable";
            else if (entry.entryKey && !knownFailures.has(entry.entryKey) && snapshot.status === "complete") snapshot.status = "partial";
            if (entry.entryKey) snapshot.failedEntries.push(entry.entryKey);
            const failure = { providerKey: entry.label, attempts: 1, error: entry.error };
            snapshot.failures.push(failure);
            failures.push(failure);
            return;
          }
          snapshot.messages.push({ mailbox, providerKey: entry.message.providerKey });
          const scoped = `${mailbox}\0${entry.message.providerKey}`;
          if (seen.has(scoped)) {
            duplicates.push(entry.label);
            return;
          }
          seen.add(scoped);
          messagesRead += 1;
          const record: MailMessage = { ...entry.message, accountId: this.account, mailbox };
          if (checkpoint) pendingMessages.push(record);
          else messages.push(record);
        };
        if (file.kind === "eml" || file.kind === "maildir") await readEml(file, accept, false);
        else if (file.kind === "emlx") await readEml(file, accept, true);
        else await readMbox(file, accept);
        if (checkpoint) {
          pendingFiles.push(snapshot);
          files.push({
            rootKey: snapshot.rootKey,
            relPath: snapshot.relPath,
            size: snapshot.size,
            mtimeMs: snapshot.mtimeMs,
            changed: false,
            status: snapshot.status,
            messages: [],
            failures: snapshot.failures,
            failedEntries: snapshot.failedEntries,
          });
          if (pendingMessages.length >= batchSize || pendingFiles.length >= batchSize) {
            await flushBatch();
          }
        } else {
          files.push(snapshot);
        }
      }
    }
    await flushBatch();
    const snapshot = { accountId: this.account, authoritative: this.options.account !== undefined, rootKeys, files, unlisted };
    return { messages, failures, unchanged: 0, duplicates, snapshot, filesRead, messagesRead };
  }

  async list(): Promise<MailMessage[]> {
    const { messages, failures } = await this.collect();
    if (failures.length > 0) throw new Error(failures[0].error);
    return messages;
  }
}

interface MailFile {
  path: string;
  relPath: string;
  label: string;
  kind: "eml" | "emlx" | "mbox" | "maildir";
  size: number;
  mtimeMs: number;
}

interface WalkEntry {
  path: string;
  kind?: "maildir";
}

type ParsedEntry = Omit<MailMessage, "accountId" | "mailbox">;
type ReadEntry = { label: string; message: ParsedEntry } | { label: string; error: string; unreadable?: boolean; entryKey?: string };

async function resolveRoot(input: string): Promise<{ path: string; name: string; isFile: boolean }> {
  const name = basename(resolve(input));
  try {
    const path = await realpath(input);
    return { path, name, isFile: (await stat(path)).isFile() };
  } catch (error) {
    throw new Error(`--path ${name} cannot be read (${errorCode(error)})`);
  }
}

interface ListingFailure {
  relPath: string;
  label: string;
  error: string;
}

async function listMailFiles(
  root: { path: string; name: string; isFile: boolean },
  includeExtensionlessMbox = false,
): Promise<{ files: MailFile[]; failures: ListingFailure[] }> {
  const failures: ListingFailure[] = [];
  const relOf = (path: string): string => root.isFile ? basename(path) : relative(root.path, path).split(sep).join("/");
  const labelOf = (relPath: string): string => root.isFile ? relPath : relPath ? `${root.name}/${relPath}` : root.name;
  const fail = (path: string, what: string, error: unknown): void => {
    const relPath = relOf(path);
    failures.push({ relPath, label: labelOf(relPath), error: `${what} cannot be read (${errorCode(error)})` });
  };
  const walked: WalkEntry[] = root.isFile ? [{ path: root.path }] : await walkRoot(root.path, (path, error) => fail(path, "directory", error));
  const files: MailFile[] = [];
  for (const entry of walked) {
    const { path } = entry;
    let kind: MailFile["kind"] | undefined = entry.kind ?? mailKind(path);
    let info;
    if (!kind) {
      if (!includeExtensionlessMbox) continue;
      try {
        info = await stat(path);
      } catch (error) {
        fail(path, "file", error);
        continue;
      }
      if (!(await isExtensionlessMboxFile(path, info.size))) continue;
      kind = "mbox";
    } else {
      try {
        info = await stat(path);
      } catch (error) {
        fail(path, "file", error);
        continue;
      }
    }
    const relPath = relOf(path);
    files.push({ path, relPath, label: labelOf(relPath), kind, size: info.size, mtimeMs: info.mtimeMs });
  }
  return { files, failures };
}

async function readMaildirLeaf(directory: string, onError: (path: string, error: unknown) => void): Promise<WalkEntry[]> {
  let entries;
  try {
    entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    onError(directory, error);
    return [];
  }
  const output: WalkEntry[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const path = join(directory, entry.name);
    if (entry.isFile()) output.push({ path, kind: "maildir" });
    else if (entry.isSymbolicLink() && (await stat(path).catch(() => undefined))?.isFile()) output.push({ path, kind: "maildir" });
  }
  return output;
}

async function walkRoot(directory: string, onError: (path: string, error: unknown) => void): Promise<WalkEntry[]> {
  const leafName = basename(directory);
  if (leafName === "cur" || leafName === "new") {
    const parentEntries = await readdir(dirname(directory), { withFileTypes: true }).catch(() => []);
    const siblingDirs = new Set(parentEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
    if (siblingDirs.has("cur") && (siblingDirs.has("new") || siblingDirs.has("tmp"))) {
      return readMaildirLeaf(directory, onError);
    }
  }
  return walk(directory, onError);
}

async function walk(directory: string, onError: (path: string, error: unknown) => void): Promise<WalkEntry[]> {
  let entries;
  try {
    entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    onError(directory, error);
    return [];
  }
  const dirNames = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  const isMaildir = dirNames.has("cur") && (dirNames.has("new") || dirNames.has("tmp"));
  const output: WalkEntry[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (isMaildir && entry.isDirectory()) {
      if (entry.name === "tmp") continue;
      if (entry.name === "cur" || entry.name === "new") {
        output.push(...await readMaildirLeaf(path, onError));
        continue;
      }
    }
    if (entry.isDirectory()) output.push(...await walk(path, onError));
    else if (entry.isFile()) output.push({ path });
    else if (entry.isSymbolicLink() && mailKind(path) && (await stat(path).catch(() => undefined))?.isFile()) output.push({ path });
  }
  return output;
}

async function readEml(file: MailFile, accept: (entry: ReadEntry) => void, isEmlx: boolean): Promise<void> {
  if (file.size > MAX_MESSAGE_BYTES) {
    accept({ label: file.label, error: `message exceeds ${MAX_MESSAGE_BYTES} bytes` });
    return;
  }
  let raw: Buffer;
  try {
    raw = await readFile(file.path);
  } catch (error) {
    accept({ label: file.label, error: `file cannot be read (${errorCode(error)})`, unreadable: true });
    return;
  }
  accept(await parseEntry(file.label, isEmlx ? extractEmlxRaw(raw) : raw));
}

async function readMbox(file: MailFile, accept: (entry: ReadEntry) => void): Promise<void> {
  let ordinal = 0;
  let current: { lines: Buffer[]; bytes: number; envelope: string; oversize: boolean } | undefined;
  let previousBlank = true;
  let notMbox = false;

  const finish = async (): Promise<void> => {
    if (!current) return;
    const label = `${file.label}#${ordinal}`;
    const message = current;
    current = undefined;
    if (message.oversize) {
      accept({ label, error: `message exceeds ${MAX_MESSAGE_BYTES} bytes`, entryKey: `oversize:${message.envelope}` });
      return;
    }
    let raw = Buffer.concat(message.lines, message.bytes);
    if (raw.subarray(-4).equals(CRLF_CRLF)) raw = raw.subarray(0, -2);
    else if (raw.subarray(-2).equals(LF_LF)) raw = raw.subarray(0, -1);
    const entry = await parseEntry(label, raw, envelopeDate(message.envelope));
    accept("error" in entry ? { ...entry, entryKey: `sha256:${createHash("sha256").update(raw).digest("hex")}` } : entry);
  };

  const onLine = async (line: Buffer): Promise<void> => {
    if (ordinal === 0 && !current && line.subarray(0, 3).equals(UTF8_BOM)) line = line.subarray(3);
    const isSeparator = previousBlank && line.subarray(0, 5).equals(FROM_PREFIX);
    previousBlank = line.length === 1 ? line[0] === LF : line.length === 2 && line[0] === CR && line[1] === LF;
    if (isSeparator) {
      await finish();
      ordinal += 1;
      current = { lines: [], bytes: 0, envelope: line.toString("latin1").trim(), oversize: false };
      return;
    }
    if (!current) {
      if (!previousBlank) notMbox = true;
      return;
    }
    if (current.oversize) return;
    const content = isEscapedFrom(line) ? line.subarray(1) : line;
    current.bytes += content.length;
    if (current.bytes > MAX_MESSAGE_BYTES) {
      current.oversize = true;
      current.lines = [];
      return;
    }
    current.lines.push(content);
  };

  try {
    let carry: Buffer | undefined;
    for await (const chunk of createReadStream(file.path, { highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
      const buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      for (let index = buffer.indexOf(LF, start); index !== -1; index = buffer.indexOf(LF, start)) {
        await onLine(buffer.subarray(start, index + 1));
        if (notMbox) break;
        start = index + 1;
      }
      if (notMbox) break;
      carry = start < buffer.length ? Buffer.from(buffer.subarray(start)) : undefined;
      if (carry && carry.length > MAX_MESSAGE_BYTES) {
        if (current) {
          current.oversize = true;
          current.lines = [];
        }
        carry = undefined;
        previousBlank = false;
      }
    }
    if (!notMbox && carry) await onLine(carry);
  } catch (error) {
    accept({ label: file.label, error: `file cannot be read (${errorCode(error)})`, unreadable: true });
    return;
  }
  if (notMbox) {
    accept({ label: file.label, error: "not an mbox file: content before the first From_ separator", unreadable: true });
    return;
  }
  await finish();
}

async function parseEntry(label: string, raw: Buffer, fallbackDate?: string): Promise<ReadEntry> {
  let parsed: ParsedMail;
  try {
    parsed = await simpleParser(raw);
  } catch (error) {
    return { label, error: `message cannot be parsed: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!parsed.headers || parsed.headers.size === 0) return { label, error: "message has no parseable headers" };
  const header = parsed.messageId?.trim();
  const messageId = header && header !== "<>" ? header : undefined;
  return {
    label,
    message: {
      providerKey: messageId ? `message-id:${messageId}` : `sha256:${createHash("sha256").update(raw).digest("hex")}`,
      messageId,
      inReplyTo: parsed.inReplyTo?.trim().split(/\s+/)[0] || undefined,
      subject: parsed.subject ?? "",
      from: parsed.from?.value[0]?.address ?? "",
      to: addresses(parsed.to),
      cc: addresses(parsed.cc),
      date: headerDate(parsed) ?? fallbackDate ?? new Date(0).toISOString(),
      text: (parsed.text ?? "").slice(0, MAX_BODY_CHARS),
      attachments: parsedAttachments(parsed),
      labels: gmailLabels(parsed.headers.get("x-gmail-labels")),
    },
  };
}

/** mailparser replaces an unparseable Date header with the parse time; read the raw header instead so identity data stays stable. */
function headerDate(parsed: ParsedMail): string | undefined {
  const line = parsed.headerLines?.find((entry) => entry.key === "date")?.line;
  if (!line) return undefined;
  const date = new Date(line.slice(line.indexOf(":") + 1).trim());
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function envelopeDate(envelope: string): string | undefined {
  const rest = envelope.split(/\s+/).slice(2).join(" ");
  if (!rest) return undefined;
  const date = new Date(/(?:[+-]\d{4}|\b(?:UTC|GMT))\b/.test(rest) ? rest : `${rest} UTC`);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function addresses(value: AddressObject | AddressObject[] | undefined): string[] {
  const objects = value === undefined ? [] : Array.isArray(value) ? value : [value];
  return objects.flatMap((object) => object.value.flatMap((entry) => entry.group ? entry.group.map((member) => member.address ?? "") : [entry.address ?? ""]))
    .filter(Boolean);
}

function gmailLabels(value: unknown): string[] {
  if (typeof value !== "string" || !value.trim()) return [];
  const labels = [...value.matchAll(/"((?:[^"\\]|\\.)*)"|([^,]+)/g)]
    .map((match) => (match[1] ?? match[2]).trim())
    .filter(Boolean);
  return labels.map((label) => /^category /i.test(label) ? `CATEGORY_${label.slice(9).trim().toUpperCase()}` : label);
}

function isEscapedFrom(line: Buffer): boolean {
  let index = 0;
  while (line[index] === GT) index += 1;
  return index > 0 && line.subarray(index, index + 5).equals(FROM_PREFIX);
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error";
}

const LF = 0x0a;
const CR = 0x0d;
const GT = 0x3e;
const FROM_PREFIX = Buffer.from("From ");
const LF_LF = Buffer.from("\n\n");
const CRLF_CRLF = Buffer.from("\r\n\r\n");
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const XML_DECL = Buffer.from("<?xml");
