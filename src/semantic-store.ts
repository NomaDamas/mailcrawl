import type * as arrow from "apache-arrow";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as lancedb from "@lancedb/lancedb";
import type { EmbedderIdentity, SearchFilters } from "./types.js";

export const SEMANTIC_TABLE = "semantic";
export const SEMANTIC_IDENTITY_FILE = "semantic.identity.json";
export const SEMANTIC_STORE_DIR = "semantic.lance";

export interface SemanticVectorDoc {
  chunkId: string;
  vector: number[];
  contentHash: string;
  accountId: string;
  mailbox: string;
  threadId: string;
  messageId: string;
  date: string;
  fromAddress: string;
}

export interface SemanticHit {
  chunkId: string;
  score: number;
}

export interface SemanticStore {
  readonly kind: "lancedb" | "memory";
  readIdentity(): EmbedderIdentity | undefined;
  writeIdentity(identity: EmbedderIdentity): void;
  ensureTable(dimension: number): Promise<void>;
  upsert(docs: SemanticVectorDoc[]): Promise<void>;
  query(vector: number[], filters: SearchFilters, limit: number): Promise<SemanticHit[]>;
  countRows(): Promise<number>;
  contentHashes(chunkIds: string[]): Promise<Map<string, string>>;
  listChunkIds(): Promise<string[]>;
  deleteChunkIds(chunkIds: string[]): Promise<void>;
  drop(): Promise<void>;
}

export function sameEmbedder(left: EmbedderIdentity | undefined, right: EmbedderIdentity | undefined): boolean {
  if (!left || !right) return false;
  return left.provider === right.provider
    && left.model === right.model
    && left.dimension === right.dimension
    && (left.passagePrefix ?? "") === (right.passagePrefix ?? "");
}

export function semanticFilterSql(filters: SearchFilters): string | undefined {
  const clauses: string[] = [];
  if (filters.accountId) clauses.push(`account_id = ${sqlString(filters.accountId)}`);
  if (filters.mailbox) clauses.push(`mailbox = ${sqlString(filters.mailbox)}`);
  if (filters.threadId) clauses.push(`thread_id = ${sqlString(filters.threadId)}`);
  if (filters.from) clauses.push(`from_address = ${sqlString(filters.from.toLocaleLowerCase())}`);
  if (filters.after) clauses.push(`date >= ${sqlString(filters.after)}`);
  if (filters.before) clauses.push(`date <= ${sqlString(filters.before)}`);
  return clauses.length ? clauses.join(" AND ") : undefined;
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function validateDimension(dimension: number): void {
  if (!Number.isInteger(dimension) || dimension <= 0) throw new Error("semantic vector dimension must be a positive integer");
}

export class LanceSemanticStore implements SemanticStore {
  readonly kind = "lancedb" as const;
  private table?: lancedb.Table;

  private constructor(
    private readonly db: lancedb.Connection,
    private readonly identityPath: string,
    private dimension: number,
  ) {}

  static async open(dataDir: string, dimension: number): Promise<LanceSemanticStore> {
    validateDimension(dimension);
    mkdirSync(dataDir, { recursive: true });
    const lancedbModule = await import("@lancedb/lancedb");
    const db = await lancedbModule.connect(dataDir);
    const store = new LanceSemanticStore(db, join(dataDir, SEMANTIC_IDENTITY_FILE), dimension);
    await store.ensureTable(dimension);
    return store;
  }

  static async openExisting(dataDir: string): Promise<LanceSemanticStore | undefined> {
    if (!existsSync(join(dataDir, SEMANTIC_STORE_DIR))) return undefined;
    const identityPath = join(dataDir, SEMANTIC_IDENTITY_FILE);
    const identity = existsSync(identityPath) ? readIdentityFile(identityPath) : undefined;
    return LanceSemanticStore.open(dataDir, identity?.dimension ?? 1).catch(() => undefined);
  }

  readIdentity(): EmbedderIdentity | undefined {
    if (!existsSync(this.identityPath)) return undefined;
    try {
      return JSON.parse(readFileSync(this.identityPath, "utf8")) as EmbedderIdentity;
    } catch {
      return undefined;
    }
  }

  writeIdentity(identity: EmbedderIdentity): void {
    writeFileSync(this.identityPath, `${JSON.stringify(identity, null, 2)}\n`);
  }

  async ensureTable(dimension: number): Promise<void> {
    validateDimension(dimension);
    this.dimension = dimension;
    if (!(await this.db.tableNames()).includes(SEMANTIC_TABLE)) {
      await this.db.createTable(SEMANTIC_TABLE, await emptySchemaTable(dimension), { mode: "create" });
    }
    this.table ??= await this.db.openTable(SEMANTIC_TABLE);
  }

  async upsert(docs: SemanticVectorDoc[]): Promise<void> {
    if (!docs.length) return;
    for (const doc of docs) {
      if (!Array.isArray(doc.vector) || doc.vector.length !== this.dimension) {
        throw new Error(`semantic vector for ${doc.chunkId} has dimension ${doc.vector.length}, expected ${this.dimension}`);
      }
    }
    const rows = docs.map((doc) => ({
      chunk_id: doc.chunkId,
      vector: doc.vector.map((value) => Number(value)),
      content_hash: doc.contentHash,
      account_id: doc.accountId,
      mailbox: doc.mailbox,
      thread_id: doc.threadId,
      message_id: doc.messageId,
      date: doc.date,
      from_address: doc.fromAddress,
    }));
    await (await this.getTable())
      .mergeInsert("chunk_id")
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute(rows);
  }

  async query(vector: number[], filters: SearchFilters, limit: number): Promise<SemanticHit[]> {
    if (vector.length !== this.dimension) throw new Error(`query vector has dimension ${vector.length}, expected ${this.dimension}`);
    const table = await this.getTable();
    if ((await table.countRows()) === 0) return [];
    const vectorQuery = table.search(vector.map((value) => Number(value))) as lancedb.VectorQuery;
    let search = vectorQuery.distanceType("cosine").limit(limit);
    const where = semanticFilterSql(filters);
    if (where) search = search.where(where);
    const rows = (await search.toArray()) as Array<Record<string, unknown>>;
    return rows
      .filter((row) => typeof row.chunk_id === "string")
      .map((row) => ({ chunkId: row.chunk_id as string, score: 1 - Number(row._distance ?? 1) }));
  }

  async countRows(): Promise<number> {
    return (await this.getTable()).countRows();
  }

  async contentHashes(chunkIds: string[]): Promise<Map<string, string>> {
    if (!chunkIds.length) return new Map();
    const rows = await (await this.getTable())
      .query()
      .where(`chunk_id IN (${chunkIds.map(sqlString).join(", ")})`)
      .select(["chunk_id", "content_hash"])
      .toArray() as Array<Record<string, unknown>>;
    return new Map(rows.map((row) => [row.chunk_id as string, row.content_hash as string]));
  }

  async listChunkIds(): Promise<string[]> {
    const rows = await (await this.getTable()).query().select(["chunk_id"]).toArray();
    return rows.map((row) => row.chunk_id as string).filter((value) => typeof value === "string");
  }

  async deleteChunkIds(chunkIds: string[]): Promise<void> {
    if (!chunkIds.length) return;
    await (await this.getTable()).delete(`chunk_id IN (${chunkIds.map(sqlString).join(", ")})`);
  }

  async drop(): Promise<void> {
    this.table = undefined;
    if ((await this.db.tableNames()).includes(SEMANTIC_TABLE)) await this.db.dropTable(SEMANTIC_TABLE);
    rmSync(this.identityPath, { force: true });
  }

  private async getTable(): Promise<lancedb.Table> {
    this.table ??= await this.db.openTable(SEMANTIC_TABLE);
    return this.table;
  }
}

function readIdentityFile(path: string): EmbedderIdentity | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as EmbedderIdentity;
  } catch {
    return undefined;
  }
}

async function emptySchemaTable(dimension: number): Promise<arrow.Table> {
  const arrowModule = await import("apache-arrow");
  return new arrowModule.Table(new arrowModule.Schema([
    new arrowModule.Field("chunk_id", new arrowModule.Utf8(), true),
    new arrowModule.Field("vector", new arrowModule.FixedSizeList(dimension, new arrowModule.Field("item", new arrowModule.Float32(), true)), true),
    new arrowModule.Field("content_hash", new arrowModule.Utf8(), true),
    new arrowModule.Field("account_id", new arrowModule.Utf8(), true),
    new arrowModule.Field("mailbox", new arrowModule.Utf8(), true),
    new arrowModule.Field("thread_id", new arrowModule.Utf8(), true),
    new arrowModule.Field("message_id", new arrowModule.Utf8(), true),
    new arrowModule.Field("date", new arrowModule.Utf8(), true),
    new arrowModule.Field("from_address", new arrowModule.Utf8(), true),
  ]));
}

export class MemorySemanticStore implements SemanticStore {
  readonly kind = "memory" as const;
  private readonly rows = new Map<string, SemanticVectorDoc>();
  private identity?: EmbedderIdentity;

  readIdentity(): EmbedderIdentity | undefined {
    return this.identity ? { ...this.identity } : undefined;
  }

  writeIdentity(identity: EmbedderIdentity): void {
    this.identity = { ...identity };
  }

  async ensureTable(): Promise<void> {
  }

  async upsert(docs: SemanticVectorDoc[]): Promise<void> {
    for (const doc of docs) {
      if (!Array.isArray(doc.vector) || doc.vector.length === 0) throw new Error(`semantic vector for ${doc.chunkId} is empty`);
      this.rows.set(doc.chunkId, { ...doc, vector: [...doc.vector] });
    }
  }

  async query(vector: number[], filters: SearchFilters, limit: number): Promise<SemanticHit[]> {
    const predicate = semanticFilterSql(filters);
    const hits: SemanticHit[] = [];
    for (const doc of this.rows.values()) {
      if (predicate && !matchesPredicate(doc, filters)) continue;
      hits.push({ chunkId: doc.chunkId, score: dot(vector, doc.vector) });
    }
    return hits.sort((left, right) => right.score - left.score || left.chunkId.localeCompare(right.chunkId)).slice(0, limit);
  }

  async countRows(): Promise<number> {
    return this.rows.size;
  }

  async contentHashes(chunkIds: string[]): Promise<Map<string, string>> {
    const hashes = new Map<string, string>();
    for (const chunkId of chunkIds) {
      const doc = this.rows.get(chunkId);
      if (doc) hashes.set(chunkId, doc.contentHash);
    }
    return hashes;
  }

  async listChunkIds(): Promise<string[]> {
    return [...this.rows.keys()];
  }

  async deleteChunkIds(chunkIds: string[]): Promise<void> {
    for (const chunkId of chunkIds) this.rows.delete(chunkId);
  }

  async drop(): Promise<void> {
    this.rows.clear();
    this.identity = undefined;
  }
}

function matchesPredicate(doc: SemanticVectorDoc, filters: SearchFilters): boolean {
  if (filters.accountId && doc.accountId !== filters.accountId) return false;
  if (filters.mailbox && doc.mailbox !== filters.mailbox) return false;
  if (filters.threadId && doc.threadId !== filters.threadId) return false;
  if (filters.from && doc.fromAddress !== filters.from.toLocaleLowerCase()) return false;
  if (filters.after && doc.date < filters.after) return false;
  if (filters.before && doc.date > filters.before) return false;
  return true;
}

function dot(left: number[], right: number[]): number {
  let sum = 0;
  for (let index = 0; index < left.length; index++) sum += left[index] * (right[index] ?? 0);
  return sum;
}
