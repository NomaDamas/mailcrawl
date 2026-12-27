import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_IDLE_MS = 60_000;
const CONNECT_TIMEOUT_MS = 1_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const SPAWN_READY_TIMEOUT_MS = 15_000;
const SPAWN_POLL_INTERVAL_MS = 40;
const STALE_LOCK_MS = 30_000;

export interface KiwiDaemonOptions {
  wasmPath: string;
  modelDir: string;
  loadTypoDict: boolean;
  loadMultiDict: boolean;
  socketPath?: string;
  idleMs?: number;
  requestTimeoutMs?: number;
  workerScript?: string;
}

interface PendingRequest {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquireWorkerStartupLock(lockPath: string): (() => void) | undefined {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          const holder = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
          if (holder === process.pid) unlinkSync(lockPath);
        } catch {
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      try {
        const content = readFileSync(lockPath, "utf8").trim();
        const pid = Number.parseInt(content, 10);
        if (isPidAlive(pid)) return undefined;
        if (!Number.isInteger(pid) || pid <= 0) {
          const ageMs = Date.now() - statSync(lockPath).mtimeMs;
          if (ageMs < STALE_LOCK_MS) return undefined;
        }
        unlinkSync(lockPath);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function shouldUseKiwiDaemon(env: NodeJS.ProcessEnv = process.env): boolean {
  if (process.platform === "win32") return false;
  const setting = (env.MAILCRAWL_KIWI_DAEMON ?? "").toLowerCase();
  if (setting === "0" || setting === "false") return false;
  if (setting === "1" || setting === "true") return true;
  if (env.NODE_ENV === "test") return false;
  return true;
}

export function kiwiDaemonSocketPath(
  options: Pick<KiwiDaemonOptions, "modelDir" | "loadTypoDict" | "loadMultiDict">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.MAILCRAWL_KIWI_SOCKET) return env.MAILCRAWL_KIWI_SOCKET;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const hash = createHash("sha256")
    .update(`${options.modelDir}\0${options.loadTypoDict ? 1 : 0}\0${options.loadMultiDict ? 1 : 0}`)
    .digest("hex")
    .slice(0, 10);
  return join(tmpdir(), `mc-kiwi-${uid}-${hash}.sock`);
}

function resolveWorkerScript(override?: string): string | undefined {
  if (override) return existsSync(override) ? override : undefined;
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const sibling = join(currentDir, "cli", "kiwi-worker.js");
  if (existsSync(sibling)) return sibling;
  const distSibling = join(currentDir, "..", "dist", "cli", "kiwi-worker.js");
  if (existsSync(distSibling)) return distSibling;
  return undefined;
}

function openSocket(socketPath: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("kiwi daemon connect timeout"));
    }, CONNECT_TIMEOUT_MS);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.setEncoding("utf8");
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export async function stopKiwiDaemon(socketPath: string): Promise<boolean> {
  try {
    const socket = await openSocket(socketPath);
    try {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        socket.once("data", () => {
          clearTimeout(timer);
          resolve();
        });
        socket.once("error", () => {
          clearTimeout(timer);
          resolve();
        });
        socket.write(`${JSON.stringify({ op: "shutdown" })}\n`);
      });
      return true;
    } finally {
      socket.destroy();
    }
  } catch {
    return false;
  }
}

export class KiwiDaemonClient {
  private buffer = "";
  private readonly pendingQueue: PendingRequest[] = [];
  private closed = false;

  private constructor(
    private readonly socket: Socket,
    readonly socketPath: string,
    private readonly requestTimeoutMs: number,
  ) {
    this.socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        const waiting = this.pendingQueue.shift();
        if (waiting) {
          clearTimeout(waiting.timer);
          waiting.resolve(line);
        }
        nl = this.buffer.indexOf("\n");
      }
    });
    this.socket.on("error", (error: Error) => {
      this.closed = true;
      this.failAllPending(error);
    });
    this.socket.on("close", () => {
      this.closed = true;
      this.failAllPending(new Error("kiwi daemon connection closed"));
    });
  }

  private failAllPending(error: Error): void {
    while (this.pendingQueue.length > 0) {
      const waiting = this.pendingQueue.shift();
      if (!waiting) break;
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
  }

  static async tryConnect(options: KiwiDaemonOptions): Promise<KiwiDaemonClient | undefined> {
    const workerScript = resolveWorkerScript(options.workerScript);
    if (!workerScript) return undefined;
    const socketPath = options.socketPath ?? kiwiDaemonSocketPath(options);
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    const existing = await KiwiDaemonClient.connectAndPing(socketPath, requestTimeoutMs);
    if (existing) return existing;

    const idleMs = options.idleMs ?? (Number(process.env.MAILCRAWL_KIWI_IDLE_MS) || DEFAULT_IDLE_MS);
    const workerArgs = [
      workerScript,
      "--socket", socketPath,
      "--model-dir", options.modelDir,
      "--wasm", options.wasmPath,
      "--idle-ms", String(idleMs),
    ];
    if (options.loadTypoDict) workerArgs.push("--load-typo-dict");
    if (options.loadMultiDict) workerArgs.push("--load-multi-dict");

    try {
      const child = spawn(process.execPath, workerArgs, {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    } catch {
      return undefined;
    }

    const deadline = Date.now() + SPAWN_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, SPAWN_POLL_INTERVAL_MS));
      const client = await KiwiDaemonClient.connectAndPing(socketPath, requestTimeoutMs);
      if (client) return client;
    }
    return undefined;
  }

  static async connectAndPing(
    socketPath: string,
    requestTimeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<KiwiDaemonClient | undefined> {
    try {
      const socket = await openSocket(socketPath);
      const client = new KiwiDaemonClient(socket, socketPath, requestTimeoutMs);
      const reply = await client.request({ op: "ping" });
      if (reply.ok === true) return client;
      await client.close();
      return undefined;
    } catch {
      return undefined;
    }
  }

  async tokenize(text: string): Promise<string> {
    const reply = await this.request({ op: "tokenize", text });
    if (typeof reply.error === "string") throw new Error(reply.error);
    return typeof reply.tokens === "string" ? reply.tokens : "";
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAllPending(new Error("kiwi daemon client closed"));
    this.socket.destroy();
  }

  private request(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("kiwi daemon client is closed"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const timeoutError = new Error(`kiwi daemon request timed out after ${this.requestTimeoutMs}ms`);
        this.closed = true;
        this.failAllPending(timeoutError);
        this.socket.destroy();
      }, this.requestTimeoutMs);
      const entry: PendingRequest = {
        resolve: (line) => {
          try {
            resolve(JSON.parse(line) as Record<string, unknown>);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
        reject,
        timer,
      };
      this.pendingQueue.push(entry);
      this.socket.write(`${JSON.stringify(payload)}\n`, (writeError) => {
        if (writeError) {
          this.closed = true;
          this.failAllPending(writeError);
          this.socket.destroy();
        }
      });
    });
  }
}
