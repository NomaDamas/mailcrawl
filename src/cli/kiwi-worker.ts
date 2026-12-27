import { chmodSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { KiwiBuilder, Match, type Kiwi } from "kiwi-nlp";
import { acquireWorkerStartupLock } from "../kiwi-daemon.js";

interface WorkerArgs {
  socketPath: string;
  modelDir: string;
  wasmPath: string;
  idleMs: number;
  loadTypoDict: boolean;
  loadMultiDict: boolean;
}

function parseArgs(argv: string[]): WorkerArgs {
  let socketPath = "";
  let modelDir = "";
  let wasmPath = "";
  let idleMs = 60_000;
  let loadTypoDict = false;
  let loadMultiDict = false;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--socket" && argv[i + 1]) socketPath = argv[++i];
    else if (flag === "--model-dir" && argv[i + 1]) modelDir = argv[++i];
    else if (flag === "--wasm" && argv[i + 1]) wasmPath = argv[++i];
    else if (flag === "--idle-ms" && argv[i + 1]) idleMs = Math.max(1000, Number(argv[++i]) || 60_000);
    else if (flag === "--load-typo-dict") loadTypoDict = true;
    else if (flag === "--load-multi-dict") loadMultiDict = true;
  }
  if (!socketPath || !modelDir || !wasmPath) {
    throw new Error("missing required --socket, --model-dir, or --wasm arguments");
  }
  return { socketPath, modelDir, wasmPath, idleMs, loadTypoDict, loadMultiDict };
}

function probeExistingSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = createConnection(socketPath);
    const timer = setTimeout(() => {
      conn.destroy();
      resolve(false);
    }, 500);
    conn.once("connect", () => {
      clearTimeout(timer);
      conn.destroy();
      resolve(true);
    });
    conn.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function loadKiwi(args: WorkerArgs): Promise<Kiwi> {
  const skipped = new Set<string>();
  if (!args.loadTypoDict) skipped.add("typo.dict");
  if (!args.loadMultiDict) skipped.add("multi.dict");
  const builder = await KiwiBuilder.create(args.wasmPath);
  const modelFiles = Object.fromEntries(
    readdirSync(args.modelDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !skipped.has(entry.name))
      .map((entry) => [entry.name, readFileSync(join(args.modelDir, entry.name))]),
  );
  if (!Object.keys(modelFiles).length) {
    throw new Error(`Korean Kiwi model directory is empty: ${args.modelDir}`);
  }
  return builder.build({
    modelFiles,
    modelType: "cong",
    loadDefaultDict: true,
    loadTypoDict: args.loadTypoDict,
    loadMultiDict: args.loadMultiDict,
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const releaseLock = acquireWorkerStartupLock(`${args.socketPath}.lock`);
  if (!releaseLock) {
    process.exit(0);
  }
  try {
    if (await probeExistingSocket(args.socketPath)) {
      releaseLock();
      process.exit(0);
    }
    try {
      unlinkSync(args.socketPath);
    } catch {
    }

    const kiwi = await loadKiwi(args);
    let activeSockets = 0;
    let socketInode: number | undefined;
    let shuttingDown = false;
    let idleTimer: NodeJS.Timeout | undefined;
    let server: Server | undefined;

    const cleanupSocket = (): void => {
      if (socketInode === undefined) return;
      try {
        if (statSync(args.socketPath).ino === socketInode) unlinkSync(args.socketPath);
      } catch {
      }
    };

    const shutdown = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      releaseLock();
      if (idleTimer) clearTimeout(idleTimer);
      server?.close(() => {
        cleanupSocket();
        process.exit(0);
      });
      setTimeout(() => {
        cleanupSocket();
        process.exit(0);
      }, 500).unref();
    };

    const scheduleIdle = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      if (activeSockets > 0 || shuttingDown) return;
      idleTimer = setTimeout(() => {
        if (activeSockets === 0) shutdown();
      }, args.idleMs);
    };

    const handleSocket = (socket: Socket): void => {
      activeSockets += 1;
      if (idleTimer) clearTimeout(idleTimer);
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
          if (!line) continue;
          try {
            const req = JSON.parse(line) as { op?: string; text?: string };
            if (req.op === "ping") {
              socket.write(`${JSON.stringify({ ok: true })}\n`);
            } else if (req.op === "shutdown") {
              socket.write(`${JSON.stringify({ ok: true })}\n`);
              socket.end();
              shutdown();
              return;
            } else if (req.op === "tokenize") {
              const tokens = kiwi.tokenize(req.text ?? "", Match.allWithNormalizing).map((token) => token.str).join(" ");
              socket.write(`${JSON.stringify({ tokens })}\n`);
            } else {
              socket.write(`${JSON.stringify({ error: "unknown op" })}\n`);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            socket.write(`${JSON.stringify({ error: message })}\n`);
          }
        }
      });
      socket.on("close", () => {
        activeSockets = Math.max(0, activeSockets - 1);
        scheduleIdle();
      });
      socket.on("error", () => {
        socket.destroy();
      });
    };

    server = createServer(handleSocket);
    server.on("error", (error: NodeJS.ErrnoException) => {
      releaseLock();
      if (error.code === "EADDRINUSE") {
        process.exit(0);
      }
      cleanupSocket();
      process.exit(1);
    });

    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);

    server.listen(args.socketPath, () => {
      try {
        chmodSync(args.socketPath, 0o600);
      } catch {
      }
      try {
        socketInode = statSync(args.socketPath).ino;
      } catch {
        socketInode = undefined;
      }
      releaseLock();
      scheduleIdle();
    });
  } catch (error) {
    releaseLock();
    throw error;
  }
}

main().catch(() => {
  process.exit(1);
});
