import type { Kiwi } from "kiwi-nlp";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import type { LexicalLanguage } from "./types.js";
import { resolveKiwiModelDir, resolveKiwiWasmPath } from "./kiwi-runtime.js";
import { KiwiDaemonClient, shouldUseKiwiDaemon } from "./kiwi-daemon.js";

export const LEXICAL_ANALYZER_VERSION = "kiwi-nlp@0.24.x+kagome-ipa-search+gse-search+arabic-light-v1";
export const LIGHTWEIGHT_LEXICAL_ANALYZER_VERSION = "cjk-bigram-unigram-v1+arabic-light-v1";

const LOW_SPEC_LEXICAL_RAM_THRESHOLD_BYTES = 10 * 1024 ** 3;
const KOREAN_UNAMBIGUOUS_PARTICLES = ["에서", "으로", "까지", "부터", "에게", "한테", "은", "는", "을", "를", "의"] as const;

export type ResolvedLexicalMode = "mock" | "lightweight" | "kiwi";

export function resolvedLexicalMode(
  options: { env?: NodeJS.ProcessEnv; totalMemBytes?: number } = {},
): ResolvedLexicalMode {
  const env = options.env ?? process.env;
  const raw = (env.MAILCRAWL_LEXICAL_MODE ?? "").toLowerCase();
  if (raw === "mock") return "mock";
  if (raw === "lightweight") return "lightweight";
  if (raw === "kiwi") return "kiwi";
  if (raw === "auto") {
    const mem = options.totalMemBytes ?? totalmem();
    return mem <= LOW_SPEC_LEXICAL_RAM_THRESHOLD_BYTES ? "lightweight" : "kiwi";
  }
  if (env.NODE_ENV === "test") return "mock";
  return "kiwi";
}

export function activeLexicalAnalyzerVersion(
  options: { env?: NodeJS.ProcessEnv; totalMemBytes?: number } = {},
): string {
  return resolvedLexicalMode(options) === "lightweight"
    ? LIGHTWEIGHT_LEXICAL_ANALYZER_VERSION
    : LEXICAL_ANALYZER_VERSION;
}

export function lexicalFields(): LexicalLanguage[] {
  return ["ko", "ja", "zh", "ar"];
}

export function languagesForText(text: string): LexicalLanguage[] {
  const languages: LexicalLanguage[] = [];
  if (/[\uac00-\ud7a3]/u.test(text)) languages.push("ko");
  if (/[\u3040-\u30ff]/u.test(text)) languages.push("ja");
  if (/[\u4e00-\u9fff]/u.test(text)) languages.push("zh");
  if (/[\u0600-\u06ff]/u.test(text)) languages.push("ar");
  return languages;
}

export interface LexicalAnalyzers {
  tokenize(language: LexicalLanguage, text: string): Promise<string>;
  close(): Promise<void>;
}

interface KoreanTokenizer {
  tokenize(text: string): Promise<string>;
  close(): Promise<void>;
}

export async function createLexicalAnalyzers(required: LexicalLanguage[] = lexicalFields()): Promise<LexicalAnalyzers> {
  const mode = resolvedLexicalMode();
  if (mode === "mock") {
    return { tokenize: async (language, text) => tokenizeMock(language, text), close: async () => undefined };
  }
  if (mode === "lightweight") {
    return { tokenize: async (language, text) => tokenizeLightweight(language, text), close: async () => undefined };
  }
  return new ConfiguredAnalyzers(
    required.includes("ko") ? await createKoreanTokenizer() : undefined,
    required.includes("ja") ? await HelperAnalyzer.create("ja", process.env.MAILCRAWL_JA_HELPER, "mailcrawl-ja") : undefined,
    required.includes("zh") ? await HelperAnalyzer.create("zh", process.env.MAILCRAWL_ZH_HELPER, "mailcrawl-zh") : undefined,
  );
}

async function createKoreanTokenizer(): Promise<KoreanTokenizer> {
  const wasmPath = resolveKiwiWasmPath();
  const modelDir = await resolveKiwiModelDir();
  const loadTypoDict = ["1", "true"].includes((process.env.MAILCRAWL_KIWI_LOAD_TYPO_DICT ?? "").toLowerCase());
  const loadMultiDict = ["1", "true"].includes((process.env.MAILCRAWL_KIWI_LOAD_MULTI_DICT ?? "").toLowerCase());
  if (shouldUseKiwiDaemon()) {
    const client = await KiwiDaemonClient.tryConnect({
      wasmPath,
      modelDir,
      loadTypoDict,
      loadMultiDict,
    });
    if (client) return client;
  }
  return KiwiAnalyzer.create({ wasmPath, modelDir, loadTypoDict, loadMultiDict });
}

class ConfiguredAnalyzers implements LexicalAnalyzers {
  constructor(
    private readonly korean?: KoreanTokenizer,
    private readonly japanese?: HelperAnalyzer,
    private readonly chinese?: HelperAnalyzer,
  ) {}

  tokenize(language: LexicalLanguage, text: string): Promise<string> {
    if (language === "ko" && this.korean) return this.korean.tokenize(text);
    if (language === "ja" && this.japanese) return this.japanese.tokenize(text);
    if (language === "zh" && this.chinese) return this.chinese.tokenize(text);
    return Promise.resolve(tokenizeArabic(text));
  }

  async close(): Promise<void> {
    await Promise.all([this.korean?.close(), this.japanese?.close(), this.chinese?.close()]);
  }
}

class KiwiAnalyzer implements KoreanTokenizer {
  private constructor(
    private readonly kiwi: Kiwi,
    private readonly matchFlags: number,
  ) {}

  static async create(options: {
    wasmPath: string;
    modelDir: string;
    loadTypoDict: boolean;
    loadMultiDict: boolean;
  }): Promise<KiwiAnalyzer> {
    const { KiwiBuilder, Match } = await import("kiwi-nlp");
    const skipped = new Set<string>();
    if (!options.loadTypoDict) skipped.add("typo.dict");
    if (!options.loadMultiDict) skipped.add("multi.dict");
    const builder = await KiwiBuilder.create(options.wasmPath);
    const modelFiles = Object.fromEntries(
      readdirSync(options.modelDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && !skipped.has(entry.name))
        .map((entry) => [entry.name, readFileSync(join(options.modelDir, entry.name))]),
    );
    if (!Object.keys(modelFiles).length) throw new Error(`Korean Kiwi model directory is empty: ${options.modelDir}`);
    const kiwi = await builder.build({
      modelFiles,
      modelType: "cong",
      loadDefaultDict: true,
      loadTypoDict: options.loadTypoDict,
      loadMultiDict: options.loadMultiDict,
    });
    return new KiwiAnalyzer(kiwi, Match.allWithNormalizing);
  }

  async tokenize(text: string): Promise<string> {
    return this.kiwi.tokenize(text, this.matchFlags).map((token) => token.str).join(" ");
  }

  async close(): Promise<void> {}
}

class HelperAnalyzer {
  private constructor(
    private readonly language: LexicalLanguage,
    private readonly process: ChildProcessWithoutNullStreams,
    private readonly lines: Interface,
  ) {}

  static async create(language: "ja" | "zh", command: string | undefined, fallbackName: string): Promise<HelperAnalyzer> {
    const resolved = command || fallbackName;
    const process = spawn(resolved, [], { stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: process.stdout });
    const analyzer = new HelperAnalyzer(language, process, lines);
    const startup = await analyzer.readLine();
    const response = JSON.parse(startup) as { ready?: boolean; error?: string };
    if (response.error) throw new Error(`${fallbackName}: ${response.error}`);
    if (!response.ready) throw new Error(`${fallbackName} did not report ready`);
    return analyzer;
  }

  async tokenize(text: string): Promise<string> {
    return this.request(text);
  }

  async close(): Promise<void> {
    this.lines.close();
    this.process.kill();
  }

  private request(text: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      const onLine = (line: string) => {
        try {
          const response = JSON.parse(line) as { ready?: boolean; tokens?: string; error?: string };
          this.lines.off("line", onLine);
          this.process.off("error", onError);
          if (response.error) reject(new Error(`${this.language} analyzer: ${response.error}`));
          else resolve(response.ready ? "ready" : response.tokens ?? "");
        } catch (error) {
          reject(error);
        }
      };
      this.lines.on("line", onLine);
      this.process.once("error", onError);
      this.process.stdin.write(`${JSON.stringify({ text })}\n`);
    });
  }

  private readLine(): Promise<string> {
    return new Promise((resolve, reject) => {
      const onLine = (line: string) => {
        this.lines.off("line", onLine);
        resolve(line);
      };
      this.lines.on("line", onLine);
      this.process.once("error", reject);
    });
  }
}

function stripKoreanParticle(run: string): string {
  for (const particle of KOREAN_UNAMBIGUOUS_PARTICLES) {
    if (run.length >= particle.length + 2 && run.endsWith(particle)) {
      return run.slice(0, run.length - particle.length);
    }
  }
  return run;
}

function emitBigramOrUnigram(run: string, out: string[]): void {
  const chars = [...run];
  if (chars.length === 1) {
    out.push(chars[0]!);
    return;
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    out.push(chars[i]! + chars[i + 1]!);
  }
}

export function tokenizeLightweight(language: LexicalLanguage, text: string): string {
  if (language === "ar") return tokenizeArabic(text);
  const normalized = text.normalize("NFKC").toLocaleLowerCase();
  const segments = normalized.match(/[\uac00-\ud7a3]+|[\u3040-\u30ff\u4e00-\u9fff]+|[a-z0-9]+/gu);
  if (!segments) return "";
  const tokens: string[] = [];
  for (const segment of segments) {
    if (/^[\uac00-\ud7a3]+$/u.test(segment)) {
      emitBigramOrUnigram(stripKoreanParticle(segment), tokens);
    } else if (/^[\u3040-\u30ff\u4e00-\u9fff]+$/u.test(segment)) {
      emitBigramOrUnigram(segment, tokens);
    } else {
      tokens.push(segment);
    }
  }
  return tokens.join(" ");
}

function tokenizeMock(language: LexicalLanguage, text: string): string {
  if (language === "ko") return text.normalize("NFKC").toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
  if (language === "ja" || language === "zh") return text.normalize("NFKC").match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{L}\p{N}]+/gu)?.join(" ") ?? "";
  return tokenizeArabic(text);
}

export function tokenizeForLanguage(language: LexicalLanguage, text: string): string {
  return tokenizeMock(language, text);
}

function tokenizeArabic(text: string): string {
  return (text.normalize("NFKC").toLocaleLowerCase().match(/\p{Script=Arabic}+/gu) ?? [])
    .flatMap((word) => [word, word.replace(/^(?:وال|فال|بال|كال|ال|لل|و|ف|ب|ك|ل)/u, "")])
    .filter(Boolean).join(" ");
}
