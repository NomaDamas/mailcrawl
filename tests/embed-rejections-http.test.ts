import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Archive } from "../src/archive.js";
import type { EmbedderConfig, MailMessage } from "../src/types.js";

function message(index: number, text: string): MailMessage {
  return {
    accountId: "gmail",
    mailbox: "INBOX",
    providerKey: `http-p${index}`,
    messageId: `http-m${index}`,
    threadId: `http-t${index}`,
    subject: `Subject ${index}`,
    from: `from${index}@example.com`,
    to: ["to@example.com"],
    cc: [],
    date: "2026-08-26T10:00:00Z",
    text,
  };
}

function unitVector(text: string, dimension = 8): number[] {
  const vector = new Array<number>(dimension).fill(0);
  for (let i = 0; i < text.length; i += 1) {
    vector[i % dimension] += (text.charCodeAt(i) % 13) + 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((v) => v / norm);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

async function withServer(
  handler: (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void,
  fn: (url: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    void readJson(req).then((body) => {
      res.setHeader("connection", "close");
      handler(body, req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server failed to bind");
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("HTTP embedder rejection isolation and 413 splitting", () => {
  it("isolates HTTP 400 and 422 poison chunks on openai provider while indexing healthy chunks", async () => {
    for (const statusCode of [400, 422]) {
      await withServer(
        (body, _req, res) => {
          const inputs = (body.input as string[]) ?? [];
          if (inputs.some((text) => text.includes("POISON"))) {
            res.statusCode = statusCode;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: `rejected ${statusCode}` }));
            return;
          }
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({
            data: inputs.map((text, index) => ({ index, embedding: unitVector(text) })),
          }));
        },
        async (url) => {
          const dataDir = mkdtempSync(join(tmpdir(), `mailcrawl-http-${statusCode}-`));
          const config: EmbedderConfig = { provider: "openai", url, model: "test-model", dimension: 8, batchSize: 4 };
          const archive = new Archive(join(dataDir, "archive.sqlite"), config);
          try {
            await archive.sync([
              message(0, "alpha budget report"),
              message(1, "POISON invalid token payload"),
              message(2, "gamma roadmap update"),
            ]);
            const report = await archive.indexSemantic();
            expect(report.embedded).toBe(2);
            expect(report.failed).toBe(1);
            expect(report.errors).toHaveLength(1);
            expect(report.errors[0]).toContain(`HTTP ${statusCode}`);
            expect(archive.status()).toMatchObject({ vectorCount: 2, embeddingBacklog: 0, embeddingFailed: 1 });
            const summary = await archive.semanticSummary();
            expect(summary).toMatchObject({ status: "interrupted", vectorCount: 2, embeddingFailed: 1 });
            const hits = await archive.searchSemantic("alpha budget report");
            expect(hits.length).toBeGreaterThan(0);
            expect(hits.some((hit) => hit.snippet.includes("alpha budget report"))).toBe(true);
          } finally {
            archive.close();
            rmSync(dataDir, { recursive: true, force: true });
          }
        },
      );
    }
  });

  it("preserves HTTP 413 split-and-average recovery for oversized text on openai provider", async () => {
    await withServer(
      (body, _req, res) => {
        const inputs = (body.input as string[]) ?? [];
        if (inputs.length > 1 || inputs.some((text) => text.length > 40)) {
          res.statusCode = 413;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "payload too large" }));
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          data: inputs.map((text, index) => ({ index, embedding: unitVector(text) })),
        }));
      },
      async (url) => {
        const dataDir = mkdtempSync(join(tmpdir(), "mailcrawl-http-413-split-"));
        const config: EmbedderConfig = { provider: "openai", url, model: "test-model", dimension: 8, batchSize: 4 };
        const archive = new Archive(join(dataDir, "archive.sqlite"), config);
        try {
          await archive.sync([
            message(0, "short one"),
            message(1, "word ".repeat(30).trim()),
            message(2, "short two"),
          ]);
          const report = await archive.indexSemantic();
          expect(report.embedded).toBe(3);
          expect(report.failed).toBe(0);
          expect(archive.status()).toMatchObject({ vectorCount: 3, embeddingBacklog: 0, embeddingFailed: 0 });
        } finally {
          archive.close();
          rmSync(dataDir, { recursive: true, force: true });
        }
      },
    );
  });

  it("isolates HTTP 413 and 400 rejections on loopback-http provider", async () => {
    for (const statusCode of [413, 400]) {
      await withServer(
        (body, _req, res) => {
          const texts = (body.texts as string[]) ?? [];
          if (texts.some((text) => text.includes("POISON"))) {
            res.statusCode = statusCode;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: `rejected ${statusCode}` }));
            return;
          }
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ embeddings: texts.map((text) => unitVector(text)) }));
        },
        async (url) => {
          const dataDir = mkdtempSync(join(tmpdir(), `mailcrawl-loopback-${statusCode}-`));
          const config: EmbedderConfig = { provider: "loopback-http", url: `${url}/embed`, model: "local-test", dimension: 8, batchSize: 4 };
          const archive = new Archive(join(dataDir, "archive.sqlite"), config);
          try {
            await archive.sync([
              message(0, "healthy alpha"),
              message(1, "POISON oversized chunk"),
              message(2, "healthy beta"),
            ]);
            const report = await archive.indexSemantic();
            expect(report.embedded).toBe(2);
            expect(report.failed).toBe(1);
            expect(report.errors[0]).toContain(`HTTP ${statusCode}`);
            expect(archive.status()).toMatchObject({ vectorCount: 2, embeddingFailed: 1 });
          } finally {
            archive.close();
            rmSync(dataDir, { recursive: true, force: true });
          }
        },
      );
    }
  });

  it("forwards truncate: true to tei and openai servers when enabled", async () => {
    const seenBodies: Record<string, unknown>[] = [];
    await withServer(
      (body, _req, res) => {
        seenBodies.push(body);
        const inputs = ((body.input ?? body.inputs) as string[]) ?? [];
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        if (Array.isArray(body.inputs)) {
          res.end(JSON.stringify(inputs.map((text) => unitVector(text))));
        } else {
          res.end(JSON.stringify({ data: inputs.map((text, index) => ({ index, embedding: unitVector(text) })) }));
        }
      },
      async (url) => {
        for (const provider of ["openai", "tei"] as const) {
          const dataDir = mkdtempSync(join(tmpdir(), `mailcrawl-truncate-${provider}-`));
          const config: EmbedderConfig = { provider, url, model: "test-model", dimension: 8, truncate: true };
          const archive = new Archive(join(dataDir, "archive.sqlite"), config);
          try {
            await archive.sync([message(0, "truncate test message")]);
            const report = await archive.indexSemantic();
            expect(report.embedded).toBe(1);
            expect(report.failed).toBe(0);
          } finally {
            archive.close();
            rmSync(dataDir, { recursive: true, force: true });
          }
        }
      },
    );
    expect(seenBodies).toHaveLength(2);
    expect(seenBodies.every((body) => body.truncate === true)).toBe(true);
  });

  it("propagates HTTP 500 server errors without marking chunks failed", async () => {
    await withServer(
      (_body, _req, res) => {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: "server down" }));
      },
      async (url) => {
        const dataDir = mkdtempSync(join(tmpdir(), "mailcrawl-http-500-"));
        const config: EmbedderConfig = { provider: "openai", url, model: "test-model", dimension: 8 };
        const archive = new Archive(join(dataDir, "archive.sqlite"), config);
        try {
          await archive.sync([message(0, "normal email")]);
          await expect(archive.indexSemantic()).rejects.toThrow("HTTP 500");
          expect(archive.status()).toMatchObject({ vectorCount: 0, embeddingBacklog: 1, embeddingFailed: 0 });
        } finally {
          archive.close();
          rmSync(dataDir, { recursive: true, force: true });
        }
      },
    );
  });
});
