#!/usr/bin/env node
import { Command } from "commander";
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Archive } from "../archive.js";
import { FixtureSource, HimalayaSource } from "../source.js";
import { FilesSource } from "../files-source.js";
import { detectLocalMailClients, EmClientSource, MailspringSource, SparkSource, type LocalMailClientId } from "../local-clients.js";
import type { EmbedderConfig, MailMessage, SearchFilters } from "../types.js";
import { redactDiagnostic } from "../redact.js";
import { inspectKoreanAnalyzer, resolveKiwiModelDir } from "../kiwi-runtime.js";
import {
  DEFAULT_NATIVE_BATCH_SIZE, DEFAULT_NATIVE_MODEL, embeddingModelName,
  nativeModelProfile, parseNativeDevice, parseNativeDtype,
} from "../embedding.js";

const program = new Command();
program.name("mailcrawl").description("Local privacy-first email indexing CLI");
program.option("--data-dir <path>", "archive directory", process.env.MAILCRAWL_DATA_DIR || ".mailcrawl");

const SYNC_CHECKPOINT_BATCH_SIZE = 25;

program
  .command("clients")
  .description("Detect locally installed desktop email clients (Apple Mail, Thunderbird, Mailspring, eM Client, Spark)")
  .option("--home <path>", "override home directory for detection")
  .option("--json")
  .action(async (options: JsonOptions & { home?: string }) => {
    const report = await detectLocalMailClients(options.home ? { home: options.home } : {});
    output(report, options.json);
  });

program
  .command("sync")
  .option("--source <source>", "fixture, himalaya, files, apple-mail, thunderbird, mailspring, em-client, spark, or auto", "himalaya")
  .option("--fixture <path>")
  .option("--path <path>", "files or local client source path (repeatable)", (value: string, previous: string[]) => previous.concat(value), [])
  .option("--account <name>", "account id (files source: defaults to the first --path name)")
  .option("--mailbox <name>", "mailbox name (himalaya: INBOX; files: mbox file name or .eml directory name)")
  .option("--backend <name>")
  .option("--page-size <n>", "envelopes per page", "1000")
  .option("--concurrency <n>", "simultaneous message reads (default 4)")
  .option("--read-timeout <ms>", "deadline for each message read attempt (default 30000)")
  .option("--himalaya-config <path>")
  .option("--include-category <name>", "include a normally excluded category", collect, [])
  .option("--exclude-category <name>", "exclude a classification category", collect, [])
  .option("--json")
  .action(async (options: SyncOptions, command: Command) => {
    const dataDir = command.parent!.opts().dataDir as string;
    const supportedSources = ["fixture", "himalaya", "files", "apple-mail", "thunderbird", "mailspring", "em-client", "spark", "auto"];
    if (!supportedSources.includes(options.source)) throw new Error(`unsupported source: ${options.source}`);
    if (options.source === "fixture" && !options.fixture) throw new Error("--fixture is required for fixture source");
    if (options.source === "himalaya" && !options.account) throw new Error("--account is required for himalaya source");
    if (options.source === "files" && options.path.length === 0) throw new Error("--path is required for files source");
    await mkdir(dataDir, { recursive: true });
    const archive = new Archive(join(dataDir, "archive.sqlite"));
    try {
      const excludedCategories = (options.excludeCategory.length ? options.excludeCategory : ["spam", "promotions"])
        .filter((category) => !options.includeCategory.includes(category));
      if (options.source === "apple-mail" || options.source === "thunderbird" || options.source === "mailspring" || options.source === "em-client" || options.source === "spark" || options.source === "auto") {
        const report = await syncLocalClient(archive, options, excludedCategories);
        output(report, options.json);
        return;
      }
      if (options.source === "files") {
        const source = new FilesSource({
          paths: options.path, account: options.account, mailbox: options.mailbox,
          previous: (rootKey) => archive.sourceFileStates(rootKey, excludedCategories),
        });
        const report = await syncFilesStreamed(archive, source, excludedCategories);
        output(report, options.json);
        return;
      }
      if (options.source === "himalaya") {
        const source = himalayaSource(options);
        const pending: MailMessage[] = [];
        let added = 0;
        let updated = 0;
        let deleted = 0;
        let unchangedMessages = 0;
        const touchedThreadIds = new Set<string>();
        let excluded = 0;
        const excludedByReason: Record<string, number> = {};
        const flush = async (): Promise<void> => {
          if (pending.length === 0) return;
          const report = await archive.sync(pending.splice(0), { excludedCategories, touchedThreadIds });
          added += report.added;
          updated += report.updated;
          deleted += report.deleted;
          unchangedMessages += report.unchanged;
          excluded += report.excluded;
          for (const [reason, count] of Object.entries(report.excludedByReason)) {
            excludedByReason[reason] = (excludedByReason[reason] ?? 0) + count;
          }
        };
        const { messages, failures, unchanged } = await source.collect({
          previous: (providerKey) => archive.messageSourceHash(options.account!, options.mailbox ?? "INBOX", providerKey, excludedCategories),
          checkpoint: async (message) => {
            pending.push(message);
            if (pending.length >= SYNC_CHECKPOINT_BATCH_SIZE) await flush();
          },
        });
        await flush();
        if (messages.length === 0 && failures.length > 0 && unchanged === 0) {
          throw new Error(`source read failed for all ${failures.length} message(s); no messages could be read: ${failures.slice(0, 3).map((failure) => failure.providerKey).join(", ")}`);
        }
        const final = await archive.sync([], { excludedCategories, touchedThreadIds });
        output({
          ...final, added, updated, deleted, unchanged: unchangedMessages + unchanged,
          excluded, excludedByReason, failures,
        }, options.json);
        return;
      }
      const source = fixtureSource(options);
      const { messages, failures } = await source.collect();
      if (messages.length === 0 && failures.length > 0) {
        throw new Error(`source read failed for all ${failures.length} message(s); no messages could be read: ${failures.slice(0, 3).map((failure) => failure.providerKey).join(", ")}`);
      }
      output({ ...await archive.sync(messages, { excludedCategories }), failures }, options.json);
    } finally {
      archive.close();
    }
  });

program
  .command("index")
  .alias("embed")
  .option("--provider <provider>", "embedding provider (inl, native, legacy-onnx, loopback-http, tei, openai)", process.env.MAILCRAWL_EMBEDDER_PROVIDER)
  .option("--model <model>", "native embedding model id")
  .option("--device <device>", "native device: auto, cpu, webgpu, metal")
  .option("--dtype <dtype>", "native quantization: q4f16, q8, fp16, fp32, ...")
  .option("--batch-size <n>", "texts per embedding batch")
  .option("--rebuild", "discard existing vectors and re-embed everything")
  .option("--embed-url <url>")
  .option("--embed-model <model>")
  .option("--embed-dim <n>")
  .option("--query-prefix <prefix>")
  .option("--passage-prefix <prefix>")
  .option("--embed-timeout <ms>")
  .option("--embed-api-key-env <name>", "environment variable holding the API key (tei, openai)")
  .option("--embed-allow-remote", "allow a non-loopback https embedding endpoint (tei, openai)")
  .option("--embed-truncate", "ask the embed server to truncate over-context inputs instead of rejecting them (tei, openai)")
  .option("--json")
  .action(async (options: EmbedOptions & { rebuild?: boolean }, command: Command) => {
    const dataDir = command.parent!.opts().dataDir as string;
    const config = embedderConfig(options);
    const archive = new Archive(join(dataDir, "archive.sqlite"), config);
    try {
      const report = await archive.indexSemantic({ rebuild: options.rebuild === true });
      output({ ...report, embedder: embeddingModelName(config) }, options.json);
    } finally { archive.close(); }
  });

for (const mode of ["bm25", "keyword", "semantic", "hybrid"] as const) {
  program
    .command(`search:${mode}`)
    .argument("<query>")
    .option("--account <id>")
    .option("--mailbox <name>")
    .option("--from <address>")
    .option("--to <address>")
    .option("--thread <id>")
    .option("--after <date>")
    .option("--before <date>")
    .option("--limit <n>", "result limit", "10")
    .option("--provider <provider>", "embedding provider (inl, native, legacy-onnx, loopback-http, tei, openai)", process.env.MAILCRAWL_EMBEDDER_PROVIDER)
    .option("--model <model>", "native embedding model id")
    .option("--device <device>", "native device: auto, cpu, webgpu, metal")
    .option("--dtype <dtype>", "native quantization: q4f16, q8, fp16, fp32, ...")
    .option("--batch-size <n>", "texts per embedding batch")
    .option("--embed-url <url>")
    .option("--embed-model <model>")
    .option("--embed-dim <n>")
    .option("--query-prefix <prefix>")
    .option("--passage-prefix <prefix>")
    .option("--embed-timeout <ms>")
    .option("--embed-api-key-env <name>", "environment variable holding the API key (tei, openai)")
    .option("--embed-allow-remote", "allow a non-loopback https embedding endpoint (tei, openai)")
    .option("--embed-truncate", "ask the embed server to truncate over-context inputs instead of rejecting them (tei, openai)")
    .option("--json")
    .action(async (query: string, options: SearchOptions, command: Command) => {
      const dataDir = command.parent!.opts().dataDir as string;
      const archive = new Archive(join(dataDir, "archive.sqlite"), embedderConfig(options));
      try {
        const result = mode === "bm25" || mode === "keyword"
          ? await archive.searchBm25(query, filters(options), Number(options.limit))
          : mode === "hybrid"
            ? await archive.searchHybrid(query, filters(options), Number(options.limit))
            : await archive.searchSemantic(query, filters(options), Number(options.limit));
        output(result, options.json);
      } finally {
        archive.close();
      }
    });
}

program
  .command("search")
  .argument("<query>")
  .option("--mode <mode>", "fts, keyword, bm25, semantic, hybrid, grep", "bm25")
  .option("--account <id>")
  .option("--mailbox <name>")
  .option("--from <address>")
  .option("--to <address>")
  .option("--thread <id>")
  .option("--after <date>")
  .option("--before <date>")
  .option("--limit <n>", "result limit", "10")
  .option("-i, --ignore-case", "case-insensitive grep match")
  .option("-F, --literal", "treat grep pattern as a literal string")
  .option("-C, --context <n>", "lines of context around each grep match", "0")
  .option("--provider <provider>", "embedding provider (inl, native, legacy-onnx, loopback-http, tei, openai)", process.env.MAILCRAWL_EMBEDDER_PROVIDER)
  .option("--model <model>", "native embedding model id")
  .option("--device <device>", "native device: auto, cpu, webgpu, metal")
  .option("--dtype <dtype>", "native quantization: q4f16, q8, fp16, fp32, ...")
  .option("--batch-size <n>", "texts per embedding batch")
  .option("--embed-url <url>")
  .option("--embed-model <model>")
  .option("--embed-dim <n>")
  .option("--query-prefix <prefix>")
  .option("--passage-prefix <prefix>")
  .option("--embed-timeout <ms>")
  .option("--embed-api-key-env <name>", "environment variable holding the API key (tei, openai)")
  .option("--embed-allow-remote", "allow a non-loopback https embedding endpoint (tei, openai)")
  .option("--embed-truncate", "ask the embed server to truncate over-context inputs instead of rejecting them (tei, openai)")
  .option("--json")
  .action(async (query: string, options: SearchOptions & { mode: string; ignoreCase?: boolean; literal?: boolean; context?: string }, command: Command) => {
    const archive = new Archive(join(command.parent!.opts().dataDir, "archive.sqlite"), embedderConfig(options));
    try {
      const filter = filters(options);
      const limit = Number(options.limit);
      const result = options.mode === "bm25" || options.mode === "fts" || options.mode === "keyword" ? await archive.searchBm25(query, filter, limit)
        : options.mode === "semantic" ? await archive.searchSemantic(query, filter, limit)
          : options.mode === "hybrid" ? await archive.searchHybrid(query, filter, limit)
            : options.mode === "grep" ? archive.grep(query, {
                literal: options.literal === true,
                ignoreCase: options.ignoreCase === true,
                context: options.context ? Number(options.context) : 0,
                limit,
                filters: filter,
              })
              : (() => { throw new Error(`unsupported search mode: ${options.mode}`); })();
      output(result, options.json);
    } finally { archive.close(); }
  });

program
  .command("grep")
  .description("Exact literal or regex match over parsed archived emails (no embeddings/FTS tokenization)")
  .argument("<pattern>")
  .option("-F, --literal", "treat pattern as a literal string instead of regex")
  .option("-i, --ignore-case", "case-insensitive match")
  .option("-C, --context <n>", "lines of context before and after each match", "0")
  .option("--max-per-message <n>", "maximum matches kept per email", "10")
  .option("--account <id>")
  .option("--mailbox <name>")
  .option("--from <address>")
  .option("--to <address>")
  .option("--thread <id>")
  .option("--after <date>")
  .option("--before <date>")
  .option("--limit <n>", "result limit", "50")
  .option("--json")
  .action(async (pattern: string, options: GrepCliOptions, command: Command) => {
    const archive = new Archive(join(command.parent!.opts().dataDir, "archive.sqlite"));
    try {
      const result = archive.grep(pattern, {
        literal: options.literal === true,
        ignoreCase: options.ignoreCase === true,
        context: Number(options.context),
        maxPerMessage: Number(options.maxPerMessage),
        limit: Number(options.limit),
        filters: filters(options),
      });
      output(result, options.json);
    } finally { archive.close(); }
  });

program
  .command("message")
  .command("get <messageId>")
  .option("--json")
  .action(async (messageId: string, options: JsonOptions, command: Command) => {
    const archive = new Archive(join(command.parent!.parent!.opts().dataDir, "archive.sqlite"));
    try { output(archive.getMessage(messageId) ?? null, options.json); } finally { archive.close(); }
  });

program
  .command("chunk-context")
  .argument("<chunkId>")
  .option("--json")
  .action(async (chunkId: string, options: JsonOptions, command: Command) => {
    const archive = new Archive(join(command.parent!.opts().dataDir, "archive.sqlite"));
    try { output(archive.getChunkContext(chunkId), options.json); } finally { archive.close(); }
  });

program
  .command("thread")
  .command("get <threadId>")
  .option("--from <address>")
  .option("--to <address>")
  .option("--after <date>")
  .option("--before <date>")
  .option("--json")
  .action(async (threadId: string, options: SearchOptions, command: Command) => {
    const archive = new Archive(join(command.parent!.parent!.opts().dataDir, "archive.sqlite"));
    try { output(archive.getThread(threadId, filters(options)), options.json); } finally { archive.close(); }
  });

program
  .command("thread-context")
  .argument("<threadId>")
  .option("--message <messageId>")
  .option("--json")
  .action(async (threadId: string, options: JsonOptions & { message?: string }, command: Command) => {
    const archive = new Archive(join(command.parent!.opts().dataDir, "archive.sqlite"));
    try { output(archive.getThreadContext(threadId, options.message), options.json); } finally { archive.close(); }
  });

program
  .command("doctor")
  .option("--json")
  .option("--fix")
  .action(async (options: JsonOptions & { fix?: boolean }, command: Command) => {
    const dataDir = command.parent!.opts().dataDir as string;
    const archive = new Archive(join(dataDir, "archive.sqlite"));
    try {
      if (options.fix) await resolveKiwiModelDir();
      let semantic: unknown = "missing";
      try { semantic = await archive.semanticSummary(); }
      catch (error) { semantic = redactDiagnostic({ status: "corrupt", error: error instanceof Error ? error.message : String(error) }); }
      const semanticCommitted = typeof semantic === "object" && semantic !== null && "status" in semantic && (semantic as { status: string }).status === "healthy";
      output({
        name: "mailcrawl",
        archive: join(dataDir, "archive.sqlite"),
        archivePresent: existsSync(join(dataDir, "archive.sqlite")),
        fts: archive.status().fts,
        semantic,
        korean: inspectKoreanAnalyzer(),
        recommendation: semanticCommitted ? "semantic index is committed" : "run sync, then index before semantic search",
      }, options.json);
    } finally { archive.close(); }
  });

program
  .command("status")
  .option("--json")
  .action(async (options: JsonOptions, command: Command) => {
    const dataDir = command.parent!.opts().dataDir as string;
    const archivePath = join(dataDir, "archive.sqlite");
    if (!existsSync(archivePath)) {
      output({ name: "mailcrawl", archive: archivePath, archivePresent: false, messageCount: 0, chunkCount: 0, embeddingBacklog: 0, fts: { status: "missing", rows: 0 }, semantic: { status: "missing" } }, options.json);
      return;
    }
    const archive = new Archive(archivePath);
    try {
      let semantic: unknown = "missing";
      try { semantic = await archive.semanticSummary(); }
      catch (error) { semantic = redactDiagnostic({ status: "corrupt", error: error instanceof Error ? error.message : String(error) }); }
      output({ name: "mailcrawl", archive: archivePath, archivePresent: true, ...archive.status(), semantic }, options.json);
    } finally { archive.close(); }
  });

program
  .command("repair")
  .option("--fts")
  .option("--semantic")
  .option("--all")
  .option("--provider <provider>", "embedding provider (inl, native, legacy-onnx, loopback-http, tei, openai)", process.env.MAILCRAWL_EMBEDDER_PROVIDER)
  .option("--model <model>", "native embedding model id")
  .option("--device <device>", "native device: auto, cpu, webgpu, metal")
  .option("--dtype <dtype>", "native quantization: q4f16, q8, fp16, fp32, ...")
  .option("--batch-size <n>", "texts per embedding batch")
  .option("--embed-url <url>")
  .option("--embed-model <model>")
  .option("--embed-dim <n>")
  .option("--query-prefix <prefix>")
  .option("--passage-prefix <prefix>")
  .option("--embed-timeout <ms>")
  .option("--embed-api-key-env <name>", "environment variable holding the API key (tei, openai)")
  .option("--embed-allow-remote", "allow a non-loopback https embedding endpoint (tei, openai)")
  .option("--json")
  .action(async (options: EmbedOptions & { fts?: boolean; semantic?: boolean; all?: boolean }, command: Command) => {
    const dataDir = command.parent!.opts().dataDir as string;
    const archive = new Archive(join(dataDir, "archive.sqlite"));
    try {
      if (!options.fts && !options.semantic && !options.all) throw new Error("pass --fts, --semantic, or --all");
      const result: Record<string, unknown> = {};
      if (options.semantic || options.all) {
        const config = embedderConfig(options);
        const semanticArchive = config ? new Archive(join(dataDir, "archive.sqlite"), config) : archive;
        try { result.semantic = await semanticArchive.indexSemantic({ rebuild: true }); }
        finally { if (semanticArchive !== archive) semanticArchive.close(); }
      }
      if (options.fts || options.all) result.fts = archive.repairFts();
      output(Object.keys(result).length === 1 ? Object.values(result)[0] : result, options.json);
    } finally { archive.close(); }
  });

const attachments = program.command("attachments");
attachments
  .command("list")
  .option("--message <messageId>")
  .option("--json")
  .action(async (options: JsonOptions & { message?: string }, command: Command) => {
    const archive = new Archive(join(command.parent!.parent!.opts().dataDir, "archive.sqlite"));
    try { output(archive.listAttachments(options.message), options.json); } finally { archive.close(); }
  });

program.parseAsync().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify(redactDiagnostic({ error: message })));
  process.exitCode = 1;
});

interface JsonOptions { json?: boolean }
interface EmbedOptions extends JsonOptions {
  provider: string;
  model?: string;
  device?: string;
  dtype?: string;
  batchSize?: string;
  embedUrl?: string;
  embedModel?: string;
  embedDim?: string;
  queryPrefix?: string;
  passagePrefix?: string;
  embedTimeout?: string;
  embedAllowRemote?: boolean;
  embedTruncate?: boolean;
  embedApiKeyEnv?: string;
}
interface SyncOptions extends JsonOptions { source: string; fixture?: string; path: string[]; account?: string; mailbox?: string; backend?: string; pageSize: string; concurrency?: string; readTimeout?: string; himalayaConfig?: string; includeCategory: string[]; excludeCategory: string[] }
interface FilterCliOptions extends JsonOptions { account?: string; mailbox?: string; from?: string; to?: string; thread?: string; after?: string; before?: string; limit: string }
interface SearchOptions extends EmbedOptions, FilterCliOptions {}
interface GrepCliOptions extends FilterCliOptions { literal?: boolean; ignoreCase?: boolean; context: string; maxPerMessage: string }
function filters(options: FilterCliOptions): SearchFilters {
  return { accountId: options.account, mailbox: options.mailbox, from: options.from, to: options.to, threadId: options.thread, after: options.after, before: options.before };
}
function embedderConfig(options: EmbedOptions): EmbedderConfig {
  if (process.env.MAILCRAWL_EMBEDDER === "mock") return { provider: "mock", batchSize: optionalCount(options.batchSize) };
  const provider = options.provider === "local" ? "native" : options.provider ?? "inl";
  if (provider === "loopback-http" || provider === "tei" || provider === "openai") {
    const url = options.embedUrl ?? process.env.MAILCRAWL_EMBED_URL;
    const model = options.embedModel ?? process.env.MAILCRAWL_EMBED_MODEL;
    const dimension = Number(options.embedDim ?? process.env.MAILCRAWL_EMBED_DIM);
    if (!url || !model || !Number.isInteger(dimension) || dimension <= 0) throw new Error(`--embed-url, --embed-model, and --embed-dim are required for ${provider}`);
    const timeout = options.embedTimeout ?? process.env.MAILCRAWL_EMBED_TIMEOUT;
    const common = {
      url, model, dimension,
      queryPrefix: options.queryPrefix ?? process.env.MAILCRAWL_QUERY_PREFIX,
      passagePrefix: options.passagePrefix ?? process.env.MAILCRAWL_PASSAGE_PREFIX,
      timeoutMs: timeout ? Number(timeout) : undefined,
      batchSize: optionalCount(options.batchSize) ?? envBatchSize(),
    };
    if (provider === "loopback-http") return { provider, ...common };
    return {
      provider, ...common,
      apiKeyEnv: options.embedApiKeyEnv ?? process.env.MAILCRAWL_EMBED_API_KEY_ENV,
      allowRemote: options.embedAllowRemote === true || ["1", "true"].includes(process.env.MAILCRAWL_EMBED_ALLOW_REMOTE ?? ""),
      truncate: options.embedTruncate === true || ["1", "true"].includes(process.env.MAILCRAWL_EMBED_TRUNCATE ?? ""),
    };
  }
  if (provider === "legacy-onnx") return { provider: "legacy-onnx", batchSize: optionalCount(options.batchSize) };
  const model = options.model ?? process.env.MAILCRAWL_NATIVE_MODEL ?? DEFAULT_NATIVE_MODEL;
  if (provider === "inl") {
    const timeout = options.embedTimeout ?? process.env.MAILCRAWL_EMBED_TIMEOUT;
    return {
      provider: "inl",
      model,
      batchSize: optionalCount(options.batchSize) ?? envBatchSize(),
      queryPrefix: options.queryPrefix ?? process.env.MAILCRAWL_QUERY_PREFIX,
      passagePrefix: options.passagePrefix ?? process.env.MAILCRAWL_PASSAGE_PREFIX,
      timeoutMs: timeout ? Number(timeout) : undefined,
    };
  }
  if (provider !== "native") throw new Error(`unsupported embedding provider: ${options.provider}`);
  const device = parseNativeDevice(options.device ?? process.env.MAILCRAWL_NATIVE_DEVICE ?? "auto");
  const dtype = parseNativeDtype(options.dtype ?? process.env.MAILCRAWL_NATIVE_DTYPE ?? "q4f16");
  return {
    provider: "native",
    model,
    dimension: nativeModelProfile(model).dimension,
    device,
    dtype,
    batchSize: optionalCount(options.batchSize) ?? envBatchSize() ?? DEFAULT_NATIVE_BATCH_SIZE,
    queryPrefix: options.queryPrefix,
    passagePrefix: options.passagePrefix,
  };
}

function optionalCount(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const size = Number(value);
  if (!Number.isInteger(size) || size <= 0) throw new Error(`batch size must be a positive integer: ${value}`);
  return size;
}

function envBatchSize(): number | undefined {
  return optionalCount(process.env.MAILCRAWL_EMBED_BATCH_SIZE);
}
function fixtureSource(options: SyncOptions): FixtureSource {
  if (!options.fixture) throw new Error("--fixture is required for selected source");
  return new FixtureSource(options.fixture);
}
function himalayaSource(options: SyncOptions): HimalayaSource {
  if (!options.account) throw new Error("--account is required for selected source");
  return new HimalayaSource(options.account, options.mailbox, options.backend, Number(options.pageSize), options.himalayaConfig, {
    concurrency: positiveIntegerOption(options.concurrency, "--concurrency"),
    readTimeoutMs: positiveIntegerOption(options.readTimeout, "--read-timeout"),
  });
}

function positiveIntegerOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer: ${value}`);
  return parsed;
}
function output(value: unknown, json?: boolean): void {
  if (json) console.log(JSON.stringify(value));
  else console.log(JSON.stringify(value, null, 2));
}
function collect(value: string, previous: string[]): string[] {
  return previous.concat(value.toLocaleLowerCase());
}

async function syncFilesStreamed(
  archive: Archive,
  source: FilesSource,
  excludedCategories: string[],
): Promise<Record<string, unknown>> {
  let added = 0;
  let updated = 0;
  let deleted = 0;
  let unchanged = 0;
  let excluded = 0;
  const excludedByReason: Record<string, number> = {};
  const touchedThreadIds = new Set<string>();
  const { failures, duplicates, snapshot, filesRead, messagesRead } = await source.collect({
    checkpointBatchSize: 200,
    checkpoint: async (batch) => {
      const partial = await archive.sync(batch.messages, {
        excludedCategories,
        touchedThreadIds,
        filesCheckpoint: {
          accountId: batch.accountId,
          rootKeys: batch.rootKeys,
          files: batch.files,
        },
      });
      added += partial.added;
      updated += partial.updated;
      deleted += partial.deleted;
      unchanged += partial.unchanged;
      excluded += partial.excluded;
      for (const [reason, count] of Object.entries(partial.excludedByReason)) {
        excludedByReason[reason] = (excludedByReason[reason] ?? 0) + count;
      }
    },
  });
  if (messagesRead === 0 && failures.length > 0 && filesRead === snapshot.files.length) {
    throw new Error(`source read failed for all ${failures.length} message(s); no messages could be read: ${failures.slice(0, 3).map((failure) => failure.providerKey).join(", ")}`);
  }
  const final = await archive.sync([], { excludedCategories, touchedThreadIds, files: snapshot });
  deleted += final.deleted;
  return {
    ...final,
    added,
    updated,
    deleted,
    unchanged,
    excluded,
    excludedByReason,
    account: source.account,
    files: snapshot.files.length,
    filesRead,
    duplicates,
    failures,
  };
}

async function syncSingleLocalClient(
  archive: Archive,
  clientId: LocalMailClientId,
  paths: readonly string[],
  options: SyncOptions,
  excludedCategories: string[],
): Promise<Record<string, unknown>> {
  const account = options.account ?? clientId;
  if (clientId === "mailspring") {
    const dbPath = paths[0];
    if (!dbPath) throw new Error("Mailspring database (edgehill.db) was not found");
    const source = new MailspringSource({ dbPath, account, mailbox: options.mailbox });
    const { messages, failures } = await source.collect();
    if (messages.length === 0 && failures.length > 0) {
      throw new Error(`source read failed for all ${failures.length} message(s); no messages could be read`);
    }
    const report = await archive.sync(messages, { excludedCategories });
    return { ...report, account: source.account, client: clientId, failures };
  }
  if (clientId === "em-client") {
    const dbPath = paths[0];
    if (!dbPath) throw new Error("eM Client database directory was not found");
    const source = new EmClientSource({ dbPath, account, mailbox: options.mailbox });
    const { messages, failures } = await source.collect();
    if (messages.length === 0 && failures.length > 0) {
      throw new Error(`source read failed for all ${failures.length} message(s); no messages could be read`);
    }
    const report = await archive.sync(messages, { excludedCategories });
    return { ...report, account: source.account, client: clientId, failures };
  }
  if (clientId === "spark") {
    if (paths.length === 0) throw new Error("Spark database (messages.sqlite) was not found");
    const allMessages: MailMessage[] = [];
    const allFailures: Array<{ providerKey: string; attempts: number; error: string }> = [];
    const seenKeys = new Set<string>();
    for (const dbPath of paths) {
      const source = new SparkSource({ dbPath, account, mailbox: options.mailbox });
      const { messages, failures } = await source.collect();
      allFailures.push(...failures);
      for (const message of messages) {
        const key = `${message.mailbox}\0${message.providerKey}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        allMessages.push(message);
      }
    }
    if (allMessages.length === 0 && allFailures.length > 0) {
      throw new Error(`source read failed for all ${allFailures.length} message(s); no messages could be read`);
    }
    const report = await archive.sync(allMessages, { excludedCategories });
    return { ...report, account, client: clientId, failures: allFailures };
  }
  const source = new FilesSource({
    paths: [...paths],
    account,
    mailbox: options.mailbox,
    includeExtensionlessMbox: clientId === "thunderbird",
    previous: (rootKey) => archive.sourceFileStates(rootKey, excludedCategories),
  });
  const report = await syncFilesStreamed(archive, source, excludedCategories);
  return { ...report, client: clientId };
}

async function syncLocalClient(
  archive: Archive,
  options: SyncOptions,
  excludedCategories: string[],
): Promise<Record<string, unknown>> {
  const detected = await detectLocalMailClients();
  if (options.source === "auto") {
    const readableClients = detected.clients.filter((client) => client.detected && client.readable && client.paths.length > 0);
    if (readableClients.length === 0) {
      const blocked = detected.clients.find((client) => client.permissionRequired === "full-disk-access");
      if (blocked) throw new Error(`${blocked.name} requires macOS Full Disk Access to read ${blocked.paths[0]}`);
      throw new Error("no readable local email client was detected");
    }
    let added = 0;
    let updated = 0;
    let deleted = 0;
    let unchanged = 0;
    let excluded = 0;
    const syncedClients: string[] = [];
    for (const client of readableClients) {
      const partial = await syncSingleLocalClient(archive, client.id, client.paths, { ...options, account: client.id }, excludedCategories);
      added += Number(partial.added ?? 0);
      updated += Number(partial.updated ?? 0);
      deleted += Number(partial.deleted ?? 0);
      unchanged += Number(partial.unchanged ?? 0);
      excluded += Number(partial.excluded ?? 0);
      syncedClients.push(client.id);
    }
    return { added, updated, deleted, unchanged, excluded, clients: syncedClients };
  }
  const clientId = options.source as LocalMailClientId;
  const info = detected.clients.find((client) => client.id === clientId);
  const paths = options.path.length > 0 ? options.path : [...(info?.paths ?? [])];
  if (paths.length === 0) {
    if (info?.permissionRequired === "full-disk-access") {
      throw new Error(`${info.name} requires macOS Full Disk Access`);
    }
    throw new Error(`${clientId} mail store was not found`);
  }
  if (options.path.length === 0 && info?.permissionRequired === "full-disk-access") {
    throw new Error(`${info.name} requires macOS Full Disk Access to read ${paths[0]}`);
  }
  return syncSingleLocalClient(archive, clientId, paths, options, excludedCategories);
}
