import { Worker } from "node:worker_threads";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isErrorCode } from "../../shared/state";
import { keepFile } from "../lib/file-backup";
import { writeFileAtomic } from "../lib/atomic-file";
import { errnoCode } from "../lib/errors";
import type { PersistenceIssue, RecordingResult } from "../../shared/recording-result";

/** Every file operation is asynchronous (libuv threadpool); only small per-record JSON work runs on main. */
export interface ResultStorage {
  readonly loadIssue?: boolean;
  load(): Promise<RecordingResult[]>;
  save(results: readonly RecordingResult[]): Promise<void>;
  /** Replaces an unreadable history with an empty one, keeping the old file; resolves to where it was kept. */
  reset?(): Promise<string | undefined>;
}

/** A save that retrying cannot fix; any other rejection is treated as a recoverable I/O failure. */
export class HistoryStorageError extends Error {
  constructor(message: string, readonly issue: Exclude<PersistenceIssue, "io">) { super(message); }
}
const LIMIT = 32 * 1024 * 1024;
let spent = 0, lastWork = 0;
/**
 * Runs one record's JSON work, first yielding to the event loop once such work
 * has held main for about half a frame. Every history loop shares the budget,
 * so back-to-back loops cannot add up; a small history never yields.
 */
export async function sliced<T>(work: () => T): Promise<T> {
  const now = performance.now();
  // A gap means main was free meanwhile.
  if (now - lastWork > 4) spent = 0;
  else if (spent > 8) { await nextTurn(); spent = 0; }
  const start = performance.now();
  const value = work();
  lastWork = performance.now();
  spent += lastWork - start;
  return value;
}

function decode(value: unknown): RecordingResult {
  const result = value as RecordingResult | undefined;
  const validPath = (value: unknown) => value === undefined ||
    (typeof value === "string" && value.length < 32768 && !value.includes("\0") && path.isAbsolute(value));
  if (!result || typeof result !== "object" ||
      typeof result.id !== "string" || !result.id || result.id.length > 200 ||
      typeof result.occurredAt !== "string" || !Number.isFinite(Date.parse(result.occurredAt)) ||
      !isErrorCode(result.code) || typeof result.detail !== "string" || result.detail.length > 65536 ||
      !["pending", "partial", "empty", "unknown"].includes(result.outcome) ||
      (result.previouslyPartial !== undefined && typeof result.previouslyPartial !== "boolean") ||
      (result.outcome === "pending" && result.previouslyPartial === true) ||
      (result.acknowledgedAt !== undefined && (typeof result.acknowledgedAt !== "string" || !Number.isFinite(Date.parse(result.acknowledgedAt)))) ||
      typeof result.acknowledged !== "boolean" || !validPath(result.partialPath) || !validPath(result.recordingPath) ||
      !validPath(result.recoveredPath) || (result.recoveredPath !== undefined && result.outcome !== "unknown") ||
      (result.outcome === "partial" && !result.partialPath) ||
      (result.outcome === "pending" && result.acknowledged)) throw new Error("invalid recording result");
  return { id: result.id, occurredAt: result.occurredAt, code: result.code, detail: result.detail,
    outcome: result.outcome, acknowledged: result.acknowledged,
    ...(result.acknowledgedAt ? { acknowledgedAt: result.acknowledgedAt } : {}),
    ...(result.partialPath ? { partialPath: result.partialPath } : {}),
    ...(result.recordingPath ? { recordingPath: result.recordingPath } : {}),
    ...(result.previouslyPartial ? { previouslyPartial: true } : {}),
    ...(result.recoveredPath ? { recoveredPath: result.recoveredPath } : {}) };
}

/** Separate filename from v1 so an older app cannot overwrite history on downgrade. */
export class RecordingResultStore implements ResultStorage {
  private blocked = false;
  get loadIssue(): boolean { return this.blocked; }
  /** Records are replaced, never mutated, so an unchanged record is encoded once. */
  private readonly encoded = new WeakMap<RecordingResult, { json: string; bytes: number }>();
  constructor(private readonly file: string, private readonly log: (message: string) => void = () => {}) {}
  /**
   * The file's JSON. A file of 1 MiB or more is parsed in a worker, and its `results` come back as one JSON string
   * per record (`encoded`): an object graph handed back costs main about what parsing it did (38 ms of 46 at the
   * bound), while strings are plain copies (13 ms), and main then parses each record in its sliced loop.
   */
  private static async read(file: string, limit: number, tooLarge: string): Promise<{ value: unknown; encoded: boolean }> {
    const handle = await fs.promises.open(file, "r");
    try {
      if ((await handle.stat()).size > limit) throw new Error(tooLarge);
      const text = await handle.readFile("utf8");
      if (text.length < 1024 * 1024) return { value: JSON.parse(text), encoded: false };
      return await new Promise<{ value: unknown; encoded: boolean }>((resolve, reject) => {
        const worker = new Worker(`const { parentPort, workerData } = require("node:worker_threads");
          const value = JSON.parse(workerData);
          const encoded = Boolean(value && Array.isArray(value.results));
          if (encoded) value.results = value.results.map(result => JSON.stringify(result));
          parentPort.postMessage({ value, encoded });`, { eval: true, workerData: text });
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", code => { if (code !== 0) reject(new Error(`History parser exited ${code}`)); });
      });
    } finally { await handle.close(); }
  }
  async load(): Promise<RecordingResult[]> {
    try {
      const read = await RecordingResultStore.read(this.file, LIMIT, "recording history too large");
      const value = read.value as { version?: unknown; results?: unknown } | null;
      if (Number.isSafeInteger(value?.version) && (value!.version as number) >= 1 && (value!.version as number) < 2) {
        await keepFile(this.file, "reset-backup");
        await this.save([]);
        return [];
      }
      if (value?.version !== 2 || !Array.isArray(value.results)) throw new Error("invalid recording history");
      const results: RecordingResult[] = [];
      for (const result of value.results as unknown[]) {
        results.push(await sliced(() => decode(read.encoded ? JSON.parse(result as string) : result)));
      }
      if (new Set(results.map(r => r.id)).size !== results.length) throw new Error("duplicate recording identities");
      return results;
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") {
        this.blocked = true;
        this.log(`recording history: load failed: ${String(error)}`);
        return [];
      }
    }
    // Old single-result files are ignored. Publish the empty current format once,
    // so future launches and user edits never depend on an old data path.
    try { await this.save([]); }
    catch (error) {
      this.blocked = true;
      this.log(`recording history: initialization failed: ${String(error)}`);
    }
    return [];
  }
  /**
   * The user's Reset failure history (plan 078): the file that could not be read, damaged or written by a newer
   * version, is kept as `…reset-backup` and an empty history replaces it, so failures can be saved again without a
   * relaunch. Only this replaces a file the load refused; the downgrade guard in `save` stays for everything else.
   */
  async reset(): Promise<string | undefined> {
    const kept = await keepFile(this.file, "reset-backup");
    this.blocked = false;
    try { await this.save([]); }
    catch (error) { this.blocked = true; throw error; }
    return kept;
  }
  async save(results: readonly RecordingResult[]): Promise<void> {
    if (this.blocked) throw new HistoryStorageError("Existing recording history is unreadable; refusing to overwrite it", "blocked");
    const chunks = ['{"version":2,"results":['];
    let bytes = chunks[0]!.length + 2;
    for (const [index, result] of results.entries()) {
      let entry = this.encoded.get(result);
      if (!entry) {
        entry = await sliced(() => {
          const json = JSON.stringify(decode({ ...result, detail: result.detail.slice(0, 65536) }));
          return { json, bytes: Buffer.byteLength(json) };
        });
        this.encoded.set(result, entry);
      }
      chunks.push(index ? `,${entry.json}` : entry.json);
      bytes += entry.bytes + (index ? 1 : 0);
    }
    chunks.push("]}");
    if (bytes > LIMIT) throw new HistoryStorageError("recording history too large", "tooLarge");
    await writeFileAtomic(this.file, chunks, { mode: 0o600 });
  }
}
