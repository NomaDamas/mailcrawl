import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Archive } from "../src/archive.js";
import { FilesSource } from "../src/files-source.js";
import { detectLocalMailClients } from "../src/local-clients.js";

const FLAG_SEP = process.platform === "win32" ? ";" : ":";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "mailcrawl-maildir-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function makeMime(options: { from: string; to: string; subject: string; messageId: string; date: string; body: string }): string {
  return [
    `From: ${options.from}`,
    `To: ${options.to}`,
    `Subject: ${options.subject}`,
    `Message-ID: ${options.messageId}`,
    `Date: ${options.date}`,
    "",
    options.body,
    "",
  ].join("\r\n");
}

describe("Maildir support in FilesSource", () => {
  it("reads RFC 5322 messages from cur/ and new/, skips tmp/, dotfiles, and root metadata", async () => {
    const root = join(workDir, "Maildir");
    mkdirSync(join(root, "cur"), { recursive: true });
    mkdirSync(join(root, "new"), { recursive: true });
    mkdirSync(join(root, "tmp"), { recursive: true });

    writeFileSync(
      join(root, "cur", `1765000001.M123P456.mailhost,S=512${FLAG_SEP}2,S`),
      makeMime({
        from: "alice@example.com",
        to: "me@example.com",
        subject: "Maildir Cur Message",
        messageId: "<md-cur-1@example.com>",
        date: "Wed, 03 Dec 2026 09:00:00 +0000",
        body: "Body from cur directory with flags.",
      }),
    );
    writeFileSync(
      join(root, "new", "1765000002.M789P101.mailhost"),
      makeMime({
        from: "bob@example.com",
        to: "me@example.com",
        subject: "Maildir New Message",
        messageId: "<md-new-2@example.com>",
        date: "Wed, 03 Dec 2026 10:00:00 +0000",
        body: "Body from new directory.",
      }),
    );
    writeFileSync(
      join(root, "tmp", "1765000003.inprogress"),
      makeMime({
        from: "tmp@example.com",
        to: "me@example.com",
        subject: "Should Be Skipped In Tmp",
        messageId: "<md-tmp-3@example.com>",
        date: "Wed, 03 Dec 2026 11:00:00 +0000",
        body: "Must never be indexed.",
      }),
    );
    writeFileSync(join(root, "cur", ".DS_Store"), "binary junk");
    writeFileSync(join(root, "dovecot-uidlist"), "3 V12345 N10\n1 :1765000001\n");
    writeFileSync(join(root, "maildirfolder"), "");
    writeFileSync(join(root, ".mbsyncstate"), "MasterUidValidity 1\n");

    const source = new FilesSource({ paths: [root], account: "mbsync" });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toHaveLength(2);
    expect(result.messages.map((m) => m.subject).sort()).toEqual(["Maildir Cur Message", "Maildir New Message"]);
    for (const message of result.messages) {
      expect(message.mailbox).toBe("INBOX");
    }
  });

  it("does not treat a standalone cur/ directory without sibling new/ or tmp/ as Maildir", async () => {
    const dir = join(workDir, "not-a-maildir", "cur");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "1765000001"),
      makeMime({
        from: "x@example.com",
        to: "y@example.com",
        subject: "False Positive Guard",
        messageId: "<fp-1@example.com>",
        date: "Wed, 03 Dec 2026 09:00:00 +0000",
        body: "Should not be parsed without Maildir sibling dirs.",
      }),
    );

    const source = new FilesSource({ paths: [join(workDir, "not-a-maildir")], account: "files" });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toEqual([]);
  });

  it("derives mailbox names for Maildir++, Evolution, KMail, and NFD Korean folders", async () => {
    const root = join(workDir, "Maildir");
    const folders = [
      { dir: join(root, ".Sent"), id: "<sent-1@example.com>", subject: "Sent Mail", expected: "Sent" },
      { dir: join(root, ".Work.Projects"), id: "<work-1@example.com>", subject: "Work Mail", expected: "Work/Projects" },
      { dir: join(root, "..Archive"), id: "<evo-1@example.com>", subject: "Evolution Archive", expected: "Archive" },
      { dir: join(root, ".inbox.directory", "Invoices"), id: "<kmail-1@example.com>", subject: "KMail Invoice", expected: "Invoices" },
      { dir: join(root, "받은편지함".normalize("NFD")), id: "<ko-1@example.com>", subject: "한글 폴더 메일", expected: "받은편지함" },
    ];
    for (const folder of folders) {
      mkdirSync(join(folder.dir, "cur"), { recursive: true });
      mkdirSync(join(folder.dir, "new"), { recursive: true });
      writeFileSync(
        join(folder.dir, "cur", `1001${FLAG_SEP}2,S`),
        makeMime({
          from: "sender@example.com",
          to: "me@example.com",
          subject: folder.subject,
          messageId: folder.id,
          date: "Wed, 03 Dec 2026 09:00:00 +0000",
          body: `Body for ${folder.expected}`,
        }),
      );
    }

    const source = new FilesSource({ paths: [root], account: "maildir" });
    const result = await source.collect();
    expect(result.failures).toEqual([]);
    expect(result.messages).toHaveLength(folders.length);
    const bySubject = new Map(result.messages.map((m) => [m.subject, m.mailbox]));
    for (const folder of folders) {
      expect(bySubject.get(folder.subject)).toBe(folder.expected);
    }
  });

  it("reads Thunderbird Maildir mode (cur/ + tmp/ without new/) alongside mbox folders", async () => {
    const serverDir = join(workDir, "Library", "Thunderbird", "Profiles", "md.default-release", "ImapMail", "imap.fastmail.com");
    mkdirSync(join(serverDir, "INBOX", "cur"), { recursive: true });
    mkdirSync(join(serverDir, "INBOX", "tmp"), { recursive: true });
    mkdirSync(join(serverDir, "INBOX.sbd", "Releases.2026", "cur"), { recursive: true });
    mkdirSync(join(serverDir, "INBOX.sbd", "Releases.2026", "tmp"), { recursive: true });

    writeFileSync(join(serverDir, "INBOX.msf"), "// mork metadata\n");
    writeFileSync(
      join(serverDir, "INBOX", "cur", "1765001111"),
      makeMime({
        from: "ops@fastmail.com",
        to: "me@fastmail.com",
        subject: "Thunderbird Maildir Inbox",
        messageId: "<tb-md-1@fastmail.com>",
        date: "Thu, 04 Dec 2026 08:00:00 +0000",
        body: "Maildir message stored by Thunderbird.",
      }),
    );
    writeFileSync(
      join(serverDir, "INBOX", "tmp", "1765001112"),
      makeMime({
        from: "tmp@fastmail.com",
        to: "me@fastmail.com",
        subject: "Thunderbird Maildir Tmp",
        messageId: "<tb-md-tmp@fastmail.com>",
        date: "Thu, 04 Dec 2026 08:01:00 +0000",
        body: "Temporary file must be ignored.",
      }),
    );
    writeFileSync(
      join(serverDir, "INBOX.sbd", "Releases.2026", "cur", "1765001113"),
      makeMime({
        from: "release@fastmail.com",
        to: "me@fastmail.com",
        subject: "Thunderbird Dotted Maildir Folder",
        messageId: "<tb-md-2@fastmail.com>",
        date: "Thu, 04 Dec 2026 08:05:00 +0000",
        body: "Dotted folder preserved in Maildir mode.",
      }),
    );
    writeFileSync(
      join(serverDir, "LegacyArchive"),
      [
        "From - Thu Dec 04 09:00:00 2026",
        "From: legacy@fastmail.com",
        "To: me@fastmail.com",
        "Subject: Mixed Mbox Archive",
        "Message-ID: <tb-mbox-3@fastmail.com>",
        "Date: Thu, 04 Dec 2026 09:00:00 +0000",
        "",
        "Legacy mbox folder next to Maildir folders.",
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
    expect(result.messages).toHaveLength(3);
    const bySubject = new Map(result.messages.map((m) => [m.subject, m]));
    expect(bySubject.get("Thunderbird Maildir Inbox")?.mailbox).toBe("INBOX");
    expect(bySubject.get("Thunderbird Dotted Maildir Folder")?.mailbox).toBe("Releases.2026");
    expect(bySubject.get("Mixed Mbox Archive")?.mailbox).toBe("LegacyArchive");
  });

  it("handles incremental sync and Maildir new/ -> cur/ flag renames without duplicates or loss", async () => {
    const inboxDir = join(workDir, "Maildir", "INBOX");
    mkdirSync(join(inboxDir, "cur"), { recursive: true });
    mkdirSync(join(inboxDir, "new"), { recursive: true });
    mkdirSync(join(inboxDir, "tmp"), { recursive: true });
    const newFile = join(inboxDir, "new", "1765002000.M1P1.host");
    writeFileSync(
      newFile,
      makeMime({
        from: "billing@acme.io",
        to: "me@acme.io",
        subject: "Invoice MD-4200",
        messageId: "<md-4200@acme.io>",
        date: "Thu, 04 Dec 2026 12:00:00 +0000",
        body: "Maildir token MD-4200-UNIQUE.",
      }),
    );

    const archive = new Archive();
    try {
      const source1 = new FilesSource({
        paths: [join(workDir, "Maildir")],
        account: "mbsync",
        previous: (rootKey) => archive.sourceFileStates(rootKey),
      });
      const res1 = await source1.collect();
      const sync1 = await archive.sync(res1.messages, { files: res1.snapshot });
      expect(sync1.added).toBe(1);
      expect(res1.filesRead).toBe(1);

      const source2 = new FilesSource({
        paths: [join(workDir, "Maildir")],
        account: "mbsync",
        previous: (rootKey) => archive.sourceFileStates(rootKey),
      });
      const res2 = await source2.collect();
      expect(res2.filesRead).toBe(0);

      renameSync(newFile, join(inboxDir, "cur", `1765002000.M1P1.host${FLAG_SEP}2,S`));
      const source3 = new FilesSource({
        paths: [join(workDir, "Maildir")],
        account: "mbsync",
        previous: (rootKey) => archive.sourceFileStates(rootKey),
      });
      const res3 = await source3.collect();
      await archive.sync(res3.messages, { files: res3.snapshot });
      const hits = await archive.searchBm25("MD-4200-UNIQUE", {}, 5);
      expect(hits).toHaveLength(1);
      expect(hits[0].subject).toBe("Invoice MD-4200");
    } finally {
      archive.close();
    }
  });

  it("supports passing cur/ directly when sibling new/ or tmp/ exists and respects explicit mailbox override", async () => {
    const maildir = join(workDir, "ArchiveBox");
    mkdirSync(join(maildir, "cur"), { recursive: true });
    mkdirSync(join(maildir, "new"), { recursive: true });
    writeFileSync(
      join(maildir, "cur", `1765004000${FLAG_SEP}2,S`),
      makeMime({
        from: "ops@example.com",
        to: "me@example.com",
        subject: "Direct Cur Path Test",
        messageId: "<direct-cur-1@example.com>",
        date: "Thu, 04 Dec 2026 15:00:00 +0000",
        body: "Direct cur leaf read.",
      }),
    );

    const directSource = new FilesSource({ paths: [join(maildir, "cur")], account: "maildir" });
    const directRes = await directSource.collect();
    expect(directRes.failures).toEqual([]);
    expect(directRes.messages).toHaveLength(1);
    expect(directRes.messages[0].mailbox).toBe("ArchiveBox");

    const overrideSource = new FilesSource({ paths: [maildir], account: "maildir", mailbox: "CustomOverride" });
    const overrideRes = await overrideSource.collect();
    expect(overrideRes.messages).toHaveLength(1);
    expect(overrideRes.messages[0].mailbox).toBe("CustomOverride");
  });
});

describe("Betterbird Flatpak detection and CLI E2E", () => {
  it("detects Linux Betterbird Flatpak profiles and syncs Maildir messages via CLI", async () => {
    const bbInbox = join(
      workDir,
      ".var",
      "app",
      "eu.betterbird.Betterbird",
      ".thunderbird",
      "bb123.default-release",
      "ImapMail",
      "imap.betterbird.test",
      "INBOX",
    );
    mkdirSync(join(bbInbox, "cur"), { recursive: true });
    mkdirSync(join(bbInbox, "tmp"), { recursive: true });
    writeFileSync(
      join(bbInbox, "cur", "1765003000"),
      makeMime({
        from: "team@betterbird.eu",
        to: "user@example.com",
        subject: "Betterbird Flatpak Maildir Sync",
        messageId: "<bb-flatpak-1@betterbird.eu>",
        date: "Thu, 04 Dec 2026 14:00:00 +0000",
        body: "Betterbird token BB-FLATPAK-9911.",
      }),
    );

    const linuxEnv = { ...process.env, MAILCRAWL_CLIENT_HOME: workDir, MAILCRAWL_CLIENT_PLATFORM: "linux" };
    const report = await detectLocalMailClients({ home: workDir, platform: "linux", env: linuxEnv });
    const tb = report.clients.find((c) => c.id === "thunderbird");
    expect(tb?.detected).toBe(true);
    expect(tb?.readable).toBe(true);
    expect(tb?.accounts).toContain("imap.betterbird.test");

    const cliEntry = join(process.cwd(), "dist", "cli", "index.js");
    const dataDir = join(workDir, "bb-data");
    const syncOut = JSON.parse(
      execFileSync(process.execPath, [cliEntry, "--data-dir", dataDir, "sync", "--source", "thunderbird", "--json"], {
        env: linuxEnv,
        encoding: "utf8",
      }),
    ) as { added: number; client: string };
    expect(syncOut.added).toBe(1);
    expect(syncOut.client).toBe("thunderbird");

    const searchOut = JSON.parse(
      execFileSync(process.execPath, [cliEntry, "--data-dir", dataDir, "search:bm25", "BB-FLATPAK-9911", "--json"], {
        env: linuxEnv,
        encoding: "utf8",
      }),
    ) as Array<{ subject: string }>;
    expect(searchOut).toHaveLength(1);
    expect(searchOut[0].subject).toBe("Betterbird Flatpak Maildir Sync");
  });
});
