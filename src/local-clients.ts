import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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

function resolveAppleMailAccountLabels(home: string, ids: readonly string[]): Map<string, string> {
  const labels = new Map<string, string>();
  if (ids.length === 0) return labels;
  const accountsDbPath = join(home, "Library", "Accounts", "Accounts4.sqlite");
  if (!existsSync(accountsDbPath)) return labels;
  let db: Database.Database | undefined;
  try {
    db = new Database(accountsDbPath, { readonly: true, fileMustExist: true });
    const placeholders = ids.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT c.ZIDENTIFIER AS id,
                COALESCE(NULLIF(c.ZUSERNAME, ''), NULLIF(p.ZUSERNAME, '')) AS username,
                COALESCE(NULLIF(c.ZACCOUNTDESCRIPTION, ''), NULLIF(p.ZACCOUNTDESCRIPTION, '')) AS label
         FROM ZACCOUNT c
         LEFT JOIN ZACCOUNT p ON p.Z_PK = c.ZPARENTACCOUNT
         WHERE c.ZIDENTIFIER IN (${placeholders})`,
      )
      .all(...ids) as Array<{ id?: string; username?: string | null; label?: string | null }>;
    for (const row of rows) {
      if (typeof row.id !== "string") continue;
      const username = typeof row.username === "string" ? row.username.trim() : "";
      const label = typeof row.label === "string" ? row.label.trim() : "";
      if (username.includes("@")) labels.set(row.id, username.toLowerCase());
      else if (label.length > 0) labels.set(row.id, label);
      else if (username.length > 0) labels.set(row.id, username);
    }
  } catch {
  } finally {
    db?.close();
  }
  return labels;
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
    const rawAccountIds: string[] = [];
    for (const versionDir of versionDirs) {
      const subEntries = await readdir(join(mailRoot, versionDir.name), { withFileTypes: true }).catch(() => []);
      for (const sub of subEntries) {
        if (sub.isDirectory() && !sub.name.startsWith(".") && sub.name !== "MailData" && !rawAccountIds.includes(sub.name)) {
          rawAccountIds.push(sub.name);
        }
      }
    }
    const labelMap = resolveAppleMailAccountLabels(home, rawAccountIds);
    const resolved = rawAccountIds.map((id) => labelMap.get(id) ?? id);
    const nonLocal = resolved.filter((name) => name !== "On My Mac");
    const accounts = [...new Set(nonLocal.length > 0 ? nonLocal : resolved)].sort();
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

function windowsStoreThunderbirdRoots(home: string, env: NodeJS.ProcessEnv): string[] {
  const localAppData = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const packagesDir = join(localAppData, "Packages");
  if (!existsSync(packagesDir)) return [];
  try {
    return readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("MozillaThunderbird."))
      .map((entry) => join(packagesDir, entry.name, "LocalCache", "Roaming", "Thunderbird", "Profiles"));
  } catch {
    return [];
  }
}

function thunderbirdRoots(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): readonly string[] {
  if (platform === "darwin") return [join(home, "Library", "Thunderbird", "Profiles")];
  if (platform === "win32") {
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    return [join(appData, "Thunderbird", "Profiles"), ...windowsStoreThunderbirdRoots(home, env)];
  }
  return [
    join(home, ".thunderbird"),
    join(home, "snap", "thunderbird", "common", ".thunderbird"),
    join(home, ".var", "app", "org.mozilla.Thunderbird", ".thunderbird"),
    join(home, ".var", "app", "eu.betterbird.Betterbird", ".thunderbird"),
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
    const roamingPath = join(appData, "Mailspring", "edgehill.db");
    if (existsSync(roamingPath)) return roamingPath;
    const localAppData = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    const localPath = join(localAppData, "Mailspring", "edgehill.db");
    return existsSync(localPath) ? localPath : roamingPath;
  }
  return join(home, ".config", "Mailspring", "edgehill.db");
}

function readMailspringConfigAccounts(dbPath: string): string[] {
  const configPath = join(dirname(dbPath), "config.json");
  if (!existsSync(configPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const star = typeof parsed["*"] === "object" && parsed["*"] !== null ? (parsed["*"] as Record<string, unknown>) : null;
    const candidates = [parsed.accounts, star?.accounts].filter(Array.isArray).flat();
    const accounts: string[] = [];
    for (const entry of candidates) {
      if (typeof entry === "object" && entry !== null && "emailAddress" in entry && typeof entry.emailAddress === "string") {
        const email = entry.emailAddress.trim().toLowerCase();
        if (email.length > 0 && !accounts.includes(email)) accounts.push(email);
      }
    }
    return accounts;
  } catch {
    return [];
  }
}

function readMailspringAccounts(dbPath: string): { readable: boolean; accounts: string[] } {
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
    const accounts = new Set<string>(readMailspringConfigAccounts(dbPath));
    const hasAccount = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Account'").get();
    if (hasAccount) {
      const cols = new Set(
        (db.prepare("PRAGMA table_info(Account)").all() as Array<{ name?: string }>)
          .map((col) => col.name)
          .filter((name): name is string => typeof name === "string"),
      );
      const emailCol = cols.has("email_address") ? "email_address" : "NULL AS email_address";
      const dataCol = cols.has("data") ? "data" : "NULL AS data";
      const rows = db.prepare(`SELECT ${emailCol}, ${dataCol} FROM Account`).all() as Array<{
        email_address?: string | null;
        data?: string | Buffer | null;
      }>;
      for (const row of rows) {
        if (typeof row.email_address === "string" && row.email_address.trim().length > 0) {
          accounts.add(row.email_address.trim().toLowerCase());
        }
        const rawJson = typeof row.data === "string" ? row.data : Buffer.isBuffer(row.data) ? row.data.toString("utf8") : null;
        if (!rawJson) continue;
        try {
          const parsed = JSON.parse(rawJson) as { emailAddress?: unknown };
          if (typeof parsed.emailAddress === "string" && parsed.emailAddress.trim().length > 0) {
            accounts.add(parsed.emailAddress.trim().toLowerCase());
          }
        } catch {
        }
      }
    }
    return { readable: true, accounts: [...accounts] };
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
    .replace(/[ \t]{2,}/gu, " ")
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
      db = new Database(this.options.dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
      const hasMessage = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Message'").get();
      if (!hasMessage) return { messages, failures, unchanged: 0 };
      const messageCols = new Set(
        (db.prepare("PRAGMA table_info(Message)").all() as Array<{ name?: string }>)
          .map((col) => col.name)
          .filter((name): name is string => typeof name === "string"),
      );
      const colExpr = (name: string): string => (messageCols.has(name) ? `m.${name}` : `NULL AS ${name}`);
      const hasBody = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'MessageBody'").get() !== undefined;
      const folderNames = new Map<string, string>();
      const hasFolder = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Folder'").get() !== undefined;
      if (hasFolder) {
        const folderCols = new Set(
          (db.prepare("PRAGMA table_info(Folder)").all() as Array<{ name?: string }>)
            .map((col) => col.name)
            .filter((name): name is string => typeof name === "string"),
        );
        const pathCol = folderCols.has("path") ? "path" : "NULL AS path";
        const roleCol = folderCols.has("role") ? "role" : "NULL AS role";
        const dataCol = folderCols.has("data") ? "data" : "NULL AS data";
        const folderRows = db.prepare(`SELECT id, ${pathCol}, ${roleCol}, ${dataCol} FROM Folder`).all() as Array<{
          id?: string;
          path?: string | null;
          role?: string | null;
          data?: string | null;
        }>;
        for (const folder of folderRows) {
          if (typeof folder.id !== "string") continue;
          let resolved = typeof folder.path === "string" && folder.path.trim() ? folder.path.trim() : "";
          if (!resolved && typeof folder.data === "string") {
            try {
              const parsedFolder = JSON.parse(folder.data) as { path?: unknown; displayName?: unknown; name?: unknown; role?: unknown };
              for (const candidate of [parsedFolder.path, parsedFolder.displayName, parsedFolder.name, parsedFolder.role]) {
                if (typeof candidate === "string" && candidate.trim()) {
                  resolved = candidate.trim();
                  break;
                }
              }
            } catch {
            }
          }
          if (!resolved && typeof folder.role === "string" && folder.role.trim()) resolved = folder.role.trim();
          if (resolved) folderNames.set(folder.id, resolved);
        }
      }
      const selectCols = [
        "m.id",
        colExpr("accountId"),
        colExpr("threadId"),
        colExpr("headerMessageId"),
        colExpr("date"),
        colExpr("subject"),
        colExpr("snippet"),
        colExpr("data"),
        hasBody ? "b.value AS body" : "NULL AS body",
      ].join(", ");
      const query = hasBody
        ? `SELECT ${selectCols} FROM Message m LEFT JOIN MessageBody b ON b.id = m.id`
        : `SELECT ${selectCols} FROM Message m`;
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
          let mappedFolder: string | undefined;
          if (typeof parsedData.folders === "object" && parsedData.folders !== null && !Array.isArray(parsedData.folders)) {
            for (const folderId of Object.keys(parsedData.folders as Record<string, unknown>)) {
              const candidate = folderNames.get(folderId);
              if (candidate) {
                mappedFolder = candidate;
                break;
              }
            }
          }
          const folderName =
            this.options.mailbox ??
            mappedFolder ??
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
          const snippetText =
            typeof row.snippet === "string" && row.snippet.trim().length > 0
              ? row.snippet
              : typeof parsedData.snippet === "string"
                ? parsedData.snippet
                : "";
          const bodyRaw = typeof row.body === "string" && row.body.trim().length > 0 ? stripHtml(row.body) : snippetText;
          const rawHeaderId =
            typeof row.headerMessageId === "string" && row.headerMessageId.trim().length > 0
              ? row.headerMessageId.trim()
              : typeof parsedData.hMsgId === "string" && parsedData.hMsgId.trim().length > 0
                ? parsedData.hMsgId.trim()
                : typeof parsedData.headerMessageId === "string" && parsedData.headerMessageId.trim().length > 0
                  ? parsedData.headerMessageId.trim()
                  : undefined;
          const rawDate =
            typeof row.date === "number" && Number.isFinite(row.date)
              ? row.date
              : typeof parsedData.date === "number" && Number.isFinite(parsedData.date)
                ? parsedData.date
                : 0;
          const dateMs = rawDate > 1e12 ? rawDate : rawDate * 1000;
          const subject =
            typeof row.subject === "string" && row.subject.length > 0
              ? row.subject
              : typeof parsedData.subject === "string"
                ? parsedData.subject
                : "";
          const inReplyTo =
            typeof parsedData.rthMsgId === "string" && parsedData.rthMsgId.trim().length > 0
              ? parsedData.rthMsgId.trim()
              : typeof parsedData.replyToHeaderMessageId === "string" && parsedData.replyToHeaderMessageId.trim().length > 0
                ? parsedData.replyToHeaderMessageId.trim()
                : typeof parsedData.replyToMessageId === "string" && parsedData.replyToMessageId.trim().length > 0
                  ? parsedData.replyToMessageId.trim()
                  : undefined;
          const providerKey = rawHeaderId ? `message-id:${rawHeaderId}` : `mailspring:${row.id}`;
          messages.push({
            accountId: this.account,
            mailbox: folderName,
            providerKey,
            messageId: rawHeaderId,
            inReplyTo,
            subject,
            from: fromList[0] ?? "",
            to: toList,
            cc: ccList,
            date: new Date(dateMs).toISOString(),
            text: bodyRaw.slice(0, MAX_BODY_CHARS),
            attachments: [],
            labels,
            sourceHash: createHash("sha256").update(`${providerKey}\0${rawDate}\0${subject}\0${bodyRaw.length}`).digest("hex"),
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
