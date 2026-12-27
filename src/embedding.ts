import { readdirSync, readFileSync, type Dirent } from "node:fs";
import { homedir, totalmem } from "node:os";
import { join } from "node:path";
import type { FeatureExtractionPipeline } from "@huggingface/transformers";
import type { EmbedderConfig, EmbedderIdentity, InlEmbedderConfig, LegacyOnnxConfig, LoopbackHttpConfig, NativeDtype, NativeEmbedderConfig, ServerEmbedderConfig } from "./types.js";

const GIB = 1024 ** 3;
export const MIN_NATIVE_ONNX_RAM_BYTES = 12 * GIB;
export const MIN_LEGACY_ONNX_RAM_BYTES = 10 * GIB;

export interface StandaloneOnnxMemoryCheck {
  totalMemBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export function standaloneOnnxMinMemoryBytes(provider: "native" | "legacy-onnx"): number {
  return provider === "native" ? MIN_NATIVE_ONNX_RAM_BYTES : MIN_LEGACY_ONNX_RAM_BYTES;
}

export function assertStandaloneOnnxMemory(
  provider: "native" | "legacy-onnx",
  options: StandaloneOnnxMemoryCheck = {},
): void {
  const env = options.env ?? process.env;
  const override = (env.MAILCRAWL_ALLOW_LOW_MEM_ONNX ?? "").toLowerCase();
  if (override === "1" || override === "true") return;
  const totalBytes = options.totalMemBytes ?? totalmem();
  const requiredBytes = standaloneOnnxMinMemoryBytes(provider);
  if (totalBytes < requiredBytes) {
    const detectedGiB = (totalBytes / GIB).toFixed(1);
    const requiredGiB = (requiredBytes / GIB).toFixed(0);
    throw new Error(
      `standalone ${provider} ONNX embedder requires at least ${requiredGiB} GiB RAM (detected ${detectedGiB} GiB) to prevent OOM; use --provider inl (inl serve), --mode bm25/grep, or set MAILCRAWL_ALLOW_LOW_MEM_ONNX=1 to override`,
    );
  }
}

export interface Embedder {
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(query: string): Promise<number[]>;
}

export class EmbedderRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "EmbedderRequestError";
  }
}

interface NativeModelProfile {
  repo: string;
  dimension: number;
  pooling: "mean" | "last_token";
}

const NATIVE_MODELS: Record<string, NativeModelProfile> = {
  "Qwen/Qwen3-Embedding-0.6B": {
    repo: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
    dimension: 1024,
    pooling: "last_token",
  },
};

export const DEFAULT_NATIVE_MODEL = "Qwen/Qwen3-Embedding-0.6B";
export const DEFAULT_NATIVE_BATCH_SIZE = 4;
export const RUNTIME_BUILD_NATIVE = "mailcrawl-native";
export const RUNTIME_BUILD_INL = "mailcrawl-inl-daemon";
export const RUNTIME_BUILD_LEGACY = "mailcrawl-legacy-onnx";
export const RUNTIME_BUILD_LOOPBACK = "mailcrawl-loopback-http";
export const RUNTIME_BUILD_TEI = "mailcrawl-tei";
export const RUNTIME_BUILD_OPENAI = "mailcrawl-openai";
export const RUNTIME_BUILD_MOCK = "mailcrawl-mock";

const LEGACY_MODEL = "onnx-community/embeddinggemma-300m-ONNX";
export const LEGACY_EMBEDDING_MODEL = LEGACY_MODEL;
const LEGACY_QUERY_PREFIX = "task: search result | query: ";
const LEGACY_DOCUMENT_PREFIX = "title: none | text: ";
const LEGACY_DIMENSION = 768;
const DEFAULT_BATCH_SIZE = 32;

export function nativeModelProfile(model: string): NativeModelProfile {
  const id = model.startsWith("native:") ? model.slice("native:".length) : model;
  const profile = NATIVE_MODELS[id];
  if (!profile) {
    throw new Error(`unknown native embedding model: ${model} (supported: ${Object.keys(NATIVE_MODELS).map((name) => `native:${name}`).join(", ")})`);
  }
  return profile;
}

export function defaultNativeConfig(overrides: Partial<Omit<NativeEmbedderConfig, "provider" | "dimension">> = {}): NativeEmbedderConfig {
  const model = overrides.model ?? DEFAULT_NATIVE_MODEL;
  return {
    provider: "native",
    model,
    dimension: nativeModelProfile(model).dimension,
    device: overrides.device ?? "auto",
    dtype: overrides.dtype ?? "q4f16",
    batchSize: overrides.batchSize ?? DEFAULT_NATIVE_BATCH_SIZE,
    queryPrefix: overrides.queryPrefix,
    passagePrefix: overrides.passagePrefix,
  };
}

export function defaultInlConfig(overrides: Partial<Omit<InlEmbedderConfig, "provider">> = {}): InlEmbedderConfig {
  return { provider: "inl", model: overrides.model ?? DEFAULT_NATIVE_MODEL, ...overrides };
}

export interface InlDaemon {
  host: string;
  port: number;
  url: string;
  modelId: string;
  dimension: number;
}

export const INL_HEALTH_TIMEOUT_MS = 2000;

export function inlCacheRoot(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) return join(localAppData, "im-not-llm");
  }
  return join(homedir(), ".cache", "im-not-llm");
}

function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return bare === "127.0.0.1" || bare === "::1" || bare === "localhost";
}

function formatHost(host: string): string {
  const bare = host.replace(/^\[|\]$/g, "");
  return bare.includes(":") ? `[${bare}]` : bare;
}

interface InlHealth {
  status?: unknown;
  kind?: unknown;
  model_id?: unknown;
  dimension?: unknown;
}

function readTextFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

async function fetchHealth(host: string, port: number, timeoutMs: number): Promise<InlHealth | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://${formatHost(host)}:${port}/health`, { signal: controller.signal });
    if (!response.ok) return undefined;
    return await response.json() as InlHealth;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverInlDaemon(options: { model?: string; kind?: string; serveRoot?: string; timeoutMs?: number } = {}): Promise<InlDaemon | undefined> {
  const serveRoot = options.serveRoot ?? join(inlCacheRoot(), "serve");
  const wantedModel = (options.model ?? DEFAULT_NATIVE_MODEL).toLowerCase();
  const wantedKind = options.kind ?? "dense";
  const timeoutMs = options.timeoutMs ?? INL_HEALTH_TIMEOUT_MS;
  let entries: Dirent[];
  try {
    entries = readdirSync(serveRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(serveRoot, entry.name);
    const host = readTextFile(join(dir, "host")) ?? "127.0.0.1";
    const port = Number(readTextFile(join(dir, "port")));
    if (!Number.isInteger(port) || port <= 0) continue;
    if (!isLoopbackHost(host)) continue;
    const health = await fetchHealth(host, port, timeoutMs);
    if (!health || health.status !== "ok") continue;
    const kind = typeof health.kind === "string" ? health.kind : "dense";
    if (kind !== wantedKind) continue;
    if (typeof health.model_id !== "string" || health.model_id.toLowerCase() !== wantedModel) continue;
    const dimension = Number(health.dimension);
    if (!Number.isInteger(dimension) || dimension <= 0) continue;
    return { host, port, url: `http://${formatHost(host)}:${port}`, modelId: health.model_id, dimension };
  }
  return undefined;
}

class NativeEmbedder implements Embedder {
  private model?: FeatureExtractionPipeline;
  private modelDevice?: "webgpu" | "cpu";

  private constructor(private readonly config: NativeEmbedderConfig, private readonly profile: NativeModelProfile) {}

  static async create(config: NativeEmbedderConfig): Promise<NativeEmbedder> {
    if (!Number.isInteger(config.batchSize) || config.batchSize <= 0) throw new Error("native embedder batch_size must be a positive integer");
    assertStandaloneOnnxMemory("native");
    return new NativeEmbedder(config, nativeModelProfile(config.model));
  }

  get resolvedDevice(): "webgpu" | "cpu" | undefined {
    return this.modelDevice;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const model = await this.load();
    const prefix = this.config.passagePrefix ?? "";
    const effectiveBatchSize = this.modelDevice === "cpu" && totalmem() <= 16 * GIB
      ? Math.min(this.config.batchSize, 2)
      : this.config.batchSize;
    const vectors: number[][] = [];
    for (let offset = 0; offset < texts.length; offset += effectiveBatchSize) {
      const batch = texts.slice(offset, offset + effectiveBatchSize).map((text) => prefix + text);
      const output = await model(batch, { pooling: this.profile.pooling, normalize: true });
      const batchVectors = output.tolist() as number[][];
      if (batchVectors.length !== batch.length) throw new Error("native embedder returned an unexpected embedding count");
      for (const vector of batchVectors) this.validateDimension(vector);
      vectors.push(...batchVectors);
    }
    return vectors;
  }

  async embedQuery(query: string): Promise<number[]> {
    const model = await this.load();
    const text = (this.config.queryPrefix ?? "") + query.trim();
    const output = await model([text], { pooling: this.profile.pooling, normalize: true });
    const vector = (output.tolist() as number[][])[0];
    this.validateDimension(vector);
    return vector;
  }

  private async load(): Promise<FeatureExtractionPipeline> {
    if (this.model) return this.model;
    const wanted = this.config.device === "auto" ? "webgpu" : this.config.device;
    try {
      this.model = await this.buildSession(wanted);
      this.modelDevice = wanted;
    } catch (error) {
      if (this.config.device !== "auto") throw error;
      this.model = await this.buildSession("cpu");
      this.modelDevice = "cpu";
    }
    return this.model;
  }

  private async buildSession(device: "webgpu" | "cpu"): Promise<FeatureExtractionPipeline> {
    const dtype = this.config.dtype ?? (device === "webgpu" ? "q4f16" : "q8");
    const { pipeline } = await import("@huggingface/transformers");
    return pipeline("feature-extraction", this.profile.repo, { device, dtype });
  }

  private validateDimension(vector: number[]): void {
    if (vector.length !== this.profile.dimension) {
      throw new Error(`native embedder returned dimension ${vector.length}, expected ${this.profile.dimension}`);
    }
    if (vector.some((value) => !Number.isFinite(value))) {
      throw new Error("native embedder returned non-finite values; try --device cpu or a different --dtype");
    }
  }
}

class EmbeddingGemma implements Embedder {
  private constructor(private readonly model: FeatureExtractionPipeline) {}

  static async create(): Promise<EmbeddingGemma> {
    assertStandaloneOnnxMemory("legacy-onnx");
    const { pipeline } = await import("@huggingface/transformers");
    const model = await pipeline("feature-extraction", LEGACY_MODEL, {
      dtype: "q8",
      device: "cpu",
    });
    return new EmbeddingGemma(model);
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    return this.embed(texts.map((text) => LEGACY_DOCUMENT_PREFIX + text));
  }

  async embedQuery(query: string): Promise<number[]> {
    return (await this.embed([LEGACY_QUERY_PREFIX + query.trim()]))[0];
  }

  private async embed(texts: string[]): Promise<number[][]> {
    const output = await this.model(texts, { pooling: "mean", normalize: true });
    return output.tolist() as number[][];
  }
}

class TestEmbedder implements Embedder {
  async embedDocuments(texts: string[]): Promise<number[][]> {
    return texts.map(hashVector);
  }
  async embedQuery(query: string): Promise<number[]> {
    return hashVector(query);
  }
}

class LoopbackHttpEmbedder implements Embedder {
  constructor(private readonly config: LoopbackHttpConfig) {
    validateEmbeddingUrl(config.url, false);
    if (!Number.isInteger(config.dimension) || config.dimension <= 0) throw new Error("embedding dimension must be positive");
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    return this.request(texts.map((text) => (this.config.passagePrefix ?? "") + text));
  }

  async embedQuery(query: string): Promise<number[]> {
    return (await this.request([(this.config.queryPrefix ?? "") + query.trim()]))[0];
  }

  private async request(texts: string[]): Promise<number[][]> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 30_000);
    try {
      const response = await fetch(this.config.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.config.model, texts }),
        signal: controller.signal,
      });
      if (!response.ok) throw new EmbedderRequestError(response.status, `embedding provider returned HTTP ${response.status}`);
      const payload = await response.json() as { embeddings?: unknown };
      if (!Array.isArray(payload.embeddings) || payload.embeddings.length !== texts.length) throw new Error("embedding provider returned invalid embeddings");
      const vectors = payload.embeddings as number[][];
      if (vectors.some((vector) => !Array.isArray(vector) || vector.length !== this.config.dimension || vector.some((value) => typeof value !== "number"))) {
        throw new Error("embedding provider returned invalid vector dimensions");
      }
      return vectors;
    } finally {
      clearTimeout(timeout);
    }
  }
}

function validateEmbeddingUrl(rawUrl: string, allowRemote: boolean): URL {
  const url = new URL(rawUrl);
  const hostname = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (url.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(hostname)) return url;
  if (!allowRemote) throw new Error("loopback HTTP embedding URL is required (non-loopback endpoints need --embed-allow-remote and https)");
  if (url.protocol !== "https:") throw new Error("remote embedding endpoints must use https");
  return url;
}

const SERVER_REQUEST_CAP = 32;

class ServerEmbedder implements Embedder {
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly cap: number;

  constructor(private readonly config: ServerEmbedderConfig) {
    const base = validateEmbeddingUrl(config.url, config.allowRemote === true).toString().replace(/\/+$/, "");
    if (config.provider === "tei") this.endpoint = `${base}/embed`;
    else this.endpoint = base.endsWith("/v1") ? `${base}/embeddings` : `${base}/v1/embeddings`;
    if (!Number.isInteger(config.dimension) || config.dimension <= 0) throw new Error("embedding dimension must be positive");
    this.cap = config.batchSize ?? SERVER_REQUEST_CAP;
    if (!Number.isInteger(this.cap) || this.cap <= 0) throw new Error("embedding batch size must be a positive integer");
    if (config.apiKeyEnv) {
      this.apiKey = process.env[config.apiKeyEnv];
      if (!this.apiKey) throw new Error(`embedding API key environment variable ${config.apiKeyEnv} is not set`);
    }
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const prefixed = texts.map((text) => (this.config.passagePrefix ?? "") + text);
    const vectors: number[][] = [];
    for (let start = 0; start < prefixed.length; start += this.cap) {
      vectors.push(...await this.requestFitting(prefixed.slice(start, start + this.cap)));
    }
    return vectors;
  }

  private async requestFitting(texts: string[]): Promise<number[][]> {
    try {
      return await this.request(texts);
    } catch (error) {
      if (!(error instanceof EmbedderRequestError) || error.status !== 413) throw error;
      if (texts.length > 1) {
        const middle = Math.ceil(texts.length / 2);
        return [...await this.requestFitting(texts.slice(0, middle)), ...await this.requestFitting(texts.slice(middle))];
      }
      const text = texts[0] ?? "";
      if (text.length < 2) throw error;
      const cut = splitAtWhitespace(text);
      const first = await this.requestFitting([text.slice(0, cut)]);
      const second = await this.requestFitting([text.slice(cut)]);
      return [meanUnitVector(first[0]!, cut, second[0]!, text.length - cut)];
    }
  }

  async embedQuery(query: string): Promise<number[]> {
    return (await this.request([(this.config.queryPrefix ?? "") + query.trim()]))[0];
  }

  private async request(texts: string[]): Promise<number[][]> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 30_000);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
      const truncate = this.config.truncate ? { truncate: true } : {};
      const body = this.config.provider === "tei" ? { inputs: texts, ...truncate } : { model: this.config.model, input: texts, ...truncate };
      const response = await fetch(this.endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
      if (!response.ok) throw new EmbedderRequestError(response.status, `embedding provider returned HTTP ${response.status}`);
      const payload: unknown = await response.json();
      return this.config.provider === "tei"
        ? teiVectors(payload, texts.length, this.config.dimension)
        : openaiVectors(payload, texts.length, this.config.dimension);
    } finally {
      clearTimeout(timeout);
    }
  }
}

function splitAtWhitespace(text: string): number {
  const middle = Math.floor(text.length / 2);
  const after = text.indexOf(" ", middle);
  const before = text.lastIndexOf(" ", middle);
  const candidates = [after, before].filter((index) => index > 0 && index < text.length - 1);
  if (!candidates.length) return middle;
  const nearest = candidates.reduce((best, index) => (Math.abs(index - middle) < Math.abs(best - middle) ? index : best));
  return nearest + 1;
}

function meanUnitVector(first: number[], firstLength: number, second: number[], secondLength: number): number[] {
  const mixed = first.map((value, index) => value * firstLength + second[index]! * secondLength);
  const norm = Math.hypot(...mixed) || 1;
  return mixed.map((value) => value / norm);
}

function isVector(value: unknown, dimension: number): value is number[] {
  return Array.isArray(value) && value.length === dimension && value.every((entry) => typeof entry === "number");
}

function teiVectors(payload: unknown, count: number, dimension: number): number[][] {
  if (!Array.isArray(payload) || payload.length !== count) throw new Error("embedding provider returned invalid embeddings");
  const items: unknown[] = payload;
  const vectors: number[][] = [];
  for (const item of items) {
    if (!isVector(item, dimension)) throw new Error("embedding provider returned invalid vector dimensions");
    vectors.push(item);
  }
  return vectors;
}

function openaiVectors(payload: unknown, count: number, dimension: number): number[][] {
  const data = typeof payload === "object" && payload !== null && "data" in payload ? payload.data : undefined;
  if (!Array.isArray(data) || data.length !== count) throw new Error("embedding provider returned invalid embeddings");
  const items: unknown[] = data;
  const ordered: number[][] = new Array(count);
  for (const item of items) {
    if (typeof item !== "object" || item === null || !("index" in item) || !("embedding" in item)) {
      throw new Error("embedding provider returned invalid embeddings");
    }
    const { index, embedding } = item;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count || ordered[index] !== undefined) {
      throw new Error("embedding provider returned an invalid or duplicate index");
    }
    if (!isVector(embedding, dimension)) throw new Error("embedding provider returned invalid vector dimensions");
    ordered[index] = embedding;
  }
  return ordered;
}

const INL_DAEMON_HINT = "start one with `inl serve` (dense Qwen/Qwen3-Embedding-0.6B; weights under ~/.cache/im-not-llm/models)";

function inlServerConfig(source: InlEmbedderConfig, daemon: InlDaemon): ServerEmbedderConfig {
  return {
    provider: "openai",
    url: daemon.url,
    model: source.model,
    dimension: daemon.dimension,
    queryPrefix: source.queryPrefix,
    passagePrefix: source.passagePrefix,
    timeoutMs: source.timeoutMs,
    batchSize: source.batchSize,
  };
}

async function createInlEmbedder(config: InlEmbedderConfig): Promise<Embedder> {
  const daemon = await discoverInlDaemon({ model: config.model });
  if (!daemon) throw new Error(`no running im-not-llm daemon serves model ${config.model}; ${INL_DAEMON_HINT}`);
  return new ServerEmbedder(inlServerConfig(config, daemon));
}

export async function createEmbedder(config?: EmbedderConfig): Promise<Embedder> {
  if (config?.provider === "loopback-http") return new LoopbackHttpEmbedder(config);
  if (config?.provider === "tei" || config?.provider === "openai") return new ServerEmbedder(config);
  if (config?.provider === "legacy-onnx") return EmbeddingGemma.create();
  if (config?.provider === "native") return NativeEmbedder.create(config);
  if (config?.provider === "inl") return createInlEmbedder(config);
  if (config?.provider === "mock") return new TestEmbedder();
  if (process.env.MAILCRAWL_EMBEDDER === "mock" || process.env.NODE_ENV === "test") return new TestEmbedder();
  return createInlEmbedder(defaultInlConfig());
}

function reachesInlSpace(config: EmbedderConfig | undefined): boolean {
  if (config?.provider === "inl") return true;
  if (config?.provider !== "openai" || config.model.toLowerCase() !== DEFAULT_NATIVE_MODEL.toLowerCase()) return false;
  try {
    const url = new URL(config.url);
    const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(host);
  } catch {
    return false;
  }
}

export function embedderIdentity(config?: EmbedderConfig): EmbedderIdentity {
  if (config === undefined && process.env.MAILCRAWL_EMBEDDER !== "mock" && process.env.NODE_ENV !== "test") return inlIdentity(DEFAULT_NATIVE_MODEL, undefined);
  if (!reachesInlSpace(config)) return embedderIdentityOf(config);
  const model = config && "model" in config ? config.model : DEFAULT_NATIVE_MODEL;
  return inlIdentity(model, config && "passagePrefix" in config ? config.passagePrefix : undefined);
}

function inlIdentity(model: string, passagePrefix: string | undefined): EmbedderIdentity {
  const bare = model.replace(/^native:/, "");
  return { provider: "inl", model: bare, dimension: nativeModelProfile(bare).dimension, passagePrefix, runtimeBuild: RUNTIME_BUILD_INL };
}

function embedderIdentityOf(config?: EmbedderConfig): EmbedderIdentity {
  switch (config?.provider) {
    case "loopback-http":
      return {
        provider: "loopback-http",
        model: config.model,
        dimension: config.dimension,
        queryPrefix: config.queryPrefix,
        passagePrefix: config.passagePrefix,
        runtimeBuild: RUNTIME_BUILD_LOOPBACK,
      };
    case "tei":
    case "openai":
      return {
        provider: config.provider,
        model: config.model,
        dimension: config.dimension,
        queryPrefix: config.queryPrefix,
        passagePrefix: config.passagePrefix,
        runtimeBuild: config.provider === "tei" ? RUNTIME_BUILD_TEI : RUNTIME_BUILD_OPENAI,
      };
    case "legacy-onnx":
      return {
        provider: "legacy-onnx",
        model: LEGACY_MODEL,
        dimension: LEGACY_DIMENSION,
        queryPrefix: LEGACY_QUERY_PREFIX,
        passagePrefix: LEGACY_DOCUMENT_PREFIX,
        runtimeBuild: RUNTIME_BUILD_LEGACY,
      };
    case "native": {
      const profile = nativeModelProfile(config.model);
      return {
        provider: "native",
        model: config.model.startsWith("native:") ? config.model : `native:${config.model}`,
        dimension: profile.dimension,
        queryPrefix: config.queryPrefix,
        passagePrefix: config.passagePrefix,
        runtimeBuild: RUNTIME_BUILD_NATIVE,
      };
    }
    case "mock":
      return { provider: "mock", model: "hash-128", dimension: 128, runtimeBuild: RUNTIME_BUILD_MOCK };
    default:
      if (process.env.MAILCRAWL_EMBEDDER === "mock" || process.env.NODE_ENV === "test") {
        return { provider: "mock", model: "hash-128", dimension: 128, runtimeBuild: RUNTIME_BUILD_MOCK };
      }
      return inlIdentity(DEFAULT_NATIVE_MODEL, undefined);
  }
}

export function embeddingModelName(config?: EmbedderConfig): string {
  if (config?.provider === "loopback-http") {
    return `loopback-http:${config.model}:${config.dimension}:${config.url}:${config.queryPrefix ?? ""}:${config.passagePrefix ?? ""}:${config.timeoutMs ?? 30_000}`;
  }
  return embedderIdentityLabel(embedderIdentity(config));
}

export function embedderIdentityLabel(identity: EmbedderIdentity): string {
  const model = identity.model.startsWith("native:") ? identity.model.slice("native:".length) : identity.model;
  return `${identity.provider}:${model}:${identity.dimension}`;
}

export function embeddingBatchSize(config?: EmbedderConfig): number {
  if (config?.provider === "native") return config.batchSize ?? DEFAULT_NATIVE_BATCH_SIZE;
  return config?.batchSize ?? DEFAULT_BATCH_SIZE;
}

export function embedderConfigFromEnvironment(): EmbedderConfig | undefined {
  if (process.env.MAILCRAWL_EMBEDDER === "mock") return { provider: "mock" };
  const provider = process.env.MAILCRAWL_EMBEDDER_PROVIDER;
  if (provider === "loopback-http") {
    const url = process.env.MAILCRAWL_EMBED_URL;
    const model = process.env.MAILCRAWL_EMBED_MODEL;
    const dimension = Number(process.env.MAILCRAWL_EMBED_DIM);
    if (!url || !model || !Number.isInteger(dimension)) throw new Error("MAILCRAWL_EMBED_URL, MAILCRAWL_EMBED_MODEL, and MAILCRAWL_EMBED_DIM are required");
    return {
      provider: "loopback-http", url, model, dimension,
      queryPrefix: process.env.MAILCRAWL_QUERY_PREFIX,
      passagePrefix: process.env.MAILCRAWL_PASSAGE_PREFIX,
      timeoutMs: process.env.MAILCRAWL_EMBED_TIMEOUT ? Number(process.env.MAILCRAWL_EMBED_TIMEOUT) : undefined,
    };
  }
  if (provider === "legacy-onnx") {
    return { provider: "legacy-onnx", batchSize: batchFromEnvironment() };
  }
  if (provider === "tei" || provider === "openai") {
    const url = process.env.MAILCRAWL_EMBED_URL;
    const model = process.env.MAILCRAWL_EMBED_MODEL;
    const dimension = Number(process.env.MAILCRAWL_EMBED_DIM);
    if (!url || !model || !Number.isInteger(dimension) || dimension <= 0) throw new Error(`MAILCRAWL_EMBED_URL, MAILCRAWL_EMBED_MODEL, and MAILCRAWL_EMBED_DIM are required for ${provider}`);
    return {
      provider, url, model, dimension,
      queryPrefix: process.env.MAILCRAWL_QUERY_PREFIX,
      passagePrefix: process.env.MAILCRAWL_PASSAGE_PREFIX,
      timeoutMs: process.env.MAILCRAWL_EMBED_TIMEOUT ? Number(process.env.MAILCRAWL_EMBED_TIMEOUT) : undefined,
      batchSize: batchFromEnvironment(),
      apiKeyEnv: process.env.MAILCRAWL_EMBED_API_KEY_ENV,
      allowRemote: ["1", "true"].includes(process.env.MAILCRAWL_EMBED_ALLOW_REMOTE ?? ""),
    };
  }
  if (provider !== undefined && provider !== "native" && provider !== "inl") throw new Error(`unsupported MAILCRAWL_EMBEDDER_PROVIDER: ${provider}`);
  const model = process.env.MAILCRAWL_NATIVE_MODEL ?? DEFAULT_NATIVE_MODEL;
  if (provider === "inl") {
    return {
      provider: "inl",
      model,
      batchSize: batchFromEnvironment(),
      queryPrefix: process.env.MAILCRAWL_QUERY_PREFIX,
      passagePrefix: process.env.MAILCRAWL_PASSAGE_PREFIX,
      timeoutMs: process.env.MAILCRAWL_EMBED_TIMEOUT ? Number(process.env.MAILCRAWL_EMBED_TIMEOUT) : undefined,
    };
  }
  if (provider === undefined) {
    return {
      provider: "inl",
      model,
      batchSize: batchFromEnvironment(),
      queryPrefix: process.env.MAILCRAWL_QUERY_PREFIX,
      passagePrefix: process.env.MAILCRAWL_PASSAGE_PREFIX,
      timeoutMs: process.env.MAILCRAWL_EMBED_TIMEOUT ? Number(process.env.MAILCRAWL_EMBED_TIMEOUT) : undefined,
    };
  }
  return {
    provider: "native",
    model,
    dimension: nativeModelProfile(model).dimension,
    device: parseNativeDevice(process.env.MAILCRAWL_NATIVE_DEVICE ?? "auto"),
    dtype: parseNativeDtype(process.env.MAILCRAWL_NATIVE_DTYPE ?? "q4f16"),
    batchSize: batchFromEnvironment() ?? DEFAULT_NATIVE_BATCH_SIZE,
    queryPrefix: process.env.MAILCRAWL_QUERY_PREFIX,
    passagePrefix: process.env.MAILCRAWL_PASSAGE_PREFIX,
  };
}

function batchFromEnvironment(): number | undefined {
  const value = process.env.MAILCRAWL_EMBED_BATCH_SIZE;
  if (value === undefined || value === "") return undefined;
  const size = Number(value);
  if (!Number.isInteger(size) || size <= 0) throw new Error("MAILCRAWL_EMBED_BATCH_SIZE must be a positive integer");
  return size;
}

export function parseNativeDevice(value: string): NativeEmbedderConfig["device"] {
  if (value === "metal") return "webgpu";
  if (value === "auto" || value === "cpu" || value === "webgpu") return value;
  throw new Error(`invalid native device '${value}': expected auto, cpu, webgpu, or metal`);
}

export function parseNativeDtype(value: string): NativeDtype {
  const allowed: NativeDtype[] = ["fp32", "fp16", "q8", "int8", "q4", "q4f16", "uint8"];
  if ((allowed as string[]).includes(value)) return value as NativeDtype;
  throw new Error(`invalid native dtype '${value}': expected ${allowed.join(", ")}`);
}

export function legacyEmbedderConfig(): LegacyOnnxConfig {
  return { provider: "legacy-onnx" };
}

export function legacyEmbedderIdentity(model: string, dimension: number): EmbedderIdentity | undefined {
  if (model !== LEGACY_MODEL) return undefined;
  return {
    provider: "legacy-onnx",
    model: LEGACY_MODEL,
    dimension,
    queryPrefix: LEGACY_QUERY_PREFIX,
    passagePrefix: LEGACY_DOCUMENT_PREFIX,
    runtimeBuild: RUNTIME_BUILD_LEGACY,
  };
}

function hashVector(text: string): number[] {
  const vector = new Array<number>(128).fill(0);
  for (const [index, term] of text.normalize("NFKC").toLocaleLowerCase().split(/\s+/u).entries()) {
    let hash = 2166136261;
    for (const char of term) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
    vector[Math.abs(hash + index) % vector.length] += 1;
  }
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map((value) => value / magnitude);
}
