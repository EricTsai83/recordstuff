import path from "node:path";
import { REVIEWED_FAILURES_KEPT, persistsHistory, type PersistenceIssue, type RecordingFailure, type RecordingResult, type RecordingResultAction } from "../../shared/recording-result";
import { translate as t, type Language, type PlainMessageKey } from "../../shared/i18n";
import type { ErrorCode } from "../../shared/state";
import { HistoryStorageError, sliced, type ResultStorage } from "./recording-result-store";

const OUTPUT_FOLDER_FAILURES: readonly ErrorCode[] = ["disk_full", "output_open_failed", "output_write_failed"];
/** `no_audio_track` belongs here: macOS withholds system audio without the capture grant. */
const PERMISSION_FAILURES: readonly ErrorCode[] = ["permission_denied", "no_audio_track"];

/** Recovered by freeing space or choosing another output folder. */
export const isOutputFolderFailure = (code: ErrorCode): boolean => OUTPUT_FOLDER_FAILURES.includes(code);
/** The input a failure refused to start without, when it is the microphone or the camera. */
export const failedInput = (code: ErrorCode): "microphone" | "camera" | undefined =>
  code === "microphone_unavailable" ? "microphone" : code === "camera_unavailable" ? "camera" : undefined;
/** Whether the system has a privacy page RecordStuff can open for `input`: the camera's on macOS and Windows, the microphone's on macOS. */
export const hasInputPrivacyPage = (input: "microphone" | "camera", platform: NodeJS.Platform): boolean =>
  platform === "darwin" || (input === "camera" && platform === "win32");
/** Recovered through capture permission in System Settings, possibly followed by a relaunch. */
export const isPermissionFailure = (code: ErrorCode): boolean => PERMISSION_FAILURES.includes(code);

/** Delay before each automatic retry of a failed history save; the last value repeats while unsaved. */
export const RETRY_DELAYS_MS: readonly number[] = [2000, 5000, 15_000, 30_000];
/** How long one partial-file check waits for a slow or disconnected volume. */
const STAT_BOUND_MS = 2000;

/** The same file, unchanged: its identity, size and times. */
function sameFile(a: { size: number; ino?: number; dev?: number; mtimeMs?: number; ctimeMs?: number },
  b: { size: number; ino?: number; dev?: number; mtimeMs?: number; ctimeMs?: number }): boolean {
  return a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** A file check that answers within `STAT_BOUND_MS`, as undefined when it failed, or "timeout". */
async function bounded<T>(check: Promise<T>): Promise<T | undefined | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      check.catch(() => undefined),
      new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), STAT_BOUND_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/** `safe`: nothing the user would lose; `writing`: a save is still in flight, so exit is not offered. */
export type FlushOutcome = "safe" | "unsaved" | "writing";

type Stat = (path: string) => Promise<{ isFile(): boolean; size: number; ino?: number; dev?: number; mtimeMs?: number; ctimeMs?: number }>;
interface ResultEffects {
  stat: Stat;
  refresh(): void;
  notify(code: ErrorCode): void;
}
interface ResultActions {
  stat: Stat;
  refresh(): void;
  settled(): boolean;
  platform: NodeJS.Platform;
  reveal(path: string): void;
  folder(): Promise<void>;
  permission(): Promise<void>;
  relaunch(): Promise<void>;
  /** The system's privacy page for the microphone or the camera a failure names; false when it did not open. */
  inputPrivacy(input: "microphone" | "camera"): Promise<boolean>;
  /** Settings on the Recording tab, where the microphone and the camera are turned off. */
  inputSettings(): Promise<void>;
  needsRelaunch?(): boolean;
  /**
   * Writes the partial recording again as a plain MP4 beside it: the path published, or why it could not be, in the
   * app's language; no reason when it was cancelled (a recording starting, quit).
   */
  recover(partial: string): Promise<{ file: string; copy?: { ino: number; dev: number; size: number; mtimeMs?: number } } | { failed?: string }>;
  /** Moves a file to the Trash. */
  trash(file: string): Promise<void>;
  log(message: string): void;
  language(): Language;
}
interface PendingAction {
  kind: "acknowledge" | "remove";
  at?: string;
  revision: number;
  promise: Promise<boolean>;
  settle(ok: boolean): void;
}

/**
 * Newest first; never evict unread failures. Media files are never changed here.
 *
 * One persistence owner with at most one write in flight and one coalesced
 * follow-up: every snapshot is the whole history, so a later snapshot carries
 * every failure and action outcome of an earlier one. `revision` counts
 * changes the file should hold; a completion settles only what its snapshot
 * contained. Acknowledgement and removal become visible only once durable.
 */
export class RecordingResults {
  private results: RecordingResult[] = [];
  private restored: RecordingResult[] = [];
  private readonly seen = new Set<string>();
  /** Fingerprints of the saved file in order; undefined until known, including a failed load. */
  private persisted: string[] | undefined;
  private savedRows = new Map<string, string>();
  /** Records are replaced, never mutated, so a fingerprint is computed once per record. */
  private readonly fingerprints = new WeakMap<RecordingResult, string>();
  private readonly flagged = new Map<string, PersistenceIssue>();
  private readonly pending = new Map<string, PendingAction>();
  /** Rows whose partial is being recovered, claimed before the first wait. */
  private readonly recovering = new Set<string>();
  private readonly waiters: Array<{ revision: number; settle(ok: boolean): void }> = [];
  /** IDs that were in a saved file at some point in this process; a later removal does not undo that. */
  private readonly everSaved = new Set<string>();
  private readonly savedWatchers: Array<{ ids: readonly string[]; settle(): void }> = [];
  private revision = 0;
  private inflight = 0;
  private writing: Promise<void> | undefined;
  private queued = false;
  private failures = 0;
  private issue: PersistenceIssue | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private loaded = false;
  private loadFailed = false;
  private quitting = false;
  private closed = false;
  /**
   * Rows adopted from launch sentinels that are kept until these rows are saved (session-sentinel.ts): exiting
   * without saving loses none of them, since the next launch adopts them again (`hold`).
   */
  private readonly held = new Set<string>();
  /** Settles when the saved history has been read and merged. */
  readonly ready: Promise<void>;
  private fingerprint(result: RecordingResult): string {
    let value = this.fingerprints.get(result);
    if (value === undefined) {
      value = JSON.stringify([result.id, result.occurredAt, result.code, result.detail, result.outcome,
        result.acknowledged, result.acknowledgedAt, result.partialPath, result.outcome === "partial" ? null : result.recordingPath,
        result.outcome === "partial" ? false : Boolean(result.previouslyPartial), result.recoveredPath ?? null]);
      this.fingerprints.set(result, value);
    }
    return value;
  }
  constructor(private readonly storage?: ResultStorage, private readonly log: (message: string) => void = () => {},
    private readonly changed: () => void = () => {}, private readonly retryDelaysMs: readonly number[] = RETRY_DELAYS_MS) {
    if (storage) this.ready = this.load(storage);
    else { this.loaded = true; this.persisted = []; this.ready = Promise.resolve(); }
  }
  /** Reads without blocking main; failures arriving meanwhile stay visible and are merged by ID. */
  private async load(storage: ResultStorage): Promise<void> {
    let saved: RecordingResult[] = [];
    try { saved = await storage.load(); this.loadFailed = storage.loadIssue === true; }
    catch (error) { this.loadFailed = true; this.log(`recording history: load failed: ${String(error)}`); }
    if (!this.loadFailed) {
      const persisted: string[] = [];
      for (const result of saved) persisted.push(await sliced(() => this.fingerprint(result)));
      this.persisted = persisted;
      this.savedRows = new Map(saved.map((r, index) => [r.id, persisted[index]!]));
      for (const result of saved) this.everSaved.add(result.id);
    }
    const arrived = new Set(this.results.map(r => r.id));
    saved = saved.filter(result => !arrived.has(result.id));
    this.restored = saved;
    for (const result of saved) this.seen.add(result.id);
    // Startup normalization alone is rewritten by `restore`, which can undo it.
    const normalized = saved.map(result => {
      const current = { ...result, restored: true };
      if (result.outcome === "pending" || result.outcome === "partial") return { ...this.unknown(current), restored: true, acknowledged: result.acknowledged };
      // `restored` is not fingerprinted, so the copy reuses the saved record's value.
      const known = this.fingerprints.get(result);
      if (known !== undefined) this.fingerprints.set(current, known);
      return current;
    });
    const requested = arrived.size > 0 || this.waiters.length > 0 || this.pending.size > 0;
    this.results = [...this.results, ...normalized];
    this.loaded = true;
    // A measurement waits for this before judging idle (plan 049).
    this.log(`recording history: loaded ${saved.length} record(s)`);
    if (requested) { this.revision++; this.schedule(); }
    this.changed();
  }
  get current(): RecordingResult | undefined { return this.all[0]; }
  get all(): readonly RecordingResult[] {
    return this.results.map(result => {
      const saving = this.pending.get(result.id)?.kind;
      // A held row is not lost on quit, so no warning says it will be.
      const failed = this.heldBySentinel(result) ? undefined : this.flagged.get(result.id);
      return saving || failed ? { ...result, ...(saving ? { saving } : {}), ...(failed ? { persistenceFailed: failed } : {}) } : result;
    });
  }
  get historyFailed(): boolean { return this.loadFailed; }
  get loading(): boolean { return !this.loaded; }
  get busy(): boolean { return this.writing !== undefined; }
  private trim(results: RecordingResult[]): RecordingResult[] {
    const keep = new Set(results.filter(r => r.acknowledged)
      .sort((a, b) => Date.parse(b.acknowledgedAt ?? b.occurredAt) - Date.parse(a.acknowledgedAt ?? a.occurredAt))
      .slice(0, REVIEWED_FAILURES_KEPT).map(r => r.id));
    return results.filter(result => !result.acknowledged || keep.has(result.id));
  }
  /** Every change the file should hold goes through here. */
  private set(results: RecordingResult[]): void {
    this.results = results;
    this.revision++;
    this.schedule();
  }
  /** Visible history plus actions that wait for this save. */
  private snapshot(): RecordingResult[] {
    return this.trim(this.results.flatMap(result => {
      const action = this.pending.get(result.id);
      if (!action) return [result];
      return action.kind === "remove" ? [] : [{ ...result, acknowledged: true, acknowledgedAt: action.at! }];
    }));
  }
  private schedule(): void {
    if (!this.loaded || this.closed) return;
    if (this.writing) { if (this.revision > this.inflight) this.queued = true; return; }
    this.start();
  }
  private start(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.closed) return;
    // Changes made before the snapshot is taken join it.
    this.inflight = Number.POSITIVE_INFINITY;
    this.writing = Promise.resolve().then(() => this.write()).then(({ revision, ok, actions, refresh }) => {
      // Release the writer and pick waiters in one step: a waiter added after `write` returned
      // has no newer change, so this attempt answers it; later changes set `queued`.
      this.writing = undefined;
      const waiters = this.waiters.filter(waiter => waiter.revision <= revision);
      this.waiters.splice(0, this.waiters.length, ...this.waiters.filter(waiter => waiter.revision > revision));
      if (this.queued) { this.queued = false; this.start(); }
      else if (this.failures && this.issue === "io") this.retryLater();
      // Settle after the release, so an awaiting caller sees the true state.
      for (const action of actions) action.settle(ok);
      for (const waiter of waiters) waiter.settle(ok);
      if (refresh) this.changed();
    });
  }
  private retryLater(): void {
    if (this.quitting || this.closed || this.retryTimer) return;
    const delay = this.retryDelaysMs[Math.min(this.failures, this.retryDelaysMs.length) - 1]!;
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; if (!this.writing) this.start(); }, delay);
  }
  private async write(): Promise<{ revision: number; ok: boolean; actions: PendingAction[]; refresh: boolean }> {
    const revision = this.inflight = this.revision;
    const actions = [...this.pending].filter(([, action]) => action.revision <= revision);
    let snapshot: RecordingResult[] = [];
    const fingerprints: string[] = [];
    let failed = false, error: unknown;
    // Any failure, including an unexpected one, settles this attempt instead of wedging the writer.
    try {
      snapshot = this.snapshot();
      for (const result of snapshot) fingerprints.push(await sliced(() => this.fingerprint(result)));
      if (this.loadFailed) throw new HistoryStorageError("Existing recording history could not be read; refusing to overwrite it", "blocked");
      const persisted = this.persisted;
      if (!persisted || persisted.length !== fingerprints.length || fingerprints.some((value, index) => value !== persisted[index]))
        await this.storage?.save(snapshot);
    } catch (cause) { failed = true; error = cause; }
    let flagsChanged = false;
    if (!failed) {
      this.persisted = fingerprints;
      this.savedRows = new Map(snapshot.map((result, index) => [result.id, fingerprints[index]!]));
      for (const result of snapshot) this.everSaved.add(result.id);
      for (const watcher of this.savedWatchers.filter(w => w.ids.every(id => this.everSaved.has(id)))) {
        this.savedWatchers.splice(this.savedWatchers.indexOf(watcher), 1);
        watcher.settle();
      }
      if (this.failures) this.log(`recording history: saved after ${this.failures} failed attempt(s)`);
      this.failures = 0;
      this.issue = undefined;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      if (actions.length) {
        const committed = new Map(actions);
        const saved = new Map(snapshot.map(result => [result.id, result]));
        this.results = this.trim(this.results.flatMap(r => {
          const action = committed.get(r.id);
          if (!action) return [r];
          if (action.kind === "remove") return [];
          const next = { ...r, acknowledged: true, acknowledgedAt: action.at! }, stored = saved.get(r.id);
          // Reuse the saved object unless a late update changed the row meanwhile.
          return [stored && this.fingerprint(stored) === this.fingerprint(next) ? stored : next];
        }));
        for (const [id] of actions) this.pending.delete(id);
      }
      // An older snapshot never clears the warning of a newer unsaved change.
      if (this.flagged.size) {
        const rows = new Map(this.results.map(r => [r.id, r]));
        for (const id of [...this.flagged.keys()]) {
          const row = rows.get(id);
          if (!row || this.savedRows.get(id) === this.fingerprint(row)) { this.flagged.delete(id); flagsChanged = true; }
        }
      }
    } else {
      const issue: PersistenceIssue = error instanceof HistoryStorageError ? error.issue : "io";
      if (!this.failures || issue !== this.issue) this.log(`recording history: save failed: ${String(error)}`);
      this.failures++;
      this.issue = issue;
      for (const [id] of actions) this.pending.delete(id);
      for (const row of this.results) {
        if (this.savedRows.get(row.id) !== this.fingerprint(row)) {
          if (this.flagged.get(row.id) !== issue) { this.flagged.set(row.id, issue); flagsChanged = true; }
        } else if (this.flagged.delete(row.id)) flagsChanged = true;
      }
    }
    return { revision, ok: !failed, actions: actions.map(([, action]) => action), refresh: actions.length > 0 || flagsChanged };
  }
  /**
   * Resolves once every ID has been in a saved file, including through a later
   * automatic retry or before a removal saved since; never starts a save.
   * Pending while history cannot be saved.
   */
  saved(ids: readonly string[]): Promise<void> {
    if (ids.every(id => this.everSaved.has(id))) return Promise.resolve();
    return new Promise(settle => this.savedWatchers.push({ ids, settle }));
  }
  /**
   * Replaces a history that could not be read with an empty one (plan 078), the store keeping the old file, and saves
   * this session's failures into it. False when nothing was unreadable or the reset failed; the history then stays
   * as it was.
   */
  async resetHistory(): Promise<boolean> {
    await this.ready;
    if (!this.loadFailed || !this.storage?.reset || this.closed) return false;
    try {
      const kept = await this.storage.reset();
      this.log(`recording history: reset by the user; the unreadable file was ${kept ? `kept as ${kept}` : "already gone"}`);
    } catch (error) {
      this.log(`recording history: reset failed: ${String(error)}`);
      return false;
    }
    this.loadFailed = false;
    this.persisted = [];
    this.savedRows = new Map();
    this.failures = 0;
    this.issue = undefined;
    this.revision++;
    this.changed();
    return this.persist();
  }
  /** Resolves once everything changed so far is durable (true), or when that attempt fails (false). */
  persist(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    return new Promise(settle => {
      this.waiters.push({ revision: this.revision, settle });
      this.schedule();
    });
  }
  private request(id: string, kind: PendingAction["kind"], at?: string): Promise<boolean> {
    const existing = this.pending.get(id);
    if (existing) return existing.kind === kind ? existing.promise : Promise.resolve(false);
    let settle!: (ok: boolean) => void;
    const promise = new Promise<boolean>(resolve => { settle = resolve; });
    this.revision++;
    this.pending.set(id, { kind, ...(at ? { at } : {}), revision: this.revision, promise, settle });
    this.schedule();
    return promise;
  }
  /** Rows whose current state is not in the saved file, as the user sees them; a held row is kept by its sentinel. */
  unsaved(): RecordingResult[] {
    return this.all.filter((_, index) => {
      const row = this.results[index]!;
      return !this.heldBySentinel(row) && (!this.loaded || this.savedRows.get(row.id) !== this.fingerprint(row));
    });
  }
  /**
   * These adopted rows' launch sentinels stay until the rows are saved (an unsaved history, an unreadable or newer
   * one included): quitting without saving loses none of them, as the next launch adopts them again, so neither the
   * quit prompt nor their warning counts them. A review of one, like any, is applied only once it is saved.
   */
  hold(ids: readonly string[]): void {
    for (const id of ids) if (!this.everSaved.has(id)) this.held.add(id);
    this.changed();
  }
  private heldBySentinel(row: RecordingResult): boolean {
    return this.held.has(row.id) && !this.everSaved.has(row.id);
  }
  /**
   * Quit: suspend automatic retry and attempt the latest save with a bounded wait.
   * The deadline never cancels OS I/O and never starts a competing writer.
   */
  async flush(timeoutMs: number): Promise<FlushOutcome> {
    this.quitting = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (!this.loaded && !this.results.length) return "safe";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
    let saved: boolean | undefined;
    // A follow-up write (a change made meanwhile) is awaited within the same deadline.
    do saved = await Promise.race([this.ready.then(() => this.persist()), deadline]);
    while (saved !== undefined && this.writing && !this.closed);
    clearTimeout(timer);
    if (this.writing) return "writing";
    return saved || !this.unsaved().length ? "safe" : "unsaved";
  }
  /** The user stayed after quit: resume automatic retries. */
  resume(): void {
    this.quitting = false;
    if (this.failures && this.issue === "io" && !this.writing) this.retryLater();
  }
  /** Exit is admitted: no later write may start. */
  close(): void {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
  /**
   * One OS request at a time; after timeout leave the rest unknown without issuing more I/O.
   * `interrupted` entries come from an earlier process (launch sentinels) and join the
   * restored rows, rechecked the same way; an ID already in history is not added again.
   * Resolves whether this attempt saved the history; `saved` follows later retries.
   */
  async restore(stat: Stat, refresh: () => void, interrupted: readonly RecordingFailure[] = []): Promise<boolean> {
    await this.ready;
    const adopted = interrupted.filter(result => !this.seen.has(result.id))
      .map(result => ({ ...result, acknowledged: false, restored: true }));
    for (const result of adopted) this.seen.add(result.id);
    if (adopted.length) {
      // Older than anything this process reported, newer than the saved rows.
      const at = this.results.findIndex(result => result.restored);
      this.results = at < 0 ? [...this.results, ...adopted] : [...this.results.slice(0, at), ...adopted, ...this.results.slice(at)];
    }
    const saved = [...adopted, ...this.restored];
    this.restored = [];
    for (const original of saved) {
      const candidate = original.partialPath ?? original.recordingPath;
      // Only a row that was partial can become partial again; checking any other path
      // spends the two-second bound, and one slow volume would stop the real rechecks.
      if (!candidate || !(original.outcome === "partial" || original.previouslyPartial)) continue;
      const found = await this.check({ ...original, partialPath: candidate }, stat);
      if (found === "timeout") break;
      const current = this.results.find(r => r.id === original.id);
      if (!current?.restored || current.outcome !== "unknown") continue;
      if (found) {
        this.results = this.results.map(r => r === current ? { ...r, outcome: "partial", partialPath: candidate } : r);
        refresh();
      }
    }
    if (!saved.length) return true;
    this.set(this.trim(this.results)); refresh();
    return this.persist();
  }
  update(result: RecordingFailure): boolean {
    const previous = this.results.find(r => r.id === result.id);
    if (!previous && result.outcome !== "pending" && (this.results.length || this.seen.has(result.id))) return false;
    this.seen.add(result.id);
    const next = { ...result, acknowledged: previous?.acknowledged ?? false,
      ...(previous?.restored ? { restored: true } : {}),
      ...(previous?.acknowledgedAt ? { acknowledgedAt: previous.acknowledgedAt } : {}) };
    this.set(previous ? this.results.map(r => r === previous ? next : r) : [next, ...this.results]);
    return true;
  }
  /** Resolves true once the acknowledgement is durable; until then the row stays unread. */
  acknowledge(id: string): Promise<boolean> {
    const result = this.results.find(r => r.id === id);
    if (!result || result.outcome === "pending") return Promise.resolve(false);
    if (result.acknowledged) return this.persist();
    const times = [...this.results.map(r => r.acknowledgedAt), ...[...this.pending.values()].map(a => a.at)];
    return this.request(id, "acknowledge", new Date(Math.max(Date.now(),
      ...times.map(time => time ? Date.parse(time) + 1 : 0))).toISOString());
  }
  /** Removes reviewed metadata once durable; the recording file is never touched. */
  remove(id: string): Promise<boolean> {
    const result = this.results.find(r => r.id === id);
    if (!result?.acknowledged || result.outcome === "pending") return Promise.resolve(false);
    return this.request(id, "remove");
  }
  /** Why a durable action cannot start for this row; the same rules `acknowledge` and `remove` apply. */
  private refusal(result: RecordingResult, action: "acknowledge" | "remove" | "retry"): string | undefined {
    if (action === "retry") return undefined;
    if (result.outcome === "pending") return "pending record";
    if (action === "remove" && !result.acknowledged) return "not reviewed";
    const inFlight = this.pending.get(result.id);
    if (inFlight && inFlight.kind !== action) return `${inFlight.kind} in flight`;
    return undefined;
  }
  /** One line per acknowledgement, removal or retry: the action, the record ID and the outcome, never a path or detail. */
  private logAction(action: string, id: string, outcome: string): void {
    this.log(`recording result: ${action} ${id} ${outcome}`);
  }
  /**
   * A partial recording written again as a plain MP4 (2026-12-03). The row is claimed at once, so a second request
   * finds it busy, and says it is being recovered. The copy's path is saved with the partial still named before the
   * partial goes to the Trash, and only the very file the copy was made from goes there: one moved away and replaced
   * meanwhile stays. A partial gone before it began makes the row unknown, as Show partial recording does; one that
   * could not be recovered stays partial, the reason on its row.
   */
  private async recover(result: RecordingResult, effects: ResultActions): Promise<boolean> {
    const partial = result.partialPath;
    const id = result.id;
    if (result.outcome !== "partial" || !partial || this.recovering.has(id) || !effects.settled()) return false;
    this.recovering.add(id);
    const current = (): RecordingResult | undefined => this.results.find(r => r.id === id);
    const mark = (recovering: boolean, failure?: string): void => {
      const row = current();
      if (!row) return;
      const { recovering: _was, recoverFailure: _failed, ...rest } = row;
      this.set(this.results.map(r => r === row ? { ...rest, ...(recovering ? { recovering: true as const } : {}), ...(failure ? { recoverFailure: failure } : {}) } : r));
      effects.refresh();
    };
    try {
      mark(true);
      // Bounded, as every check of a partial is: a volume that does not answer leaves the row as it was, to try again.
      // Gone (ENOENT) is told apart from an error that may pass, which leaves the row to try again.
      const before = await bounded(effects.stat(partial).catch((cause: NodeJS.ErrnoException) => {
        if (cause?.code === "ENOENT") return "gone" as const;
        throw cause;
      }));
      if (before === "timeout") {
        mark(false, t("The partial recording's volume did not answer. Try again.", effects.language()));
        return true;
      }
      if (before === undefined) {
        mark(false, t("The partial recording could not be read. Try again.", effects.language()));
        return true;
      }
      if (before === "gone" || !before.isFile() || before.size <= 0) {
        mark(false);
        const row = current();
        if (row) { this.update(this.unknown(row)); effects.refresh(); }
        return false;
      }
      const outcome = await effects.recover(partial);
      if (!("file" in outcome)) {
        effects.log(`recording result: recover ${id} ${outcome.failed ? "failed" : "was cancelled"}`);
        mark(false, outcome.failed);
        return true;
      }
      // The copy as it was written, before anything could take its published name, to know it again before the partial goes.
      const copy = outcome.copy;
      const row = current();
      if (!row) return true;
      // Saved first with the partial still named: whatever ends here, the history knows where the copy is.
      const { partialPath: _partial, recordingPath: _recording, previouslyPartial: _previously, recovering: _recovering, recoverFailure: _failed, ...rest } = row;
      this.update({ ...rest, outcome: "unknown", recoveredPath: outcome.file, recordingPath: partial });
      effects.refresh();
      // The copy at its name: the one written, one that is definitely not (gone, or another file, size or time), or not
      // known now (a volume that did not answer, an error), which never undoes the recovery.
      const checkCopy = async (): Promise<"same" | "differs" | "unknown"> => {
        if (!copy) return "differs";
        const now = await bounded(effects.stat(outcome.file).catch((cause: NodeJS.ErrnoException) => {
          if (cause?.code === "ENOENT") return "gone" as const;
          throw cause;
        }));
        if (now === undefined || now === "timeout") return "unknown";
        if (now === "gone") return "differs";
        return now.isFile() && now.size > 0 && now.ino === copy.ino && now.dev === copy.dev && now.size === copy.size && now.mtimeMs === copy.mtimeMs
          ? "same" : "differs";
      };
      // A copy that is definitely not the one written, beside a partial that is: the row is partial again, to recover.
      const reopen = async (): Promise<boolean> => {
        const verified = await bounded(effects.stat(partial));
        const row = current();
        if (!row || verified === undefined || verified === "timeout" || !verified.isFile() || !sameFile(verified, before)) return false;
        const { recoveredPath: _copy, recordingPath: _hint, ...back } = row;
        this.update({ ...back, outcome: "partial", partialPath: partial });
        this.set(this.results.map(r => r.id === id ? { ...r, recoverFailure: t("The recovered copy changed before the partial recording could be moved. Recover it again.", effects.language()) } : r));
        effects.refresh();
        await this.persist();
        this.logAction("recover", id, "the copy changed; the row is partial again");
        return true;
      };
      // Durable only when the saved history holds this very row with its copy: a save that trimmed it, or failed, keeps
      // the partial (council review, 2026-12-03).
      const persisted = await this.persist();
      const kept = current();
      if (!persisted || !kept || kept.recoveredPath !== outcome.file || this.savedRows.get(id) !== this.fingerprint(kept)) {
        this.logAction("recover", id, `kept the partial: the history did not save the copy (${persisted ? "row not saved" : this.issue ?? "io"})`);
        if (kept?.recoveredPath === outcome.file && await checkCopy() === "differs") await reopen();
        effects.refresh();
        return true;
      }
      // The copy still the one written at its name, then, last and right before the Trash, the very file the copy was
      // made from, unchanged: otherwise the partial stays.
      const copyState = await checkCopy();
      const after = copyState === "same" ? await bounded(effects.stat(partial)) : undefined;
      const same = copyState === "same" && after !== undefined && after !== "timeout" && after.isFile() && sameFile(after, before);
      // Saved still, with its copy, right before the Trash: a removal committed meanwhile keeps the partial.
      const still = current();
      const durable = still !== undefined && still.recoveredPath === outcome.file && this.savedRows.get(id) === this.fingerprint(still);
      const trashed = same && durable && await effects.trash(partial).then(() => true, (cause: unknown) => {
        effects.log(`recording result: the partial of ${id} stays where it was: ${String(cause)}`);
        return false;
      });
      if (!same) effects.log(`recording result: the partial of ${id} or its copy changed meanwhile, or did not answer; the partial stays where it is`);
      else if (!durable) effects.log(`recording result: the row of ${id} left the saved history meanwhile; the partial stays`);
      if (copyState === "differs" && await reopen()) return true;
      const saved = current();
      if (trashed && saved) {
        const { recordingPath: _hint, ...without } = saved;
        this.set(this.results.map(r => r === saved ? without : r));
        effects.refresh();
        await this.persist();
      }
      this.logAction("recover", id, trashed ? "saved, the partial in the Trash" : "saved, the partial kept");
      effects.refresh();
      return true;
    } finally {
      this.recovering.delete(id);
      if (current()?.recovering) mark(false, current()?.recoverFailure);
    }
  }
  private unknown(result: RecordingFailure): RecordingFailure {
    const { partialPath: _path, ...base } = result;
    return { ...base, ...(_path ? { recordingPath: _path, previouslyPartial: true } : {}), outcome: "unknown" };
  }
  private async exists(result: RecordingFailure, stat: Stat): Promise<boolean> {
    return await this.check(result, stat) === true;
  }
  /** Whether the partial file is there and nonempty, or "timeout" when its volume did not answer in time. */
  private async check(result: RecordingFailure, stat: Stat): Promise<boolean | "timeout"> {
    if (!result.partialPath) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const file = await Promise.race([
        stat(result.partialPath),
        new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), STAT_BOUND_MS); }),
      ]);
      return file === "timeout" ? file : file.isFile() && file.size > 0;
    } catch { return false; } finally { clearTimeout(timer); }
  }
  async receive(result: RecordingFailure, effects: ResultEffects): Promise<void> {
    const confirmed = result.outcome === "partial"
      ? await this.exists(result, effects.stat) : true;
    if (!this.update(confirmed ? result : this.unknown(result))) return;
    effects.refresh();
    if (result.outcome === "pending") effects.notify(result.code);
  }
  async act(id: string, action: RecordingResultAction, effects: ResultActions): Promise<boolean> {
    const result = this.results.find(r => r.id === id);
    const durable = persistsHistory(action);
    if (!result) {
      if (durable) this.logAction(action, id, "refused (unknown record)");
      return false;
    }
    if (durable) {
      const refusal = this.refusal(result, action);
      if (refusal) {
        this.logAction(action, id, `refused (${refusal})`);
        return false;
      }
      // Manual retry joins an active write instead of starting another.
      const applied = action === "acknowledge" ? this.acknowledge(id) : action === "remove" ? this.remove(id) : this.persist();
      effects.refresh();
      const done = await applied;
      // Logged when it settles, so the log agrees with what the row shows (plan 047).
      this.logAction(action, id, done ? "saved" : `failed (${this.issue ?? "io"})`);
      effects.refresh();
      return done;
    }
    if (action === "reveal" && result.recoveredPath) {
      effects.reveal(result.recoveredPath);
      return true;
    }
    if (action === "recover") return this.recover(result, effects);
    if (action === "reveal") {
      if (result.outcome !== "partial" || !result.partialPath) return false;
      const confirmed = await this.exists(result, effects.stat);
      // The row as it is now: a recovery may have changed it meanwhile, and only the same partial is marked unknown.
      const now = this.results.find(r => r.id === id);
      if (!now) return false;
      if (!confirmed) {
        if (now.outcome === "partial" && now.partialPath === result.partialPath) this.update(this.unknown(now));
        effects.refresh();
        return false;
      }
      effects.reveal(result.partialPath);
      return true;
    }
    // A missing input's ways out only open a page, so neither a pending record nor a recording holds them (review F2).
    if (action === "inputPrivacy" || action === "inputSettings") {
      const input = failedInput(result.code);
      if (!input) return false;
      if (action === "inputSettings") {
        await effects.inputSettings();
        return true;
      }
      return hasInputPrivacyPage(input, effects.platform) && await effects.inputPrivacy(input);
    }
    if (!effects.settled() || (action !== "permission" && result.outcome === "pending")) return false;
    if (action === "relaunch" && result.restored && !effects.needsRelaunch?.()) return false;
    if (action === "folder") {
      if (!isOutputFolderFailure(result.code)) return false;
      await effects.folder();
    } else {
      if (effects.platform !== "darwin" || !isPermissionFailure(result.code)) return false;
      await effects[action]();
    }
    return true;
  }
}

const reasons: Record<ErrorCode, PlainMessageKey> = {
  permission_denied: "Screen recording permission required",
  unsupported_os_version: "This system cannot capture system audio. Mac requires macOS 13 or newer.",
  display_unavailable: "Selected display is unavailable",
  no_display: "No display is available for recording.",
  no_audio_track: "System audio was unavailable at start, so nothing was recorded.",
  microphone_unavailable: "The microphone was unavailable, so recording did not start.",
  camera_unavailable: "The camera was unavailable, so recording did not start.",
  media_components_missing: "Windows's media components are missing, so recording cannot start.",
  capture_start_failed: "Could not start recording.",
  capture_failed: "Recording was interrupted.",
  capture_host_crashed: "The recording process crashed.",
  capture_host_unresponsive: "The recording process is not responding.",
  output_open_failed: "The output folder could not be written.",
  output_write_failed: "Could not write the recording.",
  disk_full: "The disk is full.",
  stop_timeout: "Stopping the recording timed out.",
  app_terminated: "RecordStuff did not exit normally while recording.",
};
export const failureReason = (code: ErrorCode, language: Language): string => t(reasons[code], language);
export function failureGuidance(code: ErrorCode, language: Language, platform: NodeJS.Platform = process.platform): string {
  // Refused before the countdown (plan 074): a missing device and a denied access look alike to the engine, so both are
  // named, and turning the microphone off is the way to record without it. Not a screen-permission failure: its
  // Open System Settings would open the wrong pane.
  if (code === "microphone_unavailable") return t(platform === "darwin"
    ? "Connect a microphone and allow RecordStuff in System Settings → Privacy & Security → Microphone, or turn Microphone off in Recording settings."
    : "Connect a microphone and allow desktop apps in Settings → Privacy & security → Microphone, or turn Microphone off in Recording settings.", language);
  // The same for the camera (plan 075).
  if (code === "camera_unavailable") return t(platform === "darwin"
    ? "Connect a camera and allow RecordStuff in System Settings → Privacy & Security → Camera, or turn Camera off in Recording settings."
    : "Connect a camera and allow desktop apps in Settings → Privacy & security → Camera, or turn Camera off in Recording settings.", language);
  // Windows loopback records the default playback device, so a missing one ends system audio (plan 064).
  if (platform === "win32" && code === "no_audio_track")
    return t("System audio comes from the default playback device. Check that one is connected and enabled in Windows sound settings, then try again.", language);
  if (platform !== "darwin" && isPermissionFailure(code))
    return t("Check recording permissions and audio devices before recording again.", language);
  return t(code === "disk_full" ? "Free disk space or choose another output folder before recording again."
    : isOutputFolderFailure(code) ? "Check the output folder, its permissions and the connected drive before recording again."
    // The capture host sees the same ended track for a missing grant and for a Mac too loaded
    // to start system audio (plan 040's load tests), so both causes are named, the cheap one first.
    : code === "no_audio_track" ? "Heavy load can block system audio: close demanding apps and try again. If it keeps happening, allow RecordStuff in System Settings → Privacy & Security → Screen & System Audio Recording, then relaunch."
    : isPermissionFailure(code) ? "Check recording permissions in System Settings. Relaunch if access was recently granted."
    : code === "display_unavailable" ? "Choose Primary display or another screen."
    // Only Primary display (or no screen at all) reports this: choosing Primary again cannot help.
    : code === "no_display" ? "Check that a display is connected and awake, then try again or choose another screen."
    : code === "app_terminated" ? "The recording file may be incomplete; missing content cannot be recovered."
    // Refused before anything started: no setting or retry helps, and nothing was lost.
    : code === "unsupported_os_version" ? "Update macOS, then record again."
    // Also refused before anything started: a Windows N edition lacks Media Foundation until the pack is installed.
    : code === "media_components_missing" ? "Install the Media Feature Pack from Optional features in Windows Settings, then restart Windows and record again."
    // Ended before any media was kept, so nothing is missing; a source that stopped while quality settings were
    // applied, or a capture that never started, is what remains.
    : code === "capture_start_failed" ? "Try again. If it keeps failing, choose a lower video quality or relaunch RecordStuff."
    : "Check your recording settings, then try again. Missing content cannot be recovered.", language);
}
const persistenceWarnings: Record<PersistenceIssue, PlainMessageKey> = {
  io: "This record is not saved yet; RecordStuff keeps retrying. If this continues, check free disk space and access to the app's data folder. Force-quitting loses unsaved records.",
  blocked: "The saved failure history is unreadable or from a newer version, so RecordStuff will not overwrite it. This record is kept only until RecordStuff quits.",
  tooLarge: "The failure history is too large to save. Remove reviewed failures, then retry; until then this record is kept only until RecordStuff quits.",
};
/** Only `io` promises automatic retry; freeing disk space does not fix every storage error. */
export const persistenceWarning = (issue: PersistenceIssue, language: Language): string => t(persistenceWarnings[issue], language);
export function failureOutcome(result: RecordingFailure, language: Language): string {
  if (result.recoveredPath) {
    const name = path.basename(result.recoveredPath);
    return result.recordingPath
      ? t("Recovered as {name}. The partial recording could not be moved to the Trash.", language, { name })
      : t("Recovered as {name}. The partial recording was moved to the Trash.", language, { name });
  }
  return t(result.outcome === "pending" ? "Processing the recording…"
    : result.outcome === "partial" ? "A partial recording was kept; it may not play."
    : result.outcome === "empty" ? "No recording was kept."
    : "Could not confirm whether anything was kept. Check the output folder.", language);
}
