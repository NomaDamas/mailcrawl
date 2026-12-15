import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MailSource } from "./source.js";
import type { MailMessage, SourceReadFailure, SourceReadResult } from "./types.js";
import { MAX_BODY_CHARS } from "./files-source.js";

export type LocalMailClientId = "apple-mail" | "thunderbird" | "mailspring";

export interface LocalMailClientInfo {
  readonly id: LocalMailClientId;
  readonly name: string;
  readonly installed: boolean;
  readonly detected: boolean;
  readonly readable: boolean;
  readonly permissionRequired: "full-disk-access" | null;
  readonly paths: readonly string[];
  readonly accounts: readonly string[];
}

export interface LocalMailClientsReport {
  readonly platform: NodeJS.Platform;
  readonly clients: readonly LocalMailClientInfo[];
}

export interface DetectClientsOptions {
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

export interface MailspringSourceOptions {
  readonly dbPath: string;
  readonly account?: string;
  readonly mailbox?: string;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function isPermissionDenied(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EPERM" || code === "EACCES";
}

async function detectAppleMail(home: string, platform: NodeJS.Platform): Promise<LocalMailClientInfo | null> {
  if (platform !== "darwin") return null;
  const mailRoot = join(home, "Library", "Mail");
  const appInstalled = existsSync("/System/Applications/Mail.app") || existsSync("/Applications/Mail.app") || existsSync(mailRoot);
  if (!existsSync(mailRoot)) {
    return {
      id: "apple-mail",
      name: "Apple Mail",
      installed: appInstalled,
      detected: false,
      readable: false,
      permissionRequired: null,
      paths: [],
      accounts: [],
    };
  }
  try {
    const entries = await readdir(mailRoot, { withFileTypes: true });
    const versionDirs = entries.filter((entry) => entry.isDirectory() && /^V\d+$/u.test(entry.name));
    const accounts: string[] = [];
    for (const versionDir of versionDirs) {
      const subEntries = await readdir(join(mailRoot, versionDir.name), { withFileTypes: true }).catch(() => []);
      for (const sub of subEntries) {
        if (sub.isDirectory() && !sub.name.startsWith(".") && sub.name !== "MailData") {
          accounts.push(sub.name);
        }
      }
    }
    return {
      id: "apple-mail",
      name: "Apple Mail",
      installed: true,
      detected: versionDirs.length > 0 || entries.length > 0,
      readable: true,
      permissionRequired: null,
      paths: [mailRoot],
      accounts,
    };
  } catch (error) {
    if (isPermissionDenied(error)) {
      return {
        id: "apple-mail",
        name: "Apple Mail",
        installed: true,
        detected: true,
        readable: false,
        permissionRequired: "full-disk-access",
        paths: [mailRoot],
        accounts: [],
      };
    }
    return {
      id: "apple-mail",
      name: "Apple Mail",
      installed: appInstalled,
      detected: false,
      readable: false,
      permissionRequired: null,
      paths: [],
      accounts: [],
    };
  }
}

function thunderbirdRoots(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): readonly string[] {
  if (platform === "darwin") return [join(home, "Library", "Thunderbird", "Profiles")];
  if (platform === "win32") {
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    return [join(appData, "Thunderbird", "Profiles")];
  }
  return [
    join(home, ".thunderbird"),
    join(home, "snap", "thunderbird", "common", ".thunderbird"),
    join(home, ".var", "app", "org.mozilla.Thunderbird", ".thunderbird"),
  ];
}

async function detectThunderbird(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Promise<LocalMailClientInfo> {
  const roots = thunderbirdRoots(home, platform, env);
  const paths: string[] = [];
  const accounts = new Set<string>();
  let readable = false;
  let installed = false;

  for (const root of roots) {
    if (!existsSync(root)) continue;
    installed = true;
    const profiles = await readdir(root, { withFileTypes: true }).catch(() => null);
    if (!profiles) continue;
    readable = true;
    for (const profile of profiles) {
      if (!profile.isDirectory() || profile.name.startsWith(".")) continue;
      const profileDir = join(root, profile.name);
      for (const bucket of ["ImapMail", "Mail"] as const) {
        const bucketDir = join(profileDir, bucket);
        if (!existsSync(bucketDir)) continue;
        const servers = await readdir(bucketDir, { withFileTypes: true }).catch(() => []);
        const validServers = servers.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));
        if (validServers.length > 0) {
          paths.push(bucketDir);
          for (const server of validServers) {
            if (server.name !== "Local Folders" || validServers.length === 1) {
              accounts.add(server.name);
            }
          }
        }
      }
    }
  }

  return {
    id: "thunderbird",
    name: "Thunderbird",
    installed,
    detected: paths.length > 0,
    readable: paths.length > 0 && readable,
    permissionRequired: null,
    paths,
    accounts: [...accounts].sort(),
  };
}

function mailspringDbPath(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "Mailspring", "edgehill.db");
  if (platform === "win32") {
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    return join(appData, "Mailspring", "edgehill.db");
  }
  return join(home, ".config", "Mailspring", "edgehill.db");
}

function readMailspringAccounts(dbPath: string): { readable: boolean; accounts: string[] } {
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const hasAccount = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Account'").get();
    if (!hasAccount) return { readable: true, accounts: [] };
    const rows = db.prepare("SELECT data FROM Account").all() as Array<{ data?: string }>;
    const accounts: string[] = [];
    for (const row of rows) {
      if (typeof row.data !== "string") continue;
      try {
        const parsed = JSON.parse(row.data) as { emailAddress?: unknown };
        if (typeof parsed.emailAddress === "string" && parsed.emailAddress.trim().length > 0) {
          accounts.push(parsed.emailAddress.trim().toLowerCase());
        }
      } catch {
      }
    }
    return { readable: true, accounts };
  } catch {
    return { readable: false, accounts: [] };
  } finally {
    db?.close();
  }
}

function detectMailspring(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): LocalMailClientInfo {
  const dbPath = mailspringDbPath(home, platform, env);
  if (!existsSync(dbPath)) {
    return {
      id: "mailspring",
      name: "Mailspring",
      installed: false,
      detected: false,
      readable: false,
      permissionRequired: null,
      paths: [],
      accounts: [],
    };
  }
  const inspected = readMailspringAccounts(dbPath);
  return {
    id: "mailspring",
    name: "Mailspring",
    installed: true,
    detected: true,
    readable: inspected.readable,
    permissionRequired: null,
    paths: [dbPath],
    accounts: inspected.accounts,
  };
}

export async function detectLocalMailClients(options: DetectClientsOptions = {}): Promise<LocalMailClientsReport> {
  const env = options.env ?? process.env;
  const home = options.home ?? (env.MAILCRAWL_CLIENT_HOME?.trim() || homedir());
  const rawPlatform = options.platform ?? (env.MAILCRAWL_CLIENT_PLATFORM?.trim() as NodeJS.Platform | undefined) ?? process.platform;
  const clients: LocalMailClientInfo[] = [];
  const appleMail = await detectAppleMail(home, rawPlatform);
  if (appleMail !== null) clients.push(appleMail);
  clients.push(await detectThunderbird(home, rawPlatform, env));
  clients.push(detectMailspring(home, rawPlatform, env));
  return { platform: rawPlatform, clients };
}

function stripHtml(value: string): string {
  return value
    .replace(/<style[\s\S]*?<\/style>/giu, " ")
    .replace(/<script[\s\S]*?<\/script>/giu, " ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/giu, "\n")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function parseParticipantEmails(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "object" && entry !== null && "email" in entry && typeof entry.email === "string" && entry.email.trim()) {
      out.push(entry.email.trim());
    }
  }
  return out;
}

export class MailspringSource implements MailSource {
  readonly account: string;

  constructor(private readonly options: MailspringSourceOptions) {
    this.account = options.account ?? "mailspring";
  }

  async collect(): Promise<SourceReadResult> {
    const messages: MailMessage[] = [];
    const failures: SourceReadFailure[] = [];
    let db: Database.Database | undefined;
    try {
      db = new Database(this.options.dbPath, { readonly: true, fileMustExist: true });
      const hasMessage = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Message'").get();
      if (!hasMessage) return { messages, failures, unchanged: 0 };
      const hasBody = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'MessageBody'").get() !== undefined;
      const query = hasBody
        ? "SELECT m.id, m.accountId, m.threadId, m.headerMessageId, m.date, m.subject, m.snippet, m.data, b.value AS body FROM Message m LEFT JOIN MessageBody b ON b.id = m.id"
        : "SELECT id, accountId, threadId, headerMessageId, date, subject, snippet, data, NULL AS body FROM Message";
      const rows = db.prepare(query).all() as Array<{
        id: string;
        accountId?: string | null;
        threadId?: string | null;
        headerMessageId?: string | null;
        date?: number | null;
        subject?: string | null;
        snippet?: string | null;
        data?: string | null;
        body?: string | null;
      }>;
      for (const row of rows) {
        try {
          const parsedData = typeof row.data === "string" ? (JSON.parse(row.data) as Record<string, unknown>) : {};
          const fromList = parseParticipantEmails(parsedData.from);
          const toList = parseParticipantEmails(parsedData.to);
          const ccList = parseParticipantEmails(parsedData.cc);
          const folderObj = typeof parsedData.folder === "object" && parsedData.folder !== null ? (parsedData.folder as Record<string, unknown>) : null;
          const folderName =
            this.options.mailbox ??
            (typeof folderObj?.displayName === "string" && folderObj.displayName.trim()
              ? folderObj.displayName.trim()
              : typeof folderObj?.name === "string" && folderObj.name.trim()
                ? folderObj.name.trim()
                : "INBOX");
          const labels = Array.isArray(parsedData.labels)
            ? parsedData.labels
                .map((item) => (typeof item === "object" && item !== null && "displayName" in item && typeof item.displayName === "string" ? item.displayName : ""))
                .filter(Boolean)
            : [];
          const bodyRaw = typeof row.body === "string" && row.body.trim().length > 0 ? stripHtml(row.body) : row.snippet ?? "";
          const headerId = typeof row.headerMessageId === "string" && row.headerMessageId.trim().length > 0 ? row.headerMessageId.trim() : undefined;
          const dateMs = typeof row.date === "number" && Number.isFinite(row.date) ? (row.date > 1e12 ? row.date : row.date * 1000) : 0;
          const providerKey = headerId ? `message-id:${headerId}` : `mailspring:${row.id}`;
          messages.push({
            accountId: this.account,
            mailbox: folderName,
            providerKey,
            messageId: headerId,
            inReplyTo: typeof parsedData.replyToMessageId === "string" ? parsedData.replyToMessageId : undefined,
            subject: row.subject ?? "",
            from: fromList[0] ?? "",
            to: toList,
            cc: ccList,
            date: new Date(dateMs).toISOString(),
            text: bodyRaw.slice(0, MAX_BODY_CHARS),
            attachments: [],
            labels,
            sourceHash: createHash("sha256").update(`${providerKey}\0${row.date ?? 0}\0${row.subject ?? ""}\0${bodyRaw.length}`).digest("hex"),
          });
        } catch (error) {
          failures.push({
            providerKey: `mailspring:${row.id}`,
            attempts: 1,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      db?.close();
    }
    return { messages, failures, unchanged: 0 };
  }

  async list(): Promise<MailMessage[]> {
    const { messages, failures } = await this.collect();
    if (failures.length > 0) throw new Error(failures[0].error);
    return messages;
  }
}
