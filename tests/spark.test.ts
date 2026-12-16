import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Archive } from "../src/archive.js";
import { detectLocalMailClients, SparkSource } from "../src/local-clients.js";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "mailcrawl-spark-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function createSparkCoreData(coreDataDir: string): void {
  mkdirSync(coreDataDir, { recursive: true });

  const msgDb = new Database(join(coreDataDir, "messages.sqlite"));
  try {
    msgDb.pragma("journal_mode = WAL");
    msgDb.exec(`
      CREATE TABLE accounts (
        pk INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        accountType INTEGER NOT NULL,
        accountTitle TEXT NOT NULL,
        ownerFullName TEXT
      );
      CREATE TABLE folders (
        pk INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        accountPk INTEGER NOT NULL,
        parentPk INTEGER,
        folderName TEXT NOT NULL,
        folderPath TEXT,
        imapPath TEXT
      );
      CREATE TABLE messageFoldersInfo (
        pk INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        messagePk INTEGER NOT NULL,
        folderPk INTEGER NOT NULL,
        unifiedFolderPk INTEGER NOT NULL
      );
      CREATE TABLE messages (
        pk INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        accountPk INTEGER NOT NULL,
        userPk INTEGER NOT NULL,
        messageType INTEGER NOT NULL,
        creationDate INTEGER NOT NULL,
        receivedDate INTEGER NOT NULL,
        inReplyTo TEXT,
        flags INTEGER NOT NULL,
        unseen INTEGER NOT NULL,
        starred INTEGER NOT NULL,
        inInbox INTEGER NOT NULL,
        inSent INTEGER NOT NULL,
        inDrafts INTEGER NOT NULL,
        messageId TEXT,
        messageFrom TEXT,
        messageFromMailbox TEXT,
        messageSender TEXT,
        messageTo TEXT,
        messageCc TEXT,
        subject TEXT,
        shortBody TEXT,
        conversationPk INTEGER,
        meta TEXT
      );
    `);

    msgDb.prepare("INSERT INTO accounts (pk, accountType, accountTitle, ownerFullName) VALUES (?, ?, ?, ?)").run(
      1,
      1,
      "Jeffrey@Example.com",
      "Jeffrey Kim",
    );
    msgDb.prepare("INSERT INTO folders (pk, accountPk, parentPk, folderName, folderPath, imapPath) VALUES (?, ?, ?, ?, ?, ?)").run(
      10,
      1,
      null,
      "INBOX",
      "INBOX",
      "INBOX",
    );
    msgDb.prepare("INSERT INTO folders (pk, accountPk, parentPk, folderName, folderPath, imapPath) VALUES (?, ?, ?, ?, ?, ?)").run(
      11,
      1,
      null,
      "계약".normalize("NFD"),
      `/${"계약".normalize("NFD")}`,
      "계약".normalize("NFD"),
    );

    const insertMsg = msgDb.prepare(`
      INSERT INTO messages (
        pk, accountPk, userPk, messageType, creationDate, receivedDate, inReplyTo,
        flags, unseen, starred, inInbox, inSent, inDrafts,
        messageId, messageFrom, messageFromMailbox, messageSender, messageTo, messageCc, subject, shortBody, conversationPk, meta
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insertMsg.run(
      101,
      1,
      1,
      0,
      1797327000,
      1797327000,
      "spark-parent-100@acme.io",
      0,
      0,
      1,
      1,
      0,
      0,
      "spark-101@acme.io",
      "Alice Lead <alice@acme.io>",
      "alice@acme.io",
      null,
      "Jeffrey Kim <jeffrey@example.com>,Bob <bob@acme.io>",
      "Carol <carol@acme.io>",
      "Spark FTS5 Full Body Message",
      "Short snippet only",
      1,
      null,
    );
    insertMsg.run(
      102,
      1,
      1,
      0,
      1797330600,
      1797330600,
      null,
      0,
      1,
      0,
      0,
      0,
      0,
      "spark-102@korea.example",
      "Park <park@korea.example>",
      "park@korea.example",
      null,
      "jeffrey@example.com",
      null,
      "스파크 HTML 캐시 본문 테스트",
      "스니펫",
      2,
      null,
    );
    insertMsg.run(
      103,
      1,
      1,
      0,
      1797334200,
      1797334200,
      null,
      0,
      0,
      0,
      0,
      1,
      0,
      "spark-103@acme.io",
      "jeffrey@example.com",
      "jeffrey@example.com",
      null,
      "vendor@partner.io",
      null,
      "Spark Snippet Fallback Sent Mail",
      "Snippet fallback token SPARK-SNIPPET-303",
      3,
      null,
    );
    insertMsg.run(
      104,
      1,
      1,
      0,
      1797335000,
      1797335000,
      null,
      0,
      0,
      0,
      0,
      0,
      0,
      "spark-transcript-104@acme.io",
      "Spark <spark@readdle.com>",
      "spark@readdle.com",
      null,
      "jeffrey@example.com",
      null,
      "Meeting Transcript Should Be Excluded",
      "Transcript snippet",
      4,
      JSON.stringify({ mtid: "transcript-104", mtskp: 1 }),
    );

    msgDb.prepare("INSERT INTO messageFoldersInfo (messagePk, folderPk, unifiedFolderPk) VALUES (?, ?, ?)").run(101, 10, 1);
    msgDb.prepare("INSERT INTO messageFoldersInfo (messagePk, folderPk, unifiedFolderPk) VALUES (?, ?, ?)").run(102, 11, 2);
  } finally {
    msgDb.close();
  }

  const ftsDb = new Database(join(coreDataDir, "search_fts5.sqlite"));
  try {
    ftsDb.pragma("journal_mode = WAL");
    ftsDb.exec(`
      CREATE VIRTUAL TABLE messagesfts USING fts5(messagePk, messageFrom, messageTo, subject, searchBody, additionalText);
    `);
    ftsDb
      .prepare("INSERT INTO messagesfts (messagePk, messageFrom, messageTo, subject, searchBody, additionalText) VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        "101",
        "alice@acme.io",
        "jeffrey@example.com",
        "spark fts5 full body message",
        "full body indexed by spark fts5: spark-fts5-token-101.",
        "",
      );
    ftsDb
      .prepare("INSERT INTO messagesfts (messagePk, messageFrom, messageTo, subject, searchBody, additionalText) VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        "102",
        "park@korea.example",
        "jeffrey@example.com",
        "스파크 html 캐시 본문 테스트",
        "안녕하세요, 스파크 gzip html 캐시 토큰 spark-gzip-html-202 입니다.",
        "",
      );
  } finally {
    ftsDb.close();
  }

  const cacheDb = new Database(join(coreDataDir, "cache.sqlite"));
  try {
    cacheDb.pragma("journal_mode = WAL");
    cacheDb.exec(`
      CREATE TABLE messageBodyHtml (
        pk INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        messagePk INTEGER NOT NULL,
        lastAccessDate INTEGER NOT NULL,
        dataSize INTEGER NOT NULL,
        data BLOB
      );
    `);
    const gzippedHtml = gzipSync(
      Buffer.from("<html><body><p>안녕하세요,</p><p>스파크 gzip HTML 캐시 토큰 <b>SPARK-GZIP-HTML-202</b> 입니다.</p></body></html>", "utf8"),
    );
    cacheDb
      .prepare("INSERT INTO messageBodyHtml (messagePk, lastAccessDate, dataSize, data) VALUES (?, ?, ?, ?)")
      .run(102, 1797330700, gzippedHtml.length, gzippedHtml);
  } finally {
    cacheDb.close();
  }
}

describe("Spark Desktop v3 & Classic SQLite support", () => {
  it("reads messages.sqlite joined with search_fts5.sqlite, gzipped cache.sqlite HTML, folders, and snippet fallback", async () => {
    const coreDataDir = join(workDir, "Library", "Application Support", "Spark Desktop", "core-data");
    createSparkCoreData(coreDataDir);

    const source = new SparkSource({ dbPath: coreDataDir, account: "spark" });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toHaveLength(3);

    const ftsMsg = result.messages.find((m) => m.messageId === "<spark-101@acme.io>");
    expect(ftsMsg).toMatchObject({
      accountId: "spark",
      mailbox: "INBOX",
      subject: "Spark FTS5 Full Body Message",
      inReplyTo: "<spark-parent-100@acme.io>",
      from: "alice@acme.io",
      to: ["jeffrey@example.com", "bob@acme.io"],
      cc: ["carol@acme.io"],
      date: "2026-12-15T09:30:00.000Z",
    });
    expect(ftsMsg?.text).toContain("spark-fts5-token-101");

    const htmlMsg = result.messages.find((m) => m.messageId === "<spark-102@korea.example>");
    expect(htmlMsg?.mailbox).toBe("계약");
    expect(htmlMsg?.text).toContain("SPARK-GZIP-HTML-202");
    expect(htmlMsg?.text).not.toContain("<html>");

    const sentMsg = result.messages.find((m) => m.messageId === "<spark-103@acme.io>");
    expect(sentMsg?.mailbox).toBe("Sent");
    expect(sentMsg?.text).toContain("SPARK-SNIPPET-303");
  });

  it("reads safely via WAL snapshot fallback when messages.sqlite is exclusively locked", async () => {
    const coreDataDir = join(workDir, "Library", "Application Support", "Spark Desktop", "core-data");
    createSparkCoreData(coreDataDir);
    const lockDb = new Database(join(coreDataDir, "messages.sqlite"));
    try {
      lockDb.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
      const source = new SparkSource({ dbPath: coreDataDir, account: "spark" });
      const result = await source.collect();
      expect(result.failures).toEqual([]);
      expect(result.messages).toHaveLength(3);
    } finally {
      lockDb.exec("ROLLBACK;");
      lockDb.close();
    }
  });

  it("auto-detects macOS App Store, Direct, Classic, and Windows paths while omitting Linux", async () => {
    const appStoreDir = join(
      workDir,
      "Library",
      "Containers",
      "com.readdle.SparkDesktop.appstore",
      "Data",
      "Library",
      "Application Support",
      "Spark Desktop",
      "core-data",
    );
    const classicDir = join(
      workDir,
      "Library",
      "Group Containers",
      "3L68KQB4HG.group.com.readdle.smartemail",
      "databases",
    );
    createSparkCoreData(appStoreDir);
    createSparkCoreData(classicDir);

    const macReport = await detectLocalMailClients({ home: workDir, platform: "darwin", env: {} });
    const sparkMac = macReport.clients.find((c) => c.id === "spark");
    expect(sparkMac?.detected).toBe(true);
    expect(sparkMac?.readable).toBe(true);
    expect(sparkMac?.paths).toHaveLength(2);
    expect(sparkMac?.accounts).toContain("jeffrey@example.com");

    const appData = join(workDir, "AppData", "Roaming");
    createSparkCoreData(join(appData, "Spark Desktop", "core-data"));
    const winEnv = { ...process.env, APPDATA: appData, MAILCRAWL_CLIENT_HOME: workDir, MAILCRAWL_CLIENT_PLATFORM: "win32" };
    const winReport = await detectLocalMailClients({ home: workDir, platform: "win32", env: winEnv });
    const sparkWin = winReport.clients.find((c) => c.id === "spark");
    expect(sparkWin?.detected).toBe(true);
    expect(sparkWin?.readable).toBe(true);

    const linuxReport = await detectLocalMailClients({ home: workDir, platform: "linux", env: {} });
    expect(linuxReport.clients.find((c) => c.id === "spark")).toBeUndefined();
  });

  it("syncs end-to-end via CLI with idempotent incremental re-sync and BM25 search", async () => {
    const coreDataDir = join(workDir, "Library", "Application Support", "Spark Desktop", "core-data");
    createSparkCoreData(coreDataDir);
    const env = { ...process.env, MAILCRAWL_CLIENT_HOME: workDir, MAILCRAWL_CLIENT_PLATFORM: "darwin" };
    const cliEntry = join(process.cwd(), "dist", "cli", "index.js");
    const dataDir = join(workDir, "spark-cli-data");

    const sync1 = JSON.parse(
      execFileSync(process.execPath, [cliEntry, "--data-dir", dataDir, "sync", "--source", "spark", "--json"], {
        env,
        encoding: "utf8",
      }),
    ) as { added: number; client: string };
    expect(sync1.added).toBe(3);
    expect(sync1.client).toBe("spark");

    const sync2 = JSON.parse(
      execFileSync(process.execPath, [cliEntry, "--data-dir", dataDir, "sync", "--source", "spark", "--json"], {
        env,
        encoding: "utf8",
      }),
    ) as { added: number; unchanged: number };
    expect(sync2.added).toBe(0);
    expect(sync2.unchanged).toBe(3);

    const hits = JSON.parse(
      execFileSync(process.execPath, [cliEntry, "--data-dir", dataDir, "search:bm25", "SPARK-GZIP-HTML-202", "--json"], {
        env,
        encoding: "utf8",
      }),
    ) as Array<{ subject: string; mailbox: string }>;
    expect(hits).toHaveLength(1);
    expect(hits[0].subject).toBe("스파크 HTML 캐시 본문 테스트");
    expect(hits[0].mailbox).toBe("계약");
  });

  it("indexes into Archive directly with SparkSource", async () => {
    const coreDataDir = join(workDir, "Library", "Application Support", "Spark Desktop", "core-data");
    createSparkCoreData(coreDataDir);
    const archive = new Archive();
    try {
      const source = new SparkSource({ dbPath: coreDataDir, account: "spark" });
      const { messages } = await source.collect();
      const report = await archive.sync(messages);
      expect(report.added).toBe(3);
      const hits = await archive.searchBm25("SPARK-FTS5-TOKEN-101", {}, 5);
      expect(hits).toHaveLength(1);
      expect(hits[0].from).toBe("alice@acme.io");
    } finally {
      archive.close();
    }
  });
});
