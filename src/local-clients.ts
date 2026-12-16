import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import type { MailSource } from "./source.js";
import type { MailMessage, SourceReadFailure, SourceReadResult } from "./types.js";
import { MAX_BODY_CHARS } from "./files-source.js";

export type LocalMailClientId = "apple-mail" | "thunderbird" | "mailspring" | "em-client" | "spark";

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

export interface EmClientSourceOptions {
  readonly dbPath: string;
  readonly account?: string;
  readonly mailbox?: string;
}

export interface SparkSourceOptions {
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

function isSqliteLockError(error: unknown): boolean {
  const code = errorCode(error);
  if (code && ["SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_PROTOCOL", "SQLITE_CANTOPEN", "EBUSY", "EPERM", "EACCES"].includes(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/iu.test(message);
}

function withReadonlySqlite<T>(dbPath: string, read: (db: Database.Database) => T): T {
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 });
    return read(db);
  } catch (error) {
    if (!isSqliteLockError(error)) throw error;
  } finally {
    db?.close();
  }
  const snapDir = mkdtempSync(join(tmpdir(), "mailcrawl-sqlite-snap-"));
  let snapDb: Database.Database | undefined;
  try {
    const base = basename(dbPath);
    const snapPath = join(snapDir, base);
    copyFileSync(dbPath, snapPath);
    for (const suffix of ["-wal", "-shm"] as const) {
      if (existsSync(`${dbPath}${suffix}`)) {
        try {
          copyFileSync(`${dbPath}${suffix}`, `${snapPath}${suffix}`);
        } catch {
        }
      }
    }
    snapDb = new Database(snapPath, { fileMustExist: true, timeout: 5000 });
    return read(snapDb);
  } finally {
    snapDb?.close();
    rmSync(snapDir, { recursive: true, force: true });
  }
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

function emClientRootPath(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  if (platform === "darwin") return join(home, "Library", "Application Support", "eM Client");
  if (platform === "win32") {
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    return join(appData, "eM Client");
  }
  return null;
}

function discoverEmClientStores(targetPath: string): string[] {
  if (!existsSync(targetPath)) return [];
  try {
    if (statSync(targetPath).isFile()) return [dirname(targetPath)];
  } catch {
    return [];
  }
  const stores: string[] = [];
  const walkStores = (dir: string, depth: number): void => {
    if (existsSync(join(dir, "mail_index.dat"))) {
      stores.push(dir);
    }
    if (depth >= 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (entry.name.toLowerCase() === "search folders") continue;
      walkStores(join(dir, entry.name), depth + 1);
    }
  };
  walkStores(targetPath, 0);
  return stores;
}

function extractEmClientEmailsFromValue(raw: string, out: Set<string>): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const visit = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const item of node) visit(item);
          return;
        }
        if (typeof node !== "object" || node === null) return;
        for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
          if (typeof value === "string" && /mail|email|address|user/iu.test(key) && value.includes("@")) {
            const candidate = value.trim().toLowerCase();
            if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(candidate)) out.add(candidate);
          } else if (typeof value === "object" && value !== null) {
            visit(value);
          }
        }
      };
      visit(JSON.parse(trimmed));
      return;
    } catch {
    }
  }
  const tagRegex = /<(?:MailAddress|EmailAddress|Address|Username)>([^<\s]+@[^<\s]+)<\/(?:MailAddress|EmailAddress|Address|Username)>/giu;
  for (const match of trimmed.matchAll(tagRegex)) {
    const candidate = match[1]?.trim().toLowerCase();
    if (candidate) out.add(candidate);
  }
}

function readEmClientAccounts(rootDir: string): string[] {
  const accountsPath = join(rootDir, "accounts.dat");
  if (!existsSync(accountsPath)) return [];
  const accounts = new Set<string>();
  try {
    withReadonlySqlite(accountsPath, (db) => {
      for (const table of ["AccountsJson", "Accounts"] as const) {
        const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (!exists) continue;
        const rows = db.prepare(`SELECT value FROM "${table}"`).all() as Array<{ value?: string | Buffer | null }>;
        for (const row of rows) {
          const text = typeof row.value === "string" ? row.value : Buffer.isBuffer(row.value) ? row.value.toString("utf8") : "";
          if (text) extractEmClientEmailsFromValue(text, accounts);
        }
      }
    });
  } catch {
  }
  return [...accounts].sort();
}

function detectEmClient(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): LocalMailClientInfo | null {
  const rootDir = emClientRootPath(home, platform, env);
  if (rootDir === null) return null;
  if (!existsSync(rootDir)) {
    return {
      id: "em-client",
      name: "eM Client",
      installed: false,
      detected: false,
      readable: false,
      permissionRequired: null,
      paths: [],
      accounts: [],
    };
  }
  const stores = discoverEmClientStores(rootDir);
  if (stores.length === 0) {
    return {
      id: "em-client",
      name: "eM Client",
      installed: true,
      detected: false,
      readable: false,
      permissionRequired: null,
      paths: [],
      accounts: [],
    };
  }
  let readable = false;
  for (const store of stores) {
    try {
      withReadonlySqlite(join(store, "mail_index.dat"), (db) => {
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' LIMIT 1").get();
      });
      readable = true;
      break;
    } catch {
    }
  }
  const accounts = readEmClientAccounts(rootDir);
  return {
    id: "em-client",
    name: "eM Client",
    installed: true,
    detected: true,
    readable,
    permissionRequired: null,
    paths: [rootDir],
    accounts: accounts.length > 0 ? accounts : stores.map((store) => basename(store)).sort(),
  };
}

function sparkCandidateDirs(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): readonly string[] | null {
  if (platform === "darwin") {
    return [
      join(home, "Library", "Containers", "com.readdle.SparkDesktop.appstore", "Data", "Library", "Application Support", "Spark Desktop", "core-data"),
      join(home, "Library", "Application Support", "Spark Desktop", "core-data"),
      join(home, "Library", "Group Containers", "3L68KQB4HG.group.com.readdle.smartemail", "core-data"),
      join(home, "Library", "Group Containers", "3L68KQB4HG.group.com.readdle.smartemail", "databases"),
    ];
  }
  if (platform === "win32") {
    const appData = env.APPDATA ?? join(home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return [
      join(appData, "Spark Desktop", "core-data"),
      join(localAppData, "Spark Desktop", "core-data"),
    ];
  }
  return null;
}

function readSparkAccounts(messagesDbPath: string): { readable: boolean; accounts: string[]; permissionDenied: boolean } {
  const accounts = new Set<string>();
  try {
    withReadonlySqlite(messagesDbPath, (db) => {
      const hasAccounts = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'accounts'").get();
      if (hasAccounts) {
        const cols = new Set(
          (db.prepare("PRAGMA table_info(accounts)").all() as Array<{ name?: string }>)
            .map((col) => col.name)
            .filter((name): name is string => typeof name === "string"),
        );
        const titleCol = cols.has("accountTitle") ? "accountTitle" : "NULL AS accountTitle";
        const ownerCol = cols.has("ownerFullName") ? "ownerFullName" : "NULL AS ownerFullName";
        const rows = db.prepare(`SELECT ${titleCol}, ${ownerCol} FROM accounts`).all() as Array<{
          accountTitle?: string | null;
          ownerFullName?: string | null;
        }>;
        for (const row of rows) {
          const title = typeof row.accountTitle === "string" ? row.accountTitle.trim() : "";
          const owner = typeof row.ownerFullName === "string" ? row.ownerFullName.trim() : "";
          if (title.includes("@")) accounts.add(title.toLowerCase());
          else if (title) accounts.add(title);
          else if (owner) accounts.add(owner);
        }
      }
      const hasLinked = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'linkedAccounts'").get();
      if (hasLinked) {
        const cols = new Set(
          (db.prepare("PRAGMA table_info(linkedAccounts)").all() as Array<{ name?: string }>)
            .map((col) => col.name)
            .filter((name): name is string => typeof name === "string"),
        );
        const userCol = cols.has("accountUser") ? "accountUser" : "NULL AS accountUser";
        const titleCol = cols.has("accountTitle") ? "accountTitle" : "NULL AS accountTitle";
        const rows = db.prepare(`SELECT ${userCol}, ${titleCol} FROM linkedAccounts`).all() as Array<{
          accountUser?: string | null;
          accountTitle?: string | null;
        }>;
        for (const row of rows) {
          for (const candidate of [row.accountUser, row.accountTitle]) {
            if (typeof candidate === "string" && candidate.includes("@")) {
              accounts.add(candidate.trim().toLowerCase());
            }
          }
        }
      }
    });
    return { readable: true, accounts: [...accounts], permissionDenied: false };
  } catch (error) {
    return { readable: false, accounts: [], permissionDenied: isPermissionDenied(error) };
  }
}

function detectSpark(home: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): LocalMailClientInfo | null {
  const candidates = sparkCandidateDirs(home, platform, env);
  if (candidates === null) return null;
  const paths: string[] = [];
  const accounts = new Set<string>();
  let readable = false;
  let installed = false;
  let permissionDenied = false;

  for (const dir of candidates) {
    const dbPath = join(dir, "messages.sqlite");
    if (!existsSync(dbPath)) {
      if (existsSync(dir)) installed = true;
      continue;
    }
    installed = true;
    paths.push(dir);
    const inspected = readSparkAccounts(dbPath);
    if (inspected.readable) {
      readable = true;
      for (const account of inspected.accounts) accounts.add(account);
    } else if (inspected.permissionDenied) {
      permissionDenied = true;
    }
  }

  return {
    id: "spark",
    name: "Spark",
    installed,
    detected: paths.length > 0,
    readable: paths.length > 0 && readable,
    permissionRequired: !readable && permissionDenied && platform === "darwin" ? "full-disk-access" : null,
    paths,
    accounts: [...accounts].sort(),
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
  const emClient = detectEmClient(home, rawPlatform, env);
  if (emClient !== null) clients.push(emClient);
  const spark = detectSpark(home, rawPlatform, env);
  if (spark !== null) clients.push(spark);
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

function decodePartBody(body: Buffer | string, contentType: string): string {
  if (typeof body === "string") return body;
  const charsetMatch = /charset\s*=\s*"?([^";\s]+)"?/iu.exec(contentType);
  const charset = charsetMatch?.[1]?.trim();
  if (charset && !/^utf-?8$/iu.test(charset)) {
    try {
      return new TextDecoder(charset, { fatal: false }).decode(body);
    } catch {
    }
  }
  return body.toString("utf8");
}

function readEmClientFolders(storeDir: string): Map<number, string> {
  const folders = new Map<number, string>();
  const foldersPath = join(storeDir, "folders.dat");
  if (!existsSync(foldersPath)) return folders;
  try {
    withReadonlySqlite(foldersPath, (db) => {
      const hasFolders = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'Folders'").get();
      if (!hasFolders) return;
      const cols = new Set(
        (db.prepare("PRAGMA table_info(Folders)").all() as Array<{ name?: string }>)
          .map((col) => col.name)
          .filter((name): name is string => typeof name === "string"),
      );
      const pathCol = cols.has("path") ? "path" : "NULL AS path";
      const displayCol = cols.has("displayName") ? "displayName" : "NULL AS displayName";
      const nameCol = cols.has("name") ? "name" : "NULL AS name";
      const rows = db.prepare(`SELECT id, ${pathCol}, ${displayCol}, ${nameCol} FROM Folders`).all() as Array<{
        id?: number;
        path?: string | null;
        displayName?: string | null;
        name?: string | null;
      }>;
      for (const row of rows) {
        if (typeof row.id !== "number") continue;
        const rawPath = typeof row.path === "string" ? row.path.replace(/^\/+/u, "").trim() : "";
        const displayName = typeof row.displayName === "string" ? row.displayName.trim() : "";
        const name = typeof row.name === "string" ? row.name.trim() : "";
        const resolved = (rawPath || displayName || name).normalize("NFC");
        if (resolved) folders.set(row.id, resolved);
      }
    });
  } catch {
  }
  return folders;
}

function readEmClientBodies(storeDir: string): Map<number, string> {
  const bodies = new Map<number, string>();
  const dataPath = join(storeDir, "mail_data.dat");
  if (existsSync(dataPath)) {
    try {
      withReadonlySqlite(dataPath, (db) => {
        const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'LocalMailContents'").get();
        if (!hasTable) return;
        const rows = db
          .prepare(
            `SELECT id, partName, contentType, contentDisposition, partBody
             FROM LocalMailContents
             WHERE length(partBody) > 0
               AND (lower(COALESCE(contentType, '')) LIKE 'text/plain%' OR lower(COALESCE(contentType, '')) LIKE 'text/html%')
               AND lower(COALESCE(contentDisposition, '')) NOT LIKE 'attachment%'
             ORDER BY id, partName`,
          )
          .all() as Array<{
            id?: number;
            contentType?: string | null;
            partBody?: Buffer | string | null;
          }>;
        const plainById = new Map<number, string[]>();
        const htmlById = new Map<number, string[]>();
        for (const row of rows) {
          if (typeof row.id !== "number" || row.partBody == null) continue;
          const contentType = typeof row.contentType === "string" ? row.contentType : "";
          const decoded = decodePartBody(row.partBody, contentType).trim();
          if (!decoded) continue;
          if (/^text\/plain/iu.test(contentType)) {
            const list = plainById.get(row.id) ?? [];
            list.push(decoded);
            plainById.set(row.id, list);
          } else {
            const list = htmlById.get(row.id) ?? [];
            list.push(decoded);
            htmlById.set(row.id, list);
          }
        }
        const ids = new Set<number>([...plainById.keys(), ...htmlById.keys()]);
        for (const id of ids) {
          const plainParts = plainById.get(id);
          if (plainParts && plainParts.length > 0) {
            bodies.set(id, plainParts.join("\n"));
            continue;
          }
          const htmlParts = htmlById.get(id);
          if (htmlParts && htmlParts.length > 0) {
            const stripped = stripHtml(htmlParts.join("\n"));
            if (stripped) bodies.set(id, stripped);
          }
        }
      });
    } catch {
    }
  }
  const ftiPath = join(storeDir, "mail_fti.dat");
  if (existsSync(ftiPath)) {
    try {
      withReadonlySqlite(ftiPath, (db) => {
        const hasFti = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'LocalMailsIndex3_content'").get();
        if (!hasFti) return;
        const rows = db
          .prepare("SELECT c0id AS id, c2content AS content FROM LocalMailsIndex3_content WHERE c2content IS NOT NULL AND length(c2content) > 0")
          .all() as Array<{ id?: number; content?: string | null }>;
        for (const row of rows) {
          if (typeof row.id !== "number" || bodies.has(row.id) || typeof row.content !== "string") continue;
          const text = row.content.trim();
          if (text) bodies.set(row.id, text);
        }
      });
    } catch {
    }
  }
  return bodies;
}

function parseEmClientDateMs(tickDateMs: unknown, rawDate: unknown, rawReceivedDate: unknown): number {
  if (typeof tickDateMs === "number" && Number.isFinite(tickDateMs) && tickDateMs > 0) return tickDateMs;
  for (const candidate of [rawDate, rawReceivedDate]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      if (candidate > 621355968000000000) return Math.floor((candidate - 621355968000000000) / 10000);
      return candidate > 1e12 ? candidate : candidate * 1000;
    }
    if (typeof candidate === "string" && candidate.trim()) {
      const parsed = Date.parse(candidate.trim());
      if (!Number.isNaN(parsed)) return parsed;
    }
  }
  return 0;
}

export class EmClientSource implements MailSource {
  readonly account: string;

  constructor(private readonly options: EmClientSourceOptions) {
    this.account = options.account ?? "em-client";
  }

  async collect(): Promise<SourceReadResult> {
    const messages: MailMessage[] = [];
    const failures: SourceReadFailure[] = [];
    const seenKeys = new Set<string>();
    const stores = discoverEmClientStores(this.options.dbPath);

    for (const storeDir of stores) {
      const indexPath = join(storeDir, "mail_index.dat");
      if (!existsSync(indexPath)) continue;
      const storeLabel = basename(storeDir);
      const folders = readEmClientFolders(storeDir);
      const bodies = readEmClientBodies(storeDir);

      try {
        withReadonlySqlite(indexPath, (db) => {
          const hasMailItems = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'MailItems'").get();
          if (!hasMailItems) return;

          const cols = new Set(
            (db.prepare("PRAGMA table_info(MailItems)").all() as Array<{ name?: string }>)
              .map((col) => col.name)
              .filter((name): name is string => typeof name === "string"),
          );
          const colExpr = (name: string): string => (cols.has(name) ? `"${name}"` : `NULL AS "${name}"`);
          const dateTickExpr =
            cols.has("date") && cols.has("receivedDate")
              ? `CASE
                   WHEN typeof("date") = 'integer' AND "date" > 621355968000000000 THEN ("date" - 621355968000000000) / 10000
                   WHEN typeof("receivedDate") = 'integer' AND "receivedDate" > 621355968000000000 THEN ("receivedDate" - 621355968000000000) / 10000
                   ELSE NULL
                 END AS tickDateMs`
              : cols.has("date")
                ? `CASE WHEN typeof("date") = 'integer' AND "date" > 621355968000000000 THEN ("date" - 621355968000000000) / 10000 ELSE NULL END AS tickDateMs`
                : "NULL AS tickDateMs";

          const addressesByParent = new Map<number, { from?: string; sender?: string; to: string[]; cc: string[] }>();
          const hasAddresses = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'MailAddresses'").get();
          if (hasAddresses) {
            const addrRows = db
              .prepare("SELECT parentId, type, position, address FROM MailAddresses ORDER BY parentId, type, position")
              .all() as Array<{ parentId?: number; type?: number; address?: string | null }>;
            for (const row of addrRows) {
              if (typeof row.parentId !== "number" || typeof row.address !== "string") continue;
              const address = row.address.trim();
              if (!address) continue;
              let entry = addressesByParent.get(row.parentId);
              if (!entry) {
                entry = { to: [], cc: [] };
                addressesByParent.set(row.parentId, entry);
              }
              if (row.type === 1 && !entry.from) entry.from = address;
              else if (row.type === 2 && !entry.sender) entry.sender = address;
              else if (row.type === 4) entry.to.push(address);
              else if (row.type === 5) entry.cc.push(address);
            }
          }

          const categoriesByItem = new Map<number, string[]>();
          const hasCategories = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'MailCategoryNames'").get();
          if (hasCategories) {
            const catRows = db
              .prepare("SELECT id, categoryName FROM MailCategoryNames")
              .all() as Array<{ id?: number; categoryName?: string | null }>;
            for (const row of catRows) {
              if (typeof row.id !== "number" || typeof row.categoryName !== "string" || !row.categoryName.trim()) continue;
              const list = categoriesByItem.get(row.id) ?? [];
              list.push(row.categoryName.trim());
              categoriesByItem.set(row.id, list);
            }
          }

          const itemRows = db
            .prepare(
              `SELECT "id", ${colExpr("folder")}, ${colExpr("date")}, ${colExpr("receivedDate")}, ${dateTickExpr},
                      ${colExpr("subject")}, ${colExpr("inReplyTo")}, ${colExpr("messageId")}, ${colExpr("preview")}
               FROM MailItems`,
            )
            .all() as Array<{
              id: number;
              folder?: number | null;
              date?: number | string | null;
              receivedDate?: number | string | null;
              tickDateMs?: number | null;
              subject?: string | null;
              inReplyTo?: string | null;
              messageId?: string | null;
              preview?: string | null;
            }>;

          for (const row of itemRows) {
            try {
              const rawMsgId = typeof row.messageId === "string" && row.messageId.trim().length > 0 ? row.messageId.trim() : undefined;
              const providerKey = rawMsgId ? `message-id:${rawMsgId}` : `em-client:${storeLabel}:${row.id}`;
              const mailbox = (
                this.options.mailbox
                ?? (typeof row.folder === "number" ? folders.get(row.folder) : undefined)
                ?? "INBOX"
              ).normalize("NFC");
              const dedupeKey = `${mailbox}\0${providerKey}`;
              if (seenKeys.has(dedupeKey)) continue;
              seenKeys.add(dedupeKey);

              const addr = addressesByParent.get(row.id);
              const subject = typeof row.subject === "string" ? row.subject : "";
              const preview = typeof row.preview === "string" ? row.preview.trim() : "";
              const bodyText = bodies.get(row.id) ?? preview;
              const dateMs = parseEmClientDateMs(row.tickDateMs, row.date, row.receivedDate);
              const inReplyTo = typeof row.inReplyTo === "string" && row.inReplyTo.trim().length > 0 ? row.inReplyTo.trim() : undefined;
              const labels = categoriesByItem.get(row.id) ?? [];

              messages.push({
                accountId: this.account,
                mailbox,
                providerKey,
                messageId: rawMsgId,
                inReplyTo,
                subject,
                from: addr?.from ?? addr?.sender ?? "",
                to: addr?.to ?? [],
                cc: addr?.cc ?? [],
                date: new Date(dateMs).toISOString(),
                text: bodyText.slice(0, MAX_BODY_CHARS),
                attachments: [],
                labels,
                sourceHash: createHash("sha256").update(`${providerKey}\0${dateMs}\0${subject}\0${bodyText.length}`).digest("hex"),
              });
            } catch (error) {
              failures.push({
                providerKey: `em-client:${storeLabel}:${row.id}`,
                attempts: 1,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        });
      } catch (error) {
        failures.push({
          providerKey: `em-client:${storeLabel}`,
          attempts: 1,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { messages, failures, unchanged: 0 };
  }

  async list(): Promise<MailMessage[]> {
    const { messages, failures } = await this.collect();
    if (failures.length > 0) throw new Error(failures[0].error);
    return messages;
  }
}

function decodeSparkBlob(raw: Buffer | string): string {
  if (typeof raw === "string") return raw;
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    try {
      return gunzipSync(raw).toString("utf8");
    } catch {
    }
  }
  if (raw.length >= 2 && raw[0] === 0x78) {
    try {
      return inflateSync(raw).toString("utf8");
    } catch {
    }
  }
  return raw.toString("utf8");
}

function parseSparkAddresses(raw: string | null | undefined): string[] {
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const out: string[] = [];
  const pushEmail = (candidate: string): void => {
    const angle = /<([^<>\s]+@[^<>\s]+)>/u.exec(candidate);
    const email = (angle ? angle[1] : candidate).trim().replace(/^["']|["']$/gu, "");
    if (email.includes("@") && !out.includes(email)) out.push(email);
  };
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string") pushEmail(item);
          else if (typeof item === "object" && item !== null) {
            const obj = item as Record<string, unknown>;
            for (const key of ["email", "address", "mailbox"] as const) {
              if (typeof obj[key] === "string") {
                pushEmail(obj[key]);
                break;
              }
            }
          }
        }
        return out;
      }
    } catch {
    }
  }
  const parts = trimmed.split(/[\r\n;]+|,(?=(?:[^"]*"[^"]*")*[^"]*$)/u);
  for (const part of parts) {
    const segment = part.trim();
    if (!segment) continue;
    pushEmail(segment);
  }
  return out;
}

function readSparkFtsBodies(dataDir: string): Map<number, string> {
  const bodies = new Map<number, string>();
  const ftsPath = join(dataDir, "search_fts5.sqlite");
  if (!existsSync(ftsPath)) return bodies;
  try {
    withReadonlySqlite(ftsPath, (db) => {
      const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messagesfts'").get();
      if (!hasTable) return;
      const cols = new Set(
        (db.prepare("PRAGMA table_info(messagesfts)").all() as Array<{ name?: string }>)
          .map((col) => col.name)
          .filter((name): name is string => typeof name === "string"),
      );
      if (!cols.has("messagePk") || !cols.has("searchBody")) return;
      const rows = db
        .prepare("SELECT messagePk, searchBody FROM messagesfts WHERE searchBody IS NOT NULL AND length(searchBody) > 0")
        .all() as Array<{ messagePk?: number | string | null; searchBody?: string | null }>;
      for (const row of rows) {
        const pk = Number(row.messagePk);
        if (!Number.isFinite(pk) || typeof row.searchBody !== "string") continue;
        const text = row.searchBody.trim();
        if (text && !bodies.has(pk)) bodies.set(pk, text);
      }
    });
  } catch {
  }
  return bodies;
}

function readSparkCacheBodies(dataDir: string): Map<number, string> {
  const bodies = new Map<number, string>();
  const cachePath = join(dataDir, "cache.sqlite");
  if (!existsSync(cachePath)) return bodies;
  try {
    withReadonlySqlite(cachePath, (db) => {
      const hasHtml = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messageBodyHtml'").get();
      if (!hasHtml) return;
      const rows = db
        .prepare("SELECT messagePk, data FROM messageBodyHtml WHERE data IS NOT NULL AND length(data) > 0")
        .all() as Array<{ messagePk?: number | null; data?: Buffer | string | null }>;
      for (const row of rows) {
        if (typeof row.messagePk !== "number" || row.data == null) continue;
        const decoded = stripHtml(decodeSparkBlob(row.data));
        if (decoded && !bodies.has(row.messagePk)) bodies.set(row.messagePk, decoded);
      }
    });
  } catch {
  }
  return bodies;
}

function normalizeSparkMessageId(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "<>") return undefined;
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed;
  return `<${trimmed.replace(/^<+|>+$/gu, "")}>`;
}

function resolveSparkPaths(targetPath: string): { dataDir: string; messagesDbPath: string } {
  if (existsSync(targetPath)) {
    try {
      if (statSync(targetPath).isFile()) {
        return { dataDir: dirname(targetPath), messagesDbPath: targetPath };
      }
    } catch {
    }
  }
  return { dataDir: targetPath, messagesDbPath: join(targetPath, "messages.sqlite") };
}

export class SparkSource implements MailSource {
  readonly account: string;

  constructor(private readonly options: SparkSourceOptions) {
    this.account = options.account ?? "spark";
  }

  async collect(): Promise<SourceReadResult> {
    const messages: MailMessage[] = [];
    const failures: SourceReadFailure[] = [];
    const { dataDir, messagesDbPath } = resolveSparkPaths(this.options.dbPath);
    if (!existsSync(messagesDbPath)) return { messages, failures, unchanged: 0 };

    const ftsBodies = readSparkFtsBodies(dataDir);
    const cacheBodies = readSparkCacheBodies(dataDir);

    withReadonlySqlite(messagesDbPath, (db) => {
      const hasMessages = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
      if (!hasMessages) return;

      const folderNameByPk = new Map<number, string>();
      const hasFolders = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'folders'").get();
      if (hasFolders) {
        const folderCols = new Set(
          (db.prepare("PRAGMA table_info(folders)").all() as Array<{ name?: string }>)
            .map((col) => col.name)
            .filter((name): name is string => typeof name === "string"),
        );
        const pathCol = folderCols.has("folderPath") ? "folderPath" : "NULL AS folderPath";
        const imapCol = folderCols.has("imapPath") ? "imapPath" : "NULL AS imapPath";
        const nameCol = folderCols.has("folderName") ? "folderName" : "NULL AS folderName";
        const folderRows = db.prepare(`SELECT pk, ${pathCol}, ${imapCol}, ${nameCol} FROM folders`).all() as Array<{
          pk?: number;
          folderPath?: string | null;
          imapPath?: string | null;
          folderName?: string | null;
        }>;
        for (const folder of folderRows) {
          if (typeof folder.pk !== "number") continue;
          const rawPath = typeof folder.folderPath === "string" ? folder.folderPath.replace(/^\/+/u, "").trim() : "";
          const imapPath = typeof folder.imapPath === "string" ? folder.imapPath.replace(/^\/+/u, "").trim() : "";
          const folderName = typeof folder.folderName === "string" ? folder.folderName.trim() : "";
          const resolved = (rawPath || imapPath || folderName).normalize("NFC");
          if (resolved) folderNameByPk.set(folder.pk, resolved);
        }
      }

      const folderByMessagePk = new Map<number, string>();
      const hasFolderInfo = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messageFoldersInfo'").get();
      if (hasFolderInfo && folderNameByPk.size > 0) {
        const infoRows = db
          .prepare("SELECT messagePk, folderPk FROM messageFoldersInfo ORDER BY pk")
          .all() as Array<{ messagePk?: number; folderPk?: number }>;
        for (const row of infoRows) {
          if (typeof row.messagePk !== "number" || typeof row.folderPk !== "number") continue;
          if (folderByMessagePk.has(row.messagePk)) continue;
          const name = folderNameByPk.get(row.folderPk);
          if (name) folderByMessagePk.set(row.messagePk, name);
        }
      }

      const cols = new Set(
        (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name?: string }>)
          .map((col) => col.name)
          .filter((name): name is string => typeof name === "string"),
      );
      const colExpr = (name: string): string => (cols.has(name) ? `"${name}"` : `NULL AS "${name}"`);
      const whereClause = cols.has("meta") ? "WHERE (\"meta\" IS NULL OR \"meta\" NOT LIKE '%mtid%')" : "";
      const rows = db
        .prepare(
          `SELECT "pk", ${colExpr("creationDate")}, ${colExpr("receivedDate")}, ${colExpr("inReplyTo")},
                  ${colExpr("messageId")}, ${colExpr("messageFrom")}, ${colExpr("messageFromMailbox")},
                  ${colExpr("messageSender")}, ${colExpr("messageTo")}, ${colExpr("messageCc")},
                  ${colExpr("subject")}, ${colExpr("shortBody")}, ${colExpr("inInbox")},
                  ${colExpr("inSent")}, ${colExpr("inDrafts")}
           FROM messages
           ${whereClause}`,
        )
        .all() as Array<{
          pk: number;
          creationDate?: number | null;
          receivedDate?: number | null;
          inReplyTo?: string | null;
          messageId?: string | null;
          messageFrom?: string | null;
          messageFromMailbox?: string | null;
          messageSender?: string | null;
          messageTo?: string | null;
          messageCc?: string | null;
          subject?: string | null;
          shortBody?: string | null;
          inInbox?: number | null;
          inSent?: number | null;
          inDrafts?: number | null;
        }>;

      for (const row of rows) {
        try {
          const rawMsgId = normalizeSparkMessageId(row.messageId);
          const providerKey = rawMsgId ? `message-id:${rawMsgId}` : `spark:${row.pk}`;
          const mailbox = (
            this.options.mailbox
            ?? folderByMessagePk.get(row.pk)
            ?? (row.inDrafts ? "Drafts" : row.inSent ? "Sent" : row.inInbox ? "INBOX" : "Archive")
          ).normalize("NFC");
          const fromMailbox = typeof row.messageFromMailbox === "string" && row.messageFromMailbox.includes("@")
            ? row.messageFromMailbox.trim()
            : "";
          const from = fromMailbox || parseSparkAddresses(row.messageFrom)[0] || parseSparkAddresses(row.messageSender)[0] || "";
          const to = parseSparkAddresses(row.messageTo);
          const cc = parseSparkAddresses(row.messageCc);
          const rawDate =
            typeof row.receivedDate === "number" && Number.isFinite(row.receivedDate) && row.receivedDate > 0
              ? row.receivedDate
              : typeof row.creationDate === "number" && Number.isFinite(row.creationDate) && row.creationDate > 0
                ? row.creationDate
                : 0;
          const dateMs = rawDate > 1e12 ? rawDate : rawDate * 1000;
          const subject = typeof row.subject === "string" ? row.subject : "";
          const shortBody = typeof row.shortBody === "string" ? row.shortBody.trim() : "";
          const bodyText = cacheBodies.get(row.pk) ?? ftsBodies.get(row.pk) ?? shortBody;
          const inReplyTo = normalizeSparkMessageId(row.inReplyTo);

          messages.push({
            accountId: this.account,
            mailbox,
            providerKey,
            messageId: rawMsgId,
            inReplyTo,
            subject,
            from,
            to,
            cc,
            date: new Date(dateMs).toISOString(),
            text: bodyText.slice(0, MAX_BODY_CHARS),
            attachments: [],
            labels: [],
            sourceHash: createHash("sha256").update(`${providerKey}\0${dateMs}\0${subject}\0${bodyText.length}`).digest("hex"),
          });
        } catch (error) {
          failures.push({
            providerKey: `spark:${row.pk}`,
            attempts: 1,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });

    return { messages, failures, unchanged: 0 };
  }

  async list(): Promise<MailMessage[]> {
    const { messages, failures } = await this.collect();
    if (failures.length > 0) throw new Error(failures[0].error);
    return messages;
  }
}
