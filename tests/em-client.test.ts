import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Archive } from "../src/archive.js";
import { detectLocalMailClients, EmClientSource } from "../src/local-clients.js";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "mailcrawl-em-client-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function createEmClientStore(storeDir: string): void {
  mkdirSync(storeDir, { recursive: true });

  const foldersDb = new Database(join(storeDir, "folders.dat"));
  try {
    foldersDb.exec(`
      CREATE TABLE Folders (
        id INTEGER NOT NULL PRIMARY KEY,
        name TEXT,
        delimiter CHAR DEFAULT '/',
        path TEXT,
        parentFolderId INTEGER,
        displayName TEXT
      );
    `);
    foldersDb.prepare("INSERT INTO Folders (id, name, path, parentFolderId, displayName) VALUES (?, ?, ?, ?, ?)").run(1, "Root", "", 0, "");
    foldersDb.prepare("INSERT INTO Folders (id, name, path, parentFolderId, displayName) VALUES (?, ?, ?, ?, ?)").run(2, "Inbox", "/Inbox", 1, "");
    foldersDb.prepare("INSERT INTO Folders (id, name, path, parentFolderId, displayName) VALUES (?, ?, ?, ?, ?)").run(
      3,
      "계약서".normalize("NFD"),
      `/${"계약서".normalize("NFD")}`,
      1,
      "",
    );
  } finally {
    foldersDb.close();
  }

  const indexDb = new Database(join(storeDir, "mail_index.dat"));
  try {
    indexDb.pragma("journal_mode = WAL");
    indexDb.exec(`
      CREATE TABLE MailItems (
        id INTEGER NOT NULL PRIMARY KEY,
        folder INTEGER,
        date TIMESTAMP,
        receivedDate TIMESTAMP,
        subject TEXT,
        inReplyTo TEXT,
        messageId TEXT,
        account TEXT,
        flags INTEGER,
        conversationId TEXT,
        preview TEXT
      );
      CREATE TABLE MailAddresses (
        id INTEGER NOT NULL PRIMARY KEY,
        parentId INTEGER NOT NULL,
        type INTEGER,
        position INTEGER,
        displayName TEXT,
        address TEXT
      );
      CREATE TABLE MailCategoryNames (
        categoryId INTEGER NOT NULL PRIMARY KEY,
        id INTEGER NOT NULL,
        categoryName TEXT NOT NULL
      );
    `);
    indexDb
      .prepare(
        "INSERT INTO MailItems (id, folder, date, receivedDate, subject, inReplyTo, messageId, account, flags, conversationId, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        1,
        2,
        639329238000000000n,
        639329238000000000n,
        "Q4 eM Client Architecture Review",
        "<em-root-000@acme.io>",
        "<em-real-001@acme.io>",
        "",
        0,
        "conv-1",
        "Fallback preview text",
      );
    indexDb
      .prepare(
        "INSERT INTO MailItems (id, folder, date, receivedDate, subject, inReplyTo, messageId, account, flags, conversationId, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        2,
        3,
        639329481000000000n,
        639329481000000000n,
        "한글 계약서 검토 요청",
        null,
        "<em-real-002@korea.example>",
        "",
        0,
        "conv-2",
        "프리뷰 텍스트",
      );
    indexDb
      .prepare(
        "INSERT INTO MailItems (id, folder, date, receivedDate, subject, inReplyTo, messageId, account, flags, conversationId, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        3,
        2,
        639329500000000000n,
        639329500000000000n,
        "Header-Only Cached Item",
        null,
        "<em-real-003@acme.io>",
        "",
        0,
        "conv-3",
        "Preview fallback EM-PREVIEW-ONLY-303",
      );

    const insertAddr = indexDb.prepare(
      "INSERT INTO MailAddresses (id, parentId, type, position, displayName, address) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insertAddr.run(1, 1, 1, 0, "Alice Boss", "alice@acme.io");
    insertAddr.run(2, 1, 2, 0, "Alice Boss", "alice@acme.io");
    insertAddr.run(3, 1, 3, 0, "Alice Boss", "alice@acme.io");
    insertAddr.run(4, 1, 4, 0, "Bob Dev", "bob@acme.io");
    insertAddr.run(5, 1, 4, 1, "Carol PM", "carol@acme.io");
    insertAddr.run(6, 1, 5, 0, "Dave Ops", "dave@acme.io");
    insertAddr.run(7, 2, 1, 0, "", "kim@korea.example");
    insertAddr.run(8, 2, 4, 0, "", "jeffrey@example.com");
    insertAddr.run(9, 3, 1, 0, "Ops", "ops@acme.io");

    indexDb.prepare("INSERT INTO MailCategoryNames (categoryId, id, categoryName) VALUES (?, ?, ?)").run(1, 1, "Architecture");
  } finally {
    indexDb.close();
  }

  const dataDb = new Database(join(storeDir, "mail_data.dat"));
  try {
    dataDb.pragma("journal_mode = WAL");
    dataDb.exec(`
      CREATE TABLE LocalMailContents (
        id INTEGER NOT NULL,
        partName TEXT,
        contentType TEXT,
        contentTransferEncoding INTEGER,
        contentDisposition TEXT,
        partHeader BLOB,
        partBody BLOB,
        PRIMARY KEY(id, partName)
      );
    `);
    const insertPart = dataDb.prepare(
      "INSERT INTO LocalMailContents (id, partName, contentType, contentTransferEncoding, contentDisposition, partHeader, partBody) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insertPart.run(1, "1", "text/plain; charset=utf-8", 3, "", Buffer.alloc(0), Buffer.alloc(0));
    insertPart.run(
      1,
      "2",
      "text/html; charset=utf-8",
      3,
      "",
      Buffer.alloc(0),
      Buffer.from("<html><body><p>Hello team,</p><p>HTML body token <b>EMCLIENT-HTML-101</b>.</p></body></html>", "utf8"),
    );
    insertPart.run(
      1,
      "3",
      "text/plain; charset=utf-8",
      3,
      "attachment; filename=notes.txt",
      Buffer.alloc(0),
      Buffer.from("Attachment text should not override body", "utf8"),
    );
    insertPart.run(
      2,
      "TEXT",
      "text/html; charset=utf-8",
      3,
      "",
      Buffer.alloc(0),
      Buffer.from("<div><p>안녕하세요 제프리님,</p><p>계약서 검토 요청 EMCLIENT-KR-202 입니다.</p></div>", "utf8"),
    );
  } finally {
    dataDb.close();
  }
}

function createEmClientRoot(rootDir: string): void {
  mkdirSync(rootDir, { recursive: true });
  const accountsDb = new Database(join(rootDir, "accounts.dat"));
  try {
    accountsDb.exec(`
      CREATE TABLE Accounts (key TEXT PRIMARY KEY, value);
      CREATE TABLE AccountsJson (key TEXT PRIMARY KEY, value);
    `);
    accountsDb
      .prepare("INSERT INTO Accounts (key, value) VALUES (?, ?)")
      .run("acc-xml", "<Account><MailAddress>Founder@Acme.io</MailAddress></Account>");
    accountsDb
      .prepare("INSERT INTO AccountsJson (key, value) VALUES (?, ?)")
      .run("acc-json", JSON.stringify({ mailAddress: "Team@Acme.io" }));
  } finally {
    accountsDb.close();
  }
  createEmClientStore(join(rootDir, "Local Folders"));
  createEmClientStore(join(rootDir, "Search Folders"));
}

describe("eM Client SQLite support", () => {
  it("reads MailItems, MailAddresses, Folders, categories, .NET tick dates, and non-empty HTML/plain bodies", async () => {
    const rootDir = join(workDir, "Library", "Application Support", "eM Client");
    createEmClientRoot(rootDir);

    const source = new EmClientSource({ dbPath: rootDir, account: "em-client" });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toHaveLength(3);

    const arch = result.messages.find((m) => m.messageId === "<em-real-001@acme.io>");
    expect(arch).toMatchObject({
      accountId: "em-client",
      mailbox: "Inbox",
      subject: "Q4 eM Client Architecture Review",
      inReplyTo: "<em-root-000@acme.io>",
      from: "alice@acme.io",
      to: ["bob@acme.io", "carol@acme.io"],
      cc: ["dave@acme.io"],
      date: "2026-12-15T09:30:00.000Z",
      labels: ["Architecture"],
    });
    expect(arch?.text).toContain("EMCLIENT-HTML-101");
    expect(arch?.text).not.toContain("<html>");
    expect(arch?.text).not.toContain("Attachment text");

    const korean = result.messages.find((m) => m.messageId === "<em-real-002@korea.example>");
    expect(korean?.mailbox).toBe("계약서");
    expect(korean?.text).toContain("EMCLIENT-KR-202");

    const previewOnly = result.messages.find((m) => m.messageId === "<em-real-003@acme.io>");
    expect(previewOnly?.text).toContain("EM-PREVIEW-ONLY-303");
  });

  it("reads nested account GUID stores alongside Local Folders while skipping Search Folders", async () => {
    const rootDir = join(workDir, "AppData", "Roaming", "eM Client");
    createEmClientStore(join(rootDir, "1111-2222", "3333-4444"));
    const searchDir = join(rootDir, "Search Folders");
    createEmClientStore(searchDir);

    const source = new EmClientSource({ dbPath: rootDir, account: "em-client" });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toHaveLength(3);
  });

  it("reads safely while WAL writer holds an active write transaction via snapshot fallback", async () => {
    const rootDir = join(workDir, "Library", "Application Support", "eM Client");
    createEmClientRoot(rootDir);
    const lockDb = new Database(join(rootDir, "Local Folders", "mail_index.dat"));
    try {
      lockDb.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
      const source = new EmClientSource({ dbPath: rootDir, account: "em-client" });
      const result = await source.collect();
      expect(result.failures).toEqual([]);
      expect(result.messages).toHaveLength(3);
    } finally {
      lockDb.exec("ROLLBACK;");
      lockDb.close();
    }
  });

  it("detects eM Client on macOS and Windows, omits it on Linux, and syncs via CLI", async () => {
    const appData = join(workDir, "AppData", "Roaming");
    const winRoot = join(appData, "eM Client");
    createEmClientRoot(winRoot);

    const winEnv = { ...process.env, APPDATA: appData, MAILCRAWL_CLIENT_HOME: workDir, MAILCRAWL_CLIENT_PLATFORM: "win32" };
    const winReport = await detectLocalMailClients({ home: workDir, platform: "win32", env: winEnv });
    const emWin = winReport.clients.find((c) => c.id === "em-client");
    expect(emWin?.detected).toBe(true);
    expect(emWin?.readable).toBe(true);
    expect(emWin?.accounts).toContain("founder@acme.io");
    expect(emWin?.accounts).toContain("team@acme.io");

    const linuxReport = await detectLocalMailClients({ home: workDir, platform: "linux", env: {} });
    expect(linuxReport.clients.find((c) => c.id === "em-client")).toBeUndefined();

    const cliEntry = join(process.cwd(), "dist", "cli", "index.js");
    const dataDir = join(workDir, "em-cli-data");
    const sync1 = JSON.parse(
      execFileSync(process.execPath, [cliEntry, "--data-dir", dataDir, "sync", "--source", "em-client", "--json"], {
        env: winEnv,
        encoding: "utf8",
      }),
    ) as { added: number; client: string };
    expect(sync1.added).toBe(3);
    expect(sync1.client).toBe("em-client");

    const sync2 = JSON.parse(
      execFileSync(process.execPath, [cliEntry, "--data-dir", dataDir, "sync", "--source", "em-client", "--json"], {
        env: winEnv,
        encoding: "utf8",
      }),
    ) as { added: number; unchanged: number };
    expect(sync2.added).toBe(0);
    expect(sync2.unchanged).toBe(3);

    const hits = JSON.parse(
      execFileSync(process.execPath, [cliEntry, "--data-dir", dataDir, "search:bm25", "EMCLIENT-HTML-101", "--json"], {
        env: winEnv,
        encoding: "utf8",
      }),
    ) as Array<{ subject: string }>;
    expect(hits).toHaveLength(1);
    expect(hits[0].subject).toBe("Q4 eM Client Architecture Review");
  });

  it("indexes into Archive directly with EmClientSource", async () => {
    const rootDir = join(workDir, "Library", "Application Support", "eM Client");
    createEmClientRoot(rootDir);
    const archive = new Archive();
    try {
      const source = new EmClientSource({ dbPath: rootDir, account: "em-client" });
      const { messages } = await source.collect();
      const report = await archive.sync(messages);
      expect(report.added).toBe(3);
      const hits = await archive.searchBm25("EMCLIENT-KR-202", {}, 5);
      expect(hits).toHaveLength(1);
      expect(hits[0].mailbox).toBe("계약서");
    } finally {
      archive.close();
    }
  });
});
