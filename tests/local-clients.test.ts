import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Archive } from "../src/archive.js";
import { FilesSource, extractEmlxRaw } from "../src/files-source.js";
import { detectLocalMailClients, MailspringSource } from "../src/local-clients.js";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "mailcrawl-local-clients-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function makeEmlx(rawMime: string): string {
  const bytes = Buffer.byteLength(rawMime, "utf8");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>flags</key><integer>8590195713</integer></dict></plist>\n`;
  return `${bytes}\n${rawMime}${plist}`;
}

function createMailspringDb(dbPath: string): void {
  mkdirSync(join(dbPath, ".."), { recursive: true });
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE Account (id TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE Message (
      id TEXT PRIMARY KEY,
      accountId TEXT,
      threadId TEXT,
      headerMessageId TEXT,
      date INTEGER,
      subject TEXT,
      snippet TEXT,
      unread INTEGER,
      data TEXT
    );
    CREATE TABLE MessageBody (id TEXT PRIMARY KEY, value TEXT);
  `);
  db.prepare("INSERT INTO Account (id, data) VALUES (?, ?)").run(
    "acc-1",
    JSON.stringify({ id: "acc-1", emailAddress: "alice@example.com" }),
  );
  db.prepare(
    "INSERT INTO Message (id, accountId, threadId, headerMessageId, date, subject, snippet, unread, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "msg-1",
    "acc-1",
    "thr-1",
    "<ms-1@example.com>",
    1765000000,
    "Q4 Design Review",
    "Here is the summary",
    0,
    JSON.stringify({
      from: [{ email: "boss@example.com", name: "Boss" }],
      to: [{ email: "alice@example.com", name: "Alice" }],
      cc: [{ email: "team@example.com" }],
      folder: { displayName: "INBOX", name: "inbox" },
      labels: [],
    }),
  );
  db.prepare("INSERT INTO MessageBody (id, value) VALUES (?, ?)").run(
    "msg-1",
    "<div><p>Hello Alice,</p><p>Let us finalize the Q4 roadmap tomorrow.</p></div>",
  );
  db.close();
}

describe("Apple Mail .emlx support", () => {
  it("extracts exact MIME bytes before the trailing Apple plist", () => {
    const mime = "From: alice@example.com\r\nTo: bob@example.com\r\nSubject: Hello\r\nMessage-ID: <emlx-1@example.com>\r\nDate: Mon, 01 Dec 2026 09:00:00 +0000\r\n\r\nBody text from Apple Mail.\r\n";
    const extracted = extractEmlxRaw(Buffer.from(makeEmlx(mime), "utf8")).toString("utf8");
    expect(extracted).toBe(mime);
  });

  it("collects .emlx files from Apple Mail V10 hierarchy and derives mailbox from enclosing .mbox", async () => {
    const messagesDir = join(workDir, "Library", "Mail", "V10", "ACC-UUID", "INBOX.mbox", "GUID", "Data", "0", "Messages");
    mkdirSync(messagesDir, { recursive: true });
    const mime = "From: sender@example.com\r\nTo: me@icloud.com\r\nSubject: Apple Mail Invoice 90210\r\nMessage-ID: <apple-90210@example.com>\r\nDate: Tue, 02 Dec 2026 10:00:00 +0000\r\n\r\nInvoice total is 50000 KRW.\r\n";
    writeFileSync(join(messagesDir, "101.emlx"), makeEmlx(mime));

    const source = new FilesSource({ paths: [join(workDir, "Library", "Mail")], account: "apple-mail" });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].subject).toBe("Apple Mail Invoice 90210");
    expect(result.messages[0].mailbox).toBe("INBOX");
    expect(result.messages[0].text).toContain("50000 KRW");
  });
});

describe("Thunderbird extensionless mbox support", () => {
  it("detects and reads Thunderbird extensionless mbox files while ignoring .msf and metadata", async () => {
    const imapDir = join(workDir, "Library", "Thunderbird", "Profiles", "abc.default-release", "ImapMail", "imap.gmail.com");
    mkdirSync(imapDir, { recursive: true });
    const mbox = [
      "From - Tue Dec 02 11:00:00 2026",
      "From: partner@vendor.com",
      "To: jeffrey@example.com",
      "Subject: Thunderbird Contract Draft",
      "Message-ID: <tb-1@vendor.com>",
      "Date: Tue, 02 Dec 2026 11:00:00 +0000",
      "",
      "Attached is the revised contract draft.",
      "",
    ].join("\r\n");
    writeFileSync(join(imapDir, "INBOX"), mbox);
    writeFileSync(join(imapDir, "INBOX.msf"), "// <!-- <mdb:mork:z v=\"1.4\"/> -->\n");
    writeFileSync(join(imapDir, "msgFilterRules.dat"), "version=\"9\"\n");
    writeFileSync(
      join(imapDir, "Releases.2026"),
      [
        "From - Tue Dec 02 12:00:00 2026",
        "From: release@vendor.com",
        "To: jeffrey@example.com",
        "Subject: Release 2026 Notes",
        "Message-ID: <tb-2@vendor.com>",
        "Date: Tue, 02 Dec 2026 12:00:00 +0000",
        "",
        "Dotted Thunderbird folder works too.",
        "",
      ].join("\r\n"),
    );

    const source = new FilesSource({
      paths: [join(workDir, "Library", "Thunderbird", "Profiles")],
      account: "thunderbird",
      includeExtensionlessMbox: true,
    });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toHaveLength(2);
    const inbox = result.messages.find((m) => m.subject === "Thunderbird Contract Draft");
    expect(inbox?.mailbox).toBe("INBOX");
    expect(inbox?.text).toContain("revised contract draft");
    const dotted = result.messages.find((m) => m.subject === "Release 2026 Notes");
    expect(dotted?.text).toContain("Dotted Thunderbird folder works too.");
  });
});

describe("Mailspring SQLite support", () => {
  it("reads messages and stripped HTML bodies read-only from edgehill.db", async () => {
    const dbPath = join(workDir, "Library", "Application Support", "Mailspring", "edgehill.db");
    createMailspringDb(dbPath);

    const source = new MailspringSource({ dbPath, account: "mailspring" });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].subject).toBe("Q4 Design Review");
    expect(result.messages[0].from).toBe("boss@example.com");
    expect(result.messages[0].to).toEqual(["alice@example.com"]);
    expect(result.messages[0].text).toContain("finalize the Q4 roadmap");
    expect(result.messages[0].text).not.toContain("<div>");
  });

  it("matches real Mailspring-Sync edgehill.db schema without snippet column, using Folder map and config.json accounts", async () => {
    const msDir = join(workDir, "Library", "Application Support", "Mailspring");
    const dbPath = join(msDir, "edgehill.db");
    mkdirSync(msDir, { recursive: true });
    writeFileSync(join(msDir, "config.json"), JSON.stringify({ accounts: [{ emailAddress: "RealUser@Example.com" }] }));

    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE Folder (id TEXT PRIMARY KEY, data TEXT, accountId TEXT, version INTEGER, path TEXT, role TEXT);
        CREATE TABLE Message (id TEXT PRIMARY KEY, data TEXT, accountId TEXT, version INTEGER, headerMessageId TEXT, subject TEXT, gMsgId TEXT, date INTEGER, draft INTEGER, unread INTEGER, starred INTEGER, threadId TEXT);
        CREATE TABLE MessageBody (id TEXT PRIMARY KEY, value TEXT, fetchedAt TEXT);
      `);
      db.prepare("INSERT INTO Folder VALUES (?, ?, ?, ?, ?, ?)").run(
        "fld-inbox",
        JSON.stringify({ path: "INBOX", role: "inbox" }),
        "acc-1",
        1,
        "INBOX",
        "inbox",
      );
      db.prepare("INSERT INTO Message VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "msg-real-1",
        JSON.stringify({
          id: "msg-real-1",
          hMsgId: "<real-ms-1@example.com>",
          rthMsgId: "<parent-ms-0@example.com>",
          subject: "Real Mailspring Schema Test",
          snippet: "Fallback snippet from JSON data",
          from: [{ email: "sender@example.com" }],
          to: [{ email: "realuser@example.com" }],
          cc: [],
          folders: { "fld-inbox": 1 },
          labels: [],
          date: 1796209200,
        }),
        "acc-1",
        2,
        "<real-ms-1@example.com>",
        "Real Mailspring Schema Test",
        "0",
        1796209200,
        0,
        1,
        0,
        "thr-real-1",
      );
      db.prepare("INSERT INTO MessageBody VALUES (?, ?, ?)").run(
        "msg-real-1",
        "<p>Verified against <strong>Mailspring-Sync</strong> schema.</p>",
        "2026-12-15 00:00:00",
      );
    } finally {
      db.close();
    }

    const detected = await detectLocalMailClients({ home: workDir, platform: "darwin", env: {} });
    const ms = detected.clients.find((c) => c.id === "mailspring");
    expect(ms?.detected).toBe(true);
    expect(ms?.readable).toBe(true);
    expect(ms?.accounts).toEqual(["realuser@example.com"]);

    const source = new MailspringSource({ dbPath, account: "mailspring" });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({
      subject: "Real Mailspring Schema Test",
      mailbox: "INBOX",
      messageId: "<real-ms-1@example.com>",
      inReplyTo: "<parent-ms-0@example.com>",
      from: "sender@example.com",
      to: ["realuser@example.com"],
    });
    expect(result.messages[0].text).toContain("Verified against Mailspring-Sync schema.");
  });
});

describe("detectLocalMailClients", () => {
  it("auto-discovers Apple Mail, Thunderbird, and Mailspring from a synthetic macOS home", async () => {
    mkdirSync(join(workDir, "Library", "Mail", "V10", "UUID", "INBOX.mbox"), { recursive: true });
    const tbImap = join(workDir, "Library", "Thunderbird", "Profiles", "p1.default", "ImapMail", "imap.naver.com");
    mkdirSync(tbImap, { recursive: true });
    writeFileSync(join(tbImap, "INBOX"), "From - Tue Dec 02 11:00:00 2026\nSubject: Hi\n\nBody\n");
    createMailspringDb(join(workDir, "Library", "Application Support", "Mailspring", "edgehill.db"));

    const report = await detectLocalMailClients({ home: workDir, platform: "darwin", env: {} });
    expect(report.platform).toBe("darwin");
    const byId = new Map(report.clients.map((client) => [client.id, client]));

    expect(byId.get("apple-mail")?.detected).toBe(true);
    expect(byId.get("apple-mail")?.readable).toBe(true);
    expect(byId.get("thunderbird")?.detected).toBe(true);
    expect(byId.get("thunderbird")?.accounts).toContain("imap.naver.com");
    expect(byId.get("mailspring")?.detected).toBe(true);
    expect(byId.get("mailspring")?.accounts).toContain("alice@example.com");
  });

  it("syncs end-to-end into Archive and supports BM25 search over Apple Mail and Thunderbird messages", async () => {
    const messagesDir = join(workDir, "Library", "Mail", "V10", "ACC", "INBOX.mbox", "Data", "Messages");
    mkdirSync(messagesDir, { recursive: true });
    writeFileSync(
      join(messagesDir, "1.emlx"),
      makeEmlx("From: finance@acme.io\r\nTo: me@acme.io\r\nSubject: Wire Transfer Receipt 7788\r\nMessage-ID: <wire-7788@acme.io>\r\nDate: Wed, 03 Dec 2026 08:00:00 +0000\r\n\r\nConfirmation number ZX-7788 confirmed.\r\n"),
    );

    const dataDir = join(workDir, "archive");
    mkdirSync(dataDir, { recursive: true });
    const archive = new Archive(join(dataDir, "archive.sqlite"));
    try {
      const source = new FilesSource({ paths: [join(workDir, "Library", "Mail")], account: "apple-mail" });
      const collected = await source.collect();
      const synced = await archive.sync(collected.messages, { excludedCategories: ["spam", "promotions"], files: collected.snapshot });
      expect(synced.added).toBe(1);
      const hits = await archive.searchBm25("ZX-7788", {}, 5);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0].subject).toBe("Wire Transfer Receipt 7788");
    } finally {
      archive.close();
    }
  });
});

describe("CLI clients and local client sync", () => {
  it("supports `mailcrawl clients --json` and `mailcrawl sync --source thunderbird --json`", () => {
    const tbImap = join(workDir, "Library", "Thunderbird", "Profiles", "cli.default", "ImapMail", "imap.example.com");
    mkdirSync(tbImap, { recursive: true });
    writeFileSync(
      join(tbImap, "INBOX"),
      "From - Wed Dec 03 09:00:00 2026\r\nFrom: ops@example.com\r\nTo: me@example.com\r\nSubject: Server Maintenance Notice\r\nMessage-ID: <ops-maint-1@example.com>\r\nDate: Wed, 03 Dec 2026 09:00:00 +0000\r\n\r\nMaintenance window begins at 02:00 UTC.\r\n",
    );
    const dataDir = join(workDir, "cli-data");
    const env = { ...process.env, MAILCRAWL_CLIENT_HOME: workDir, MAILCRAWL_CLIENT_PLATFORM: "darwin" };
    const cliEntry = join(process.cwd(), "dist", "cli", "index.js");

    const clientsRaw = execFileSync(process.execPath, [cliEntry, "clients", "--json"], { env, encoding: "utf8" });
    const clientsReport = JSON.parse(clientsRaw) as { clients: Array<{ id: string; detected: boolean }> };
    expect(clientsReport.clients.find((c) => c.id === "thunderbird")?.detected).toBe(true);

    const syncRaw = execFileSync(process.execPath, [cliEntry, "--data-dir", dataDir, "sync", "--source", "thunderbird", "--json"], { env, encoding: "utf8" });
    const syncReport = JSON.parse(syncRaw) as { added: number; account: string };
    expect(syncReport.added).toBe(1);
    expect(syncReport.account).toBe("thunderbird");
  });
});
