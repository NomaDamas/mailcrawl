import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Archive } from "../src/archive.js";
import {
  assertStandaloneOnnxMemory,
  MIN_LEGACY_ONNX_RAM_BYTES,
  MIN_NATIVE_ONNX_RAM_BYTES,
  standaloneOnnxMinMemoryBytes,
} from "../src/embedding.js";
import {
  activeLexicalAnalyzerVersion,
  LEXICAL_ANALYZER_VERSION,
  LIGHTWEIGHT_LEXICAL_ANALYZER_VERSION,
  resolvedLexicalMode,
  tokenizeLightweight,
} from "../src/lexical.js";
import { kiwiDaemonSocketPath, shouldUseKiwiDaemon } from "../src/kiwi-daemon.js";
import type { MailMessage } from "../src/types.js";

const GIB = 1024 ** 3;

function makeMessage(index: number, subject: string, text: string): MailMessage {
  return {
    accountId: "work",
    mailbox: "INBOX",
    providerKey: `lowspec-p${index}`,
    messageId: `lowspec-m${index}`,
    threadId: `lowspec-t${index}`,
    subject,
    from: `sender${index}@example.com`,
    to: ["team@example.com"],
    cc: [],
    date: "2026-12-26T10:00:00Z",
    text,
  };
}

describe("low-spec SQLite pragmas and WAL checkpointing", () => {
  it("configures busy_timeout, WAL, synchronous=NORMAL, journal_size_limit, cache_size, and checkpoints writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mailcrawl-sqlite-pragmas-"));
    const dbPath = join(dir, "archive.sqlite");
    const archive = new Archive(dbPath);
    try {
      expect(archive.db.pragma("busy_timeout", { simple: true })).toBe(5_000);
      expect(String(archive.db.pragma("journal_mode", { simple: true })).toLowerCase()).toBe("wal");
      expect(archive.db.pragma("synchronous", { simple: true })).toBe(1);
      expect(archive.db.pragma("journal_size_limit", { simple: true })).toBe(16 * 1024 * 1024);
      expect(Number(archive.db.pragma("cache_size", { simple: true }))).toBeLessThanOrEqual(-8_000);
      expect(archive.db.pragma("foreign_keys", { simple: true })).toBe(1);

      const batch = Array.from({ length: 60 }, (_, idx) =>
        makeMessage(idx, `Batch ${idx}`, `Routine update number ${idx}`),
      );
      const report = await archive.sync(batch);
      expect(report.added).toBe(60);
    } finally {
      archive.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("low-spec standalone ONNX embedder memory gate", () => {
  it("blocks standalone native and legacy-onnx on 8 GiB hosts with actionable guidance", () => {
    expect(standaloneOnnxMinMemoryBytes("native")).toBe(MIN_NATIVE_ONNX_RAM_BYTES);
    expect(standaloneOnnxMinMemoryBytes("legacy-onnx")).toBe(MIN_LEGACY_ONNX_RAM_BYTES);

    expect(() =>
      assertStandaloneOnnxMemory("native", { totalMemBytes: 8 * GIB, env: {} }),
    ).toThrow(/inl serve/);
    expect(() =>
      assertStandaloneOnnxMemory("legacy-onnx", { totalMemBytes: 8 * GIB, env: {} }),
    ).toThrow(/MAILCRAWL_ALLOW_LOW_MEM_ONNX=1/);
  });

  it("allows standalone ONNX when RAM meets the floor or explicit override is set", () => {
    expect(() =>
      assertStandaloneOnnxMemory("native", { totalMemBytes: 16 * GIB, env: {} }),
    ).not.toThrow();
    expect(() =>
      assertStandaloneOnnxMemory("legacy-onnx", { totalMemBytes: 12 * GIB, env: {} }),
    ).not.toThrow();
    expect(() =>
      assertStandaloneOnnxMemory("native", {
        totalMemBytes: 8 * GIB,
        env: { MAILCRAWL_ALLOW_LOW_MEM_ONNX: "1" },
      }),
    ).not.toThrow();
  });
});

describe("low-spec lexical mode and CJK bigram+unigram Korean recall", () => {
  it("resolves modes across explicit overrides and auto RAM threshold", () => {
    expect(resolvedLexicalMode({ env: { MAILCRAWL_LEXICAL_MODE: "lightweight" } })).toBe("lightweight");
    expect(resolvedLexicalMode({ env: { MAILCRAWL_LEXICAL_MODE: "kiwi" } })).toBe("kiwi");
    expect(resolvedLexicalMode({ env: { MAILCRAWL_LEXICAL_MODE: "mock" } })).toBe("mock");
    expect(
      resolvedLexicalMode({ env: { MAILCRAWL_LEXICAL_MODE: "auto" }, totalMemBytes: 8 * GIB }),
    ).toBe("lightweight");
    expect(
      resolvedLexicalMode({ env: { MAILCRAWL_LEXICAL_MODE: "auto" }, totalMemBytes: 16 * GIB }),
    ).toBe("kiwi");
    expect(
      activeLexicalAnalyzerVersion({ env: { MAILCRAWL_LEXICAL_MODE: "lightweight" } }),
    ).toBe(LIGHTWEIGHT_LEXICAL_ANALYZER_VERSION);
    expect(
      activeLexicalAnalyzerVersion({ env: { MAILCRAWL_LEXICAL_MODE: "kiwi" } }),
    ).toBe(LEXICAL_ANALYZER_VERSION);
  });

  it("preserves 2-char Korean recall, sub-compound hits, particle stripping, and CJK matching", async () => {
    expect(tokenizeLightweight("ko", "보안계획서를")).toBe("보안 안계 계획 획서");
    expect(tokenizeLightweight("ko", "보안")).toBe("보안");
    expect(tokenizeLightweight("ko", "집")).toBe("집");
    expect(tokenizeLightweight("ja", "契約更新")).toBe("契約 約更 更新");
    expect(tokenizeLightweight("zh", "合同更新")).toBe("合同 同更 更新");

    const previousMode = process.env.MAILCRAWL_LEXICAL_MODE;
    process.env.MAILCRAWL_LEXICAL_MODE = "lightweight";
    const archive = new Archive();
    try {
      await archive.sync([
        makeMessage(0, "보안 점검", "2026년 보안계획서를 검토해주세요."),
        makeMessage(1, "계약 안내", "계약 갱신 조건을 확인 부탁드립니다."),
        makeMessage(2, "세무 처리", "세금계산서 발행 요청 건입니다."),
        makeMessage(3, "주간 회의", "회의에서 논의된 회의록을 공유합니다."),
      ]);

      for (const query of ["보안", "계획서", "보안계획서", "보안계획서를", "계약", "세금", "회의"]) {
        const hits = await archive.searchBm25(query);
        expect(hits.length, `expected hit for Korean query "${query}"`).toBeGreaterThan(0);
      }
      expect(archive.status().fts.status).toBe("healthy");
    } finally {
      archive.close();
      if (previousMode === undefined) delete process.env.MAILCRAWL_LEXICAL_MODE;
      else process.env.MAILCRAWL_LEXICAL_MODE = previousMode;
    }
  });

  it("gates Kiwi daemon usage cleanly by environment and platform", () => {
    expect(shouldUseKiwiDaemon({ NODE_ENV: "test" })).toBe(false);
    expect(shouldUseKiwiDaemon({ MAILCRAWL_KIWI_DAEMON: "0" })).toBe(false);
    expect(shouldUseKiwiDaemon({ MAILCRAWL_KIWI_DAEMON: "false" })).toBe(false);
    if (process.platform !== "win32") {
      expect(shouldUseKiwiDaemon({})).toBe(true);
      expect(shouldUseKiwiDaemon({ NODE_ENV: "test", MAILCRAWL_KIWI_DAEMON: "1" })).toBe(true);
    }
    const sock = kiwiDaemonSocketPath(
      { modelDir: "/tmp/model", loadTypoDict: false, loadMultiDict: false },
      {},
    );
    expect(sock.endsWith(".sock")).toBe(true);
    expect(sock.length).toBeLessThan(100);
  });
});
