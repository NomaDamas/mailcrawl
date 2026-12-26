export type SearchMode = "keyword" | "bm25" | "semantic" | "hybrid" | "grep";

export type EmbedderProvider = "native" | "inl" | "legacy-onnx" | "loopback-http" | "tei" | "openai" | "mock";

export type NativeDtype = "fp32" | "fp16" | "q8" | "int8" | "q4" | "q4f16" | "uint8";

export interface NativeEmbedderConfig {
  provider: "native";
  model: string;
  dimension: number;
  device: "auto" | "cpu" | "webgpu";
  dtype: NativeDtype;
  batchSize: number;
  queryPrefix?: string;
  passagePrefix?: string;
}

export interface InlEmbedderConfig {
  provider: "inl";
  model: string;
  batchSize?: number;
  timeoutMs?: number;
  queryPrefix?: string;
  passagePrefix?: string;
}

export interface LegacyOnnxConfig {
  provider: "legacy-onnx";
  batchSize?: number;
}

export interface MockEmbedderConfig {
  provider: "mock";
  batchSize?: number;
}

export interface LoopbackHttpConfig {
  provider: "loopback-http";
  url: string;
  model: string;
  dimension: number;
  queryPrefix?: string;
  passagePrefix?: string;
  timeoutMs?: number;
  batchSize?: number;
}

export interface ServerEmbedderConfig {
  provider: "tei" | "openai";
  url: string;
  model: string;
  dimension: number;
  queryPrefix?: string;
  passagePrefix?: string;
  timeoutMs?: number;
  batchSize?: number;
  apiKeyEnv?: string;
  allowRemote?: boolean;
  truncate?: boolean;
}

export type EmbedderConfig = NativeEmbedderConfig | InlEmbedderConfig | LegacyOnnxConfig | LoopbackHttpConfig | ServerEmbedderConfig | MockEmbedderConfig;

export interface EmbedderIdentity {
  provider: string;
  model: string;
  dimension: number;
  queryPrefix?: string;
  passagePrefix?: string;
  runtimeBuild: string;
  indexedRevision?: string;
}

export interface MailMessage {
  accountId: string;
  mailbox: string;
  providerKey: string;
  messageId?: string;
  threadId?: string;
  inReplyTo?: string;
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  date: string;
  text: string;
  html?: string;
  rawMime?: string;
  sourceHash?: string;
  attachments?: AttachmentInput[];
  labels?: string[];
  flags?: string[];
  classifications?: string[];
}

export interface AttachmentInput {
  name: string;
  mimeType: string;
  size?: number;
  text?: string;
  contentHash?: string;
}

export interface NormalizedMessage extends MailMessage {
  messageId: string;
  threadId: string;
  normalizedSubject: string;
  latestText: string;
  quotedText: string;
  normalizedHash: string;
  categories: string[];
}

export interface Chunk {
  chunkId: string;
  accountId: string;
  mailbox: string;
  messageId: string;
  threadId: string;
  section: string;
  ordinal: number;
  text: string;
  startedAt: string;
  endedAt: string;
  contentHash: string;
}

export interface SearchFilters {
  accountId?: string;
  mailbox?: string;
  from?: string;
  to?: string;
  threadId?: string;
  after?: string;
  before?: string;
}

export interface SearchHit {
  chunkId: string;
  messageId: string;
  threadId: string;
  accountId: string;
  mailbox: string;
  subject: string;
  from: string;
  to: string[];
  date: string;
  snippet: string;
  score: number;
  mode: SearchMode;
}

export interface GrepOptions {
  literal?: boolean;
  ignoreCase?: boolean;
  context?: number;
  limit?: number;
  maxPerMessage?: number;
  filters?: SearchFilters;
}

export interface GrepHit extends SearchHit {
  mode: "grep";
  section: string;
  lineNumber: number;
  lineEnd: number;
  line: string;
}

export type LexicalLanguage = "ko" | "ja" | "zh" | "ar";

export interface SyncReport {
  added: number;
  updated: number;
  deleted: number;
  unchanged: number;
  touchedThreads: number;
  rebuiltThreads: number;
  chunksAdded: number;
  chunksDeleted: number;
  embeddingBacklog: number;
  archiveRevision: string;
  excluded: number;
  excludedByReason: Record<string, number>;
}

export interface SourceReadFailure {
  providerKey: string;
  attempts: number;
  error: string;
}

export interface SourceReadResult {
  messages: MailMessage[];
  failures: SourceReadFailure[];
  unchanged: number;
}

export interface ClassificationPolicy {
  excludedCategories?: string[];
}

export interface SourceFileState {
  size: number;
  mtimeMs: number;
  failures: SourceReadFailure[];
  failedEntries: string[];
}

export interface SourceFileSnapshot {
  rootKey: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  changed: boolean;
  status: "complete" | "partial" | "unreadable";
  messages: Array<{ mailbox: string; providerKey: string }>;
  failures: SourceReadFailure[];
  failedEntries: string[];
}

export interface UnlistedPath {
  rootKey: string;
  relPath: string;
}

export interface FilesSnapshot {
  accountId: string;
  authoritative: boolean;
  rootKeys: string[];
  files: SourceFileSnapshot[];
  unlisted: UnlistedPath[];
}

export interface FilesCheckpoint {
  accountId: string;
  rootKeys: string[];
  files: SourceFileSnapshot[];
}

export interface SyncOptions extends ClassificationPolicy {
  files?: FilesSnapshot;
  filesCheckpoint?: FilesCheckpoint;
  touchedThreadIds?: Set<string>;
}
