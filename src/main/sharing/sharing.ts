/**
 * Sharing a recording: which file leaves when a card is dragged, and the versions prepared ahead so the drag has its file
 * the moment the pointer goes down (macOS asks for it then).
 *
 * **What leaves.** A drag gives the Video, what the card plays: for a plain recording never edited, the file itself; for
 * an edited or editable one, a file made from the recording and its edit into the cache (version-cache.ts). ⌥-drag gives
 * the Original. Every version is made from the recording and its edit as they are when it is made, keyed by both, so a
 * version never goes stale: an edit makes the next one.
 *
 * **Preparing.** The Video is prepared when the edit view closes and when an editable recording is saved, and on a drag
 * that finds it not ready (the drag waits, the card shows the progress). One version at a time, in the export worker,
 * under the system's background policy; how one is made is version-making.ts. The edit view and quit cancel a running one
 * (`paused`), taken up again from the start once they are over; a recording, a Live preview, a save and the system's heat
 * or Low Power Mode hold it at its next picture instead, where it goes on from (governor.ts, which during a recording
 * follows the recording's health where the Mac's class passed the gate).
 *
 * The version being made runs as one piece of cancellable work (lib/cancellable.ts). What ends it is decided in one
 * place, `ended`: made again after a pause or a rename, dropped with its recording, or failed.
 */
import fs from "node:fs";
import path from "node:path";
import { Cause, Effect, Option } from "effect";
import type { Language } from "../../shared/i18n";
import type { ExportPlan } from "../../shared/editing";
import { defaultScene, fitScene, parseEditableDescription } from "../../shared/editable";
import { offeredVersions, recordingTitle, sourceFileName, versionName, videoIsOriginal, type SourceRole, type VersionKind, type VersionSubject } from "../../shared/versions";
import { sourceIdentity, type EditRecord, type LoadedEdit, type SourceIdentity } from "../editing/edit-store";
import { ExportFailure } from "../editing/export-host";
import { asked } from "../editing/worker-step";
import { CancellableRun, files, stopIfCancelled, type FileFailure } from "../lib/cancellable";
import type { VersionCache } from "./version-cache";
import { identityKey, keyOf, Moved, removedOf, SOUND_AFTER_VIDEO, VersionMaker, type Described, type Job, type MakingFailure, type MakingRunner } from "./version-making";

export { SOUND_AFTER_VIDEO };

/** What preparing needs of the export worker's supervisor (export-host.ts). */
export interface SharingRunner extends MakingRunner {
  inspect(request: { source: string; removed: Array<{ from: number; to: number }> }): Promise<ExportPlan>;
  closeIdle(): void;
  /** How a version being made runs now: held at its next picture, one picture in the encoder at a time. */
  pace(held: boolean, careful: boolean): void;
}

export interface SharingDeps {
  cache: VersionCache;
  store: { load(source: string, identity: SourceIdentity): Promise<LoadedEdit> };
  runner: SharingRunner;
  /**
   * Whether a file is an editable recording, by the description inside it (never by its name), and when that description
   * could be read, whether it holds a camera: a Video without the camera is offered, and prepared, only with one.
   */
  editable(source: string): Promise<boolean | { camera: boolean } | "unknown">;
  /**
   * Why preparing yields now (the edit view, quit), or undefined: a version being made is cancelled, to be made again.
   * A recording, a Live preview, a save and the system's conditions hold it instead (`pace`).
   */
  paused(): string | undefined;
  language(): Language;
  /** The cards' state changed: Settings draws again. */
  changed(): void;
  log(message: string): void;
  /** A hard link; tests make it fail as a volume without hard links does. */
  link?(from: string, to: string): Promise<void>;
}

/** `whenReady`'s answer when the version could not be made, as against the recording moving or going away. */
export class VersionFailed extends Error {}

/** What a card's Video is doing, for the Recordings tab: preparing (a fraction done) or failed. Absent: ready or not asked. */
/** `since`: when it was first asked for (epoch ms), so Share… can show at once what has been waiting a while. */
export type VideoState = { state: "preparing"; progress: number; since?: number } | { state: "failed" };

/** What a drag or a hand-out gives: a file to drag, or why there is none yet. */
export type HandOut = { file: string } | { preparing: true } | { failed: true };

const preparing = (progress: number, since: number | undefined): VideoState =>
  ({ state: "preparing", progress, ...(since === undefined ? {} : { since }) });

const jobId = (source: string, kind: VersionKind): string => `${kind}\n${source}`;

/** How long a hand-out waits for the worker to say whether a file it could not read quickly is editable. */
export const INSPECT_WAIT_MS = 5_000;

/** How many of the worker's answers on editability are kept. */
const CLASSIFIED_KEPT = 64;
/**
 * What a file's editable description says of it for sharing: plain without one, editable with one, and with it read,
 * whether it holds a camera.
 */
export function editableOf(description: string | null | undefined): boolean | { camera: boolean } {
  // An empty description is a mark all the same.
  if (description === null || description === undefined) return false;
  const parsed = parseEditableDescription(description);
  return parsed ? { camera: parsed.camera !== null } : true;
}

export class Sharing {
  private readonly queue: Job[] = [];
  private running: { readonly job: Job; readonly run: CancellableRun } | undefined;
  private readonly maker: VersionMaker;
  /** What the worker said of files the quick read could not read, by identity, the latest last. */
  private readonly classified = new Map<string, boolean | { camera: boolean }>();
  /** The worker's answers still awaited, by file and edit. */
  private readonly asking = new Map<string, Promise<ExportPlan>>();
  /** Why the governor holds versions now (`pace`); none starts meanwhile. */
  private held: string | undefined;
  /** Versions that could not be made, by job, until asked again. */
  private readonly failed = new Set<string>();
  /** Renames and moves in the Recordings tab still under way: drags and listings wait for them. */
  private readonly moving = new Set<Promise<unknown>>();
  /** Counts each as it begins and as it ends: the same before and after a look, none came between. */
  private renames = 0;
  /** Bumped when a recording is deleted or leaves: a version made from it meanwhile is not kept. */
  private readonly invalidated = new Map<string, number>();

  constructor(private readonly deps: SharingDeps) {
    this.maker = new VersionMaker({
      cache: deps.cache,
      runner: deps.runner,
      link: deps.link ?? ((from, to) => fs.promises.link(from, to)),
      movesSettled: () => this.movesSettled(),
      wanted: (job) => this.wanted(job),
      changed: () => this.redraw(),
    });
  }

  /** The card's Video for the recording at `source`, when it is being prepared or could not be. */
  videoState(source: string): VideoState | undefined {
    const id = jobId(source, "video");
    if (this.running && jobId(this.running.job.source, this.running.job.kind) === id) return preparing(this.running.job.progress, this.running.job.since);
    const queued = this.queue.find((job) => jobId(job.source, job.kind) === id);
    if (queued) return preparing(0, queued.since);
    // Only a Sound actually making its Video first makes the Video; one copied from the recording, or from a Video
    // already made, leaves it as it is (2026-11-01: a ring flashed on a made Video, and on a plain recording's, while
    // its Sound was copied out).
    const making = this.running?.job.source === source ? this.running.job.video : undefined;
    if (making) return preparing(making.progress, this.running?.job.since);
    return this.failed.has(id) ? { state: "failed" } : undefined;
  }

  /**
   * Each version of the recording at `source` being prepared, or that could not be (Share…): absent for
   * one ready or not asked for. A Sound waiting behind its recording's Video, or making it first, follows that Video's
   * progress up to SOUND_AFTER_VIDEO.
   */
  versionStates(source: string): Partial<Record<VersionKind, VideoState>> {
    const states: Partial<Record<VersionKind, VideoState>> = {};
    const running = this.running?.job.source === source ? this.running.job : undefined;
    const video = running?.kind === "video" ? running : this.queue.find((job) => job.source === source && job.kind === "video");
    for (const job of this.queue) {
      if (job.source !== source) continue;
      const progress = job.kind === "sound" && video ? video.progress * SOUND_AFTER_VIDEO : job.progress;
      states[job.kind] = preparing(progress, job.since);
    }
    if (running) states[running.kind] = preparing(running.video ? running.video.progress * SOUND_AFTER_VIDEO : running.progress, running.since);
    for (const id of this.failed) {
      const at = id.indexOf("\n");
      if (id.slice(at + 1) === source && !states[id.slice(0, at) as VersionKind]) states[id.slice(0, at) as VersionKind] = { state: "failed" };
    }
    return states;
  }

  /**
   * Share… opened for the recording at `source`: every version it offers that is a file of its own
   * and not made yet is prepared, a clear sign it will be wanted.
   */
  async openShare(source: string): Promise<void> {
    await this.movesSettled();
    const described = await Effect.runPromise(this.describeQuickly(source));
    if (described.unknownEdit) return;
    for (const kind of offeredVersions(described.subject)) {
      if (!needsMaking(described.subject, kind) || kind === "original") continue;
      if (!this.deps.cache.get(keyOf(described, kind))) this.prepare(source, kind);
    }
  }

  /**
   * The file `kind` of the recording at `source` leaves as, once it is ready: prepared first if it is not, waiting as
   * long as that takes (a recording in progress pauses it). Rejects when it could not be made.
   */
  async whenReady(source: string, kind: VersionKind): Promise<string> {
    // A move that lands while this looks, before it waits, finds no one waiting to end: so it is checked for after the
    // look (found on Windows CI, 2026-10-30).
    const moves = this.movedAway.get(source) ?? 0;
    for (;;) {
      const given = await this.handOut(source, kind);
      const movedTo = (this.movedAway.get(source) ?? 0) === moves ? undefined : this.movedTo.get(source);
      if (movedTo !== undefined) throw new Error(`the recording moved from ${source} to ${movedTo}`);
      if ("file" in given) return given.file;
      if ("failed" in given) throw new VersionFailed(`the ${kind} of ${source} could not be made`);
      await new Promise<void>((resolve, reject) => {
        const id = jobId(source, kind);
        this.waiters.set(id, [...(this.waiters.get(id) ?? []), { resolve, reject }]);
      });
      if (this.failed.has(jobId(source, kind))) throw new VersionFailed(`the ${kind} of ${source} could not be made`);
    }
  }

  /** How many times a recording has moved away from each path, and where it went last (`whenReady`). */
  private readonly movedAway = new Map<string, number>();
  private readonly movedTo = new Map<string, string>();

  /** Those waiting for a version (`whenReady`), by job, told when it ends however it ends. */
  private readonly waiters = new Map<string, Array<{ resolve: () => void; reject: (cause: Error) => void }>>();

  private wake(id: string): void {
    const waiting = this.waiters.get(id);
    this.waiters.delete(id);
    for (const { resolve } of waiting ?? []) resolve();
  }

  /** Every recording with a version being prepared or that could not be, by path, with each version's state. */
  shareStates(): ReadonlyMap<string, Partial<Record<VersionKind, VideoState>>> {
    const sources = new Set([...this.queue.map((job) => job.source), ...(this.running ? [this.running.job.source] : []),
      ...[...this.failed].map((id) => id.slice(id.indexOf("\n") + 1))]);
    return new Map([...sources].map((source) => [source, this.versionStates(source)]));
  }

  /** Every recording whose Video is being prepared or could not be, by path. */
  videoStates(): ReadonlyMap<string, VideoState> {
    const states = new Map<string, VideoState>();
    const sources = new Set([...this.queue.map((job) => job.source), ...(this.running ? [this.running.job.source] : []),
      ...[...this.failed].map((id) => id.slice(id.indexOf("\n") + 1))]);
    for (const source of sources) {
      const state = this.videoState(source);
      if (state) states.set(source, state);
    }
    return states;
  }

  /** Prepares `kind` of the recording at `source` when it is not ready, after what is already waiting. */
  prepare(source: string, kind: VersionKind = "video"): void {
    const id = jobId(source, kind);
    this.failed.delete(id);
    if (this.running && jobId(this.running.job.source, this.running.job.kind) === id) return;
    if (this.queue.some((job) => jobId(job.source, job.kind) === id)) return;
    this.queue.push({ source, kind, progress: 0, generation: this.invalidated.get(source) ?? 0, moves: 0, since: Date.now() });
    this.redraw();
    this.pump();
  }

  /** Whether a version is being made or waits to be: what makes Low Power Mode worth reading. */
  get working(): boolean {
    return this.running !== undefined || this.queue.length > 0;
  }

  /** Settles once nothing is being made and nothing can start now (tests; quit). */
  async idle(): Promise<void> {
    while (this.running) await this.running.run.ended();
  }

  /** Something that paused preparing has ended: the next version starts, if nothing else pauses it. */
  resume(): void {
    this.pump();
  }

  /**
   * The governor's pace (governor.ts): while `held`, the version being made waits at its next picture,
   * keeping what it made, and none starts; `careful` while a recording runs. Let go, it goes on where it stopped.
   */
  pace(pace: { held?: string; careful: boolean }): void {
    this.held = pace.held;
    this.deps.runner.pace(pace.held !== undefined, pace.careful);
    if (!pace.held) this.pump();
  }

  /**
   * Something that pauses preparing has begun (a recording, a Live preview, the edit view, quit): the version being
   * made is cancelled and waits at the front of the queue to be made again.
   */
  yield(why: string): void {
    const running = this.running;
    if (!running || running.run.cancelled) return;
    this.log(`versions: pausing the ${running.job.kind} of ${running.job.source} (${why})`);
    running.run.cancel();
  }

  /** Quit: the version being made is cancelled and its unfinished files removed, within the worker's cancel bound. */
  async shutdown(boundMs = 2000): Promise<void> {
    this.queue.length = 0;
    const running = this.running;
    if (!running) return;
    this.yield("quitting");
    await running.run.ended(boundMs);
  }

  /** A recording deleted, or gone from the folder: its versions go, held or not, and none is made for it. */
  async removed(source: string, why = "its recording was deleted"): Promise<void> {
    this.invalidated.set(source, (this.invalidated.get(source) ?? 0) + 1);
    this.drop(source);
    await this.deps.cache.removeSource(source, why);
  }

  /**
   * A rename or move in the Recordings tab, from before the file moves until its edit and versions have followed it:
   * the listing shows the new card before then, so a drag of it, or a listing that would take the old path for a deleted
   * recording, waits for it.
   */
  async during<T>(work: () => Promise<T>): Promise<T> {
    this.renames++;
    const running = work();
    this.moving.add(running);
    try { return await running; } finally { this.moving.delete(running); this.renames++; }
  }

  private async movesSettled(): Promise<void> {
    while (this.moving.size) await Promise.allSettled([...this.moving]);
  }

  /** Whether nothing is at `source`, looked at while no rename or move in the Recordings tab is under way. */
  private async gone(source: string): Promise<boolean> {
    for (;;) {
      await this.movesSettled();
      const { renames } = this;
      const gone = await fs.promises.stat(source).then(() => false, (cause: NodeJS.ErrnoException) => cause.code === "ENOENT" || cause.code === "ENOTDIR");
      if (renames === this.renames) return gone;
    }
  }

  /** Every recording with a version made, waiting to be made, or being made. */
  private sources(): Set<string> {
    return new Set([...this.deps.cache.sources(), ...this.queue.map((job) => job.source), ...(this.running ? [this.running.job.source] : [])]);
  }

  /** A category folder renamed: the versions of the recordings directly in it follow them. */
  async folderMoved(from: string, to: string): Promise<void> {
    const folder = path.resolve(from);
    const inside = [...this.sources()].filter((source) => path.dirname(source) === folder);
    await this.follow(inside.map((source) => [source, path.join(to, path.basename(source))]));
  }

  /**
   * Keeps versions only of recordings in the Recordings tab: one gone from its path loses them at once, held
   * or not; one still on disk but outside the output folder `dir` (a folder changed, a drive's recording moved out) keeps
   * only those handed out in the last day, which a page may still be reading.
   */
  async sweep(dir: string): Promise<void> {
    await this.movesSettled();
    // Versions made, waiting or being made alike: one made after its recording left would stay.
    for (const source of this.sources()) {
      if (await this.gone(source)) await this.removed(source, "its recording is gone");
      else if (!inOutputFolder(dir, source)) {
        // Not made again: its jobs end for good, and what was handed out in the last day stays for a page still reading.
        this.invalidated.set(source, (this.invalidated.get(source) ?? 0) + 1);
        this.drop(source);
        await this.deps.cache.removeSource(source, "its recording is no longer in the output folder", true);
      }
    }
  }

  /**
   * A recording renamed or moved in the Recordings tab: its versions follow it, the one being made too, which goes on
   * (`hold`) instead of being lost to the next sweep; one read by its path is made again from the new one.
   */
  async moved(from: string, to: string): Promise<void> {
    await this.follow([[from, to]]);
  }

  /** Every path changes before anything is awaited, so a move that comes next finds each version where it is. */
  private async follow(moves: ReadonlyArray<readonly [from: string, to: string]>): Promise<void> {
    for (const [from, to] of moves) this.followed(from, to);
    await this.deps.cache.moved(moves);
  }

  private followed(from: string, to: string): void {
    this.movedAway.set(from, (this.movedAway.get(from) ?? 0) + 1);
    this.movedTo.set(from, to);
    const running = this.running?.job;
    for (const job of [...this.queue, ...(running ? [running, ...(running.video ? [running.video] : [])] : [])]) {
      if (job.source !== from || !this.wanted(job)) continue;
      job.source = to;
      job.generation = this.invalidated.get(to) ?? 0;
      job.moves++;
      // Read by the path it has just left: made again from the new one, as after a pause.
      if (job.byPath) this.running?.run.cancel();
    }
    // A Copy or Save waiting for one of its versions ends now: it asked for the file at a path the recording has left,
    // and nothing is ever given from that path again (a running job wakes only its id as it ends, and another
    // recording may come to the old path). Asked again, it is the recording at its new path.
    for (const [id, waiting] of [...this.waiters]) {
      if (!id.endsWith(`\n${from}`)) continue;
      this.waiters.delete(id);
      for (const { reject } of waiting) reject(new Error(`the recording moved from ${from} to ${to}`));
    }
    for (const id of [...this.failed]) if (id.endsWith(`\n${from}`)) { this.failed.delete(id); this.failed.add(id.replace(`\n${from}`, `\n${to}`)); }
  }

  private drop(source: string): void {
    let dropped = false;
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const job = this.queue[index]!;
      if (job.source !== source) continue;
      this.queue.splice(index, 1);
      this.wake(jobId(job.source, job.kind));
      dropped = true;
    }
    // Its card no longer says it is being prepared, and what follows the work hears it ended.
    if (dropped) this.redraw();
    for (const id of [...this.failed]) if (id.endsWith(`\n${source}`)) this.failed.delete(id);
    if (this.running?.job.source === source) this.yield("its recording left the folder");
  }

  /**
   * The file `kind` of the recording at `source` leaves as, ready to drag: the recording itself where the version is it,
   * else a link to its cache entry under its outgoing name. One not made yet is prepared and the answer says so.
   */
  async handOut(source: string, kind: VersionKind): Promise<HandOut> {
    // A card just renamed or moved is offered before its edit has followed it: without it, it would read as unedited.
    await this.movesSettled();
    // The Original is the recording's own bytes whatever it holds: with no usable edit (none, stale or unreadable) it is
    // the file, read for nothing else. Its identity is read first, and fails for a file gone from its folder as every
    // other hand-out does.
    if (kind === "original") {
      const identity = await sourceIdentity(source);
      // Uncut, whatever it holds, the Original is the recording itself: an editable one's, or a plain one's Video.
      if ((await this.deps.store.load(source, identity)).kind !== "ok") return { file: source };
    }
    const described = await Effect.runPromise(this.describeQuickly(source));
    const { subject } = described;
    // The recording as made: an editable original, or a plain recording never edited, whose Original is its Video.
    if (kind === "original" && (subject.editable || videoIsOriginal(subject))) return { file: source };
    // An edit that cannot be read, or one made for another file at this path, says the recording was edited but not
    // how: nothing made from it can be trusted to leave out what was removed, so only the Original leaves.
    if (described.unknownEdit) return { failed: true };
    if (!offeredVersions(subject).includes(kind)) return { failed: true };
    if (kind === "video" && videoIsOriginal(subject)) return { file: source };
    const entry = this.deps.cache.get(keyOf(described, kind));
    if (!entry) {
      // A plain recording's Original is a link, made now: there is nothing to wait for.
      if (kind === "original") {
        const given = (cause: unknown): Effect.Effect<undefined> => Effect.sync(() => {
          this.log(`versions: no link to ${source} for its Original (${String(cause)}); giving the recording itself`);
          return undefined;
        });
        // Another recording at its path is refused: its bytes are never given as this one's.
        const made = await Effect.runPromise(this.maker.make({ source, kind, progress: 0, generation: this.invalidated.get(source) ?? 0, moves: 0 }, described).pipe(
          Effect.catchTags({ FileFailure: given, ExportFailure: given, Moved: given }),
        ));
        if (!made) return { file: source };
        return { file: await this.deps.cache.handOut(made, versionName(kind, subject, this.deps.language())) };
      }
      // Not ready (or failed before: asked again, it is tried again).
      this.prepare(source, kind);
      return { preparing: true };
    }
    const language = this.deps.language();
    // Each source was saved under what it holds (`screen.mp4`, `system.m4a`…), named now in the app's language.
    const files = kind === "sources"
      ? (await fs.promises.readdir(this.deps.cache.contentPath(entry))).flatMap((from) => {
        const role = from.replace(/\.[^.]+$/, "") as SourceRole;
        return ["screen", "camera", "system", "microphone"].includes(role) ? [{ from, name: sourceFileName(role, recordingTitle(subject.fileName), language) }] : [];
      })
      : undefined;
    return { file: await this.deps.cache.handOut(entry, versionName(kind, subject, language), files) };
  }

  /**
   * What a hand-out needs, without the export worker: the recording's identity, its edit, and whether it is editable.
   * Only the key and the subject's kind depend on it; the description is read when the version is made.
   */
  private describeQuickly(source: string, wait = true): Effect.Effect<Described, FileFailure> {
    return Effect.gen({ self: this }, function* () {
      const { renames } = this;
      const identity = yield* files(() => sourceIdentity(source));
      const loaded = yield* files(() => this.deps.store.load(source, identity));
      const record = loaded.kind === "ok" ? loaded.record : undefined;
      const unknownEdit = loaded.kind === "stale" || loaded.kind === "unreadable";
      let editable = yield* files(() => this.deps.editable(source));
      let plan: ExportPlan | undefined;
      // Boxes that could not be read quickly are asked of the worker, which reads the whole file: taken as plain, an
      // editable recording's Video would be its original, with the camera and every sound.
      // A file the worker cannot read either, or does not answer for in time (held behind a version Low Power Mode holds),
      // is taken as editable, so its Video is prepared or fails instead of being the original.
      // A job waits as long as the worker takes; a hand-out does not. What the worker said of this file, even after a
      // hand-out stopped waiting, is kept for the next one, so a slow file is not asked of it again and again.
      if (editable === "unknown") {
        const known = this.classified.get(identityKey(identity));
        if (known !== undefined) editable = known;
        else {
          const answer = Effect.option(asked(() => this.inspect(source, identity, record, renames)));
          plan = Option.getOrUndefined(yield* wait ? Effect.map(Effect.timeoutOption(answer, INSPECT_WAIT_MS), Option.flatten) : answer);
          editable = plan ? editableOf(plan.editable) : true;
        }
      }
      const subject: VersionSubject = {
        fileName: path.basename(source),
        edited: record !== undefined,
        // The camera and sounds only matter to which versions are offered: the camera as the description says, else
        // assumed until it is read, as Sources are offered to every editable recording.
        ...(editable ? { editable: { camera: typeof editable === "object" ? editable.camera : true, sounds: [] } } : {}),
      };
      return { identity, renames, ...(record ? { record } : {}), subject, ...(unknownEdit ? { unknownEdit: true as const } : {}), ...(plan ? { plan } : {}) };
    });
  }

  /**
   * The worker's plan for the recording, and what it says of whether it is editable, kept against the file's identity.
   * Started for this answer alone, the worker goes again once it answers and nothing is queued or running.
   */
  private inspect(source: string, identity: SourceIdentity, record: EditRecord | undefined, renames: number): Promise<ExportPlan> {
    // One question per file and edit at a time: a Share… asking for each version, and the job a hand-out queued, wait for
    // the same answer instead of queueing theirs on the worker behind it. Not for one asked before a rename, which may be
    // about another file.
    const removed = removedOf(record);
    const ask = `${source}\n${renames}\n${identityKey(identity)}\n${JSON.stringify(removed)}`;
    const pending = this.asking.get(ask);
    if (pending) return pending;
    const answer = this.deps.runner.inspect({ source, removed }).then((plan) => {
      // After a rename or a category's, the file the worker read may be another that took the old name: not kept as its.
      if (this.renames !== renames) return plan;
      const key = identityKey(identity);
      this.classified.delete(key);
      this.classified.set(key, editableOf(plan.editable));
      for (const old of this.classified.keys()) if (this.classified.size > CLASSIFIED_KEPT) this.classified.delete(old);
      return plan;
    }).finally(() => {
      this.asking.delete(ask);
      if (!this.running && !this.queue.length && !this.deps.paused()) this.deps.runner.closeIdle();
    });
    this.asking.set(ask, answer);
    return answer;
  }

  /** Reads the recording's description and plan through the worker, as making a version needs them. */
  private describe(source: string): Effect.Effect<Described, ExportFailure | FileFailure> {
    return Effect.gen({ self: this }, function* () {
      const quick = yield* this.describeQuickly(source, false);
      // A file the quick read could not read was inspected already, for the same edit.
      const plan = quick.plan ?? (yield* asked(() => this.inspect(source, quick.identity, quick.record, quick.renames)));
      // An empty description is still a mark: the recording is editable, and one that cannot be read is not plain.
      const marked = plan.editable !== null && plan.editable !== undefined;
      const description = marked ? parseEditableDescription(plan.editable!) : undefined;
      if (marked && !description) return yield* Effect.fail(new ExportFailure("malformed", "its editable description could not be read"));
      if (!description) {
        const { editable: _none, ...plain } = quick.subject;
        return { ...quick, subject: plain, plan };
      }
      const scene = quick.record?.scene ? fitScene(quick.record.scene, description) : defaultScene(description);
      return {
        ...quick, plan, description, scene,
        subject: { ...quick.subject, editable: { camera: description.camera !== null, sounds: description.sounds, ...(description.mix ? { mix: true as const } : {}) } },
      };
    });
  }

  private pump(): void {
    if (this.running) return;
    const why = this.deps.paused() ?? this.held;
    if (why) return;
    const job = this.queue.shift();
    if (!job) return;
    const run = new CancellableRun();
    this.running = { job, run };
    run.start(this.preparing(job, run).pipe(Effect.ensuring(Effect.sync(() => {
      this.running = undefined;
      // Requeued after a pause, it is still awaited; otherwise those waiting look again.
      if (!this.queue.some((queued) => jobId(queued.source, queued.kind) === jobId(job.source, job.kind))) this.wake(jobId(job.source, job.kind));
      this.redraw();
      if (this.queue.length) this.pump();
      // Nothing left: the worker goes, unless the edit view or anything else keeps it (closeIdle ends only an idle one).
      else if (!this.deps.paused()) this.deps.runner.closeIdle();
    }))));
  }

  /** A failure to write the log never stops the versions. */
  private log(line: string): void {
    try { this.deps.log(line); } catch { /* there is nowhere to say so */ }
  }

  /** The cards' state changed. A failure to draw it is the page's: it is logged, and the next version is made. */
  private redraw(): void {
    try {
      this.deps.changed();
    } catch (cause) {
      this.log(`versions: the cards could not be drawn: ${String(cause)}`);
    }
  }

  /** One version to its end, whatever that is. */
  private preparing(job: Job, run: CancellableRun): Effect.Effect<void> {
    const { moves } = job;
    const ended = (cause: unknown, cancelled = false): Effect.Effect<void> => this.ended(job, run, moves, cause, cancelled);
    // Every expected failure has its line here: one without would not compile.
    const handled: Effect.Effect<void> = this.preparingSteps(job, moves).pipe(Effect.catchTags({
      ExportFailure: (failure) => ended(failure, failure.code === "cancelled"),
      FileFailure: (failure) => ended(failure),
      Moved: (failure) => ended(failure),
      Replaced: (failure) => ended(failure),
    }));
    return Effect.catchCause(handled, (cause) => ended(Cause.squash(cause)));
  }

  private preparingSteps(job: Job, moves: number): Effect.Effect<void, MakingFailure> {
    const started = Date.now();
    return Effect.gen({ self: this }, function* () {
      const described = yield* this.describe(job.source);
      // Its edit follows a renamed recording a moment later: looked for at the path it left, it may read as unedited.
      yield* Effect.promise(() => this.movesSettled());
      if (job.moves !== moves) return yield* new Moved({ message: `the recording moved to ${job.source} while it was looked at` });
      yield* stopIfCancelled;
      if (described.unknownEdit) return yield* Effect.fail(new ExportFailure("unsupported", "its edit cannot be read or was made for another file"));
      // Nothing to make: the version is the recording itself. One it does not offer (a camera-free Video of a recording
      // without a camera) is refused for good, so whoever waits for it hears so.
      if (!offeredVersions(described.subject).includes(job.kind)) return yield* Effect.fail(new ExportFailure("unsupported", `the recording does not offer ${job.kind}`));
      if (!needsMaking(described.subject, job.kind)) return;
      if (this.deps.cache.get(keyOf(described, job.kind))) return;
      yield* this.maker.make(job, described);
      this.log(`versions: prepared the ${job.kind} of ${job.source} in ${Date.now() - started} ms`);
      // A Sound waiting for this Video has come as far as its Video takes it.
      if (job.kind === "video") for (const waiting of this.queue) if (waiting.source === job.source && waiting.kind === "sound") waiting.progress = SOUND_AFTER_VIDEO;
    });
  }

  /** A version that was not made: made again, dropped or failed. `moves`: its recording's as it began. */
  private ended(job: Job, run: CancellableRun, moves: number, cause: unknown, cancelled: boolean): Effect.Effect<void> {
    return Effect.promise(() => this.movesSettled()).pipe(Effect.map(() => {
      // Renamed while it was looked at, or read by its path: made again from where it is now. So is one that failed for
      // another reason after a rename, once for each rename. Paused, it is made again, first, once nothing pauses it.
      if ((run.cancelled || job.moves !== moves) && this.stillWanted(job)) {
        this.queue.unshift({ ...job, progress: 0 });
        return;
      }
      // Its recording was dropped.
      if (run.cancelled || cancelled) return;
      this.failed.add(jobId(job.source, job.kind));
      this.log(`versions: the ${job.kind} of ${job.source} could not be prepared: ${String(cause)}`);
    }));
  }

  /** Whether `job`'s recording has not been deleted, nor left the folder, since it was asked for. */
  private wanted(job: Job): boolean {
    return (this.invalidated.get(job.source) ?? 0) === job.generation;
  }

  /** A paused job is taken up again unless its recording was dropped meanwhile. */
  private stillWanted(job: Job): boolean {
    return this.wanted(job) && fs.existsSync(job.source);
  }
}

/** Whether `kind` of `subject` is a file of its own, made into the cache: not the recording itself, and offered. */
function needsMaking(subject: VersionSubject, kind: VersionKind): boolean {
  if (!offeredVersions(subject).includes(kind)) return false;
  if (kind === "video" && videoIsOriginal(subject)) return false;
  return !(kind === "original" && subject.editable);
}

/** Whether `file` is a recording the Recordings tab lists: directly in the output folder `dir`, or in a folder of it. */
export function inOutputFolder(dir: string, file: string): boolean {
  const folder = path.dirname(path.resolve(file)), root = path.resolve(dir);
  return folder === root || path.dirname(folder) === root;
}
