/**
 * Sharing a recording (plan 100): which file leaves when a card is dragged, and the versions prepared ahead so the drag
 * has its file the moment the pointer goes down (macOS asks for it then).
 *
 * **What leaves.** A drag gives the Video, what the card plays: for a plain recording never edited, the file itself; for
 * an edited or editable one, a file made from the recording and its edit into the cache (version-cache.ts). ⌥-drag gives
 * the Original. Every version is made from the recording and its edit as they are when it is made, keyed by both, so a
 * version never goes stale: an edit makes the next one.
 *
 * **Preparing (D2).** The Video is prepared when the edit view closes and when an editable recording is saved, and on a
 * drag that finds it not ready (D1: the drag waits, the card shows the progress). One version at a time, in the export
 * worker, under the system's background policy. The edit view and quit cancel a running one (`paused`), taken up again
 * from the start once they are over; a recording, a Live preview, a save and the system's heat or Low Power Mode hold it
 * at its next picture instead, where it goes on from (plan 100 step 4, governor.ts, which during a recording follows the
 * recording's health where the Mac's class passed the gate).
 *
 * **Making a version.** A Video that needs no rendering is not rendered: an editable recording with no cut, the camera
 * absent and every sound as recorded is its screen and the sound players play copied without re-encoding. An edited
 * plain recording's Video is 085's remux; an editable one's 087's render. Sound only is the Video's sound copied; the
 * Sources are each track copied (D7); a plain recording's Original is a hard link to it under its outgoing name.
 */
import fs from "node:fs";
import path from "node:path";
import type { Language } from "../../shared/i18n";
import type { CopyTrack, CopyTracksRequest, ExportPlan, ExportRequest } from "../../shared/editing";
import { defaultScene, exportRender, fitScene, parseEditableDescription, VOLUME_INPUTS, volumeStretchesOf, type EditableDescription, type EditScene } from "../../shared/editable";
import { offeredVersions, recordingTitle, sourceFileName, sourceFiles, versionName, videoIsOriginal, type SourceRole, type VersionKind, type VersionSubject } from "../../shared/versions";
import { sourceIdentity, type EditRecord, type LoadedEdit, type SourceIdentity } from "../editing/edit-store";
import { ExportFailure } from "../editing/export-host";
import { versionKey, type CacheEntry, type PendingEntry, type VersionCache } from "./version-cache";

/** What preparing needs of the export worker's supervisor (export-host.ts). */
export interface SharingRunner {
  inspect(request: { source: string; removed: Array<{ from: number; to: number }> }): Promise<ExportPlan>;
  export(request: ExportRequest & { output: string }, progress: (fraction: number) => void): Promise<{ bytes: number }>;
  copyTracks(request: CopyTracksRequest, progress: (fraction: number) => void): Promise<number>;
  cancel(): void;
  closeIdle(): void;
  /** How a version being made runs now (plan 100 step 4): held at its next picture, one picture in the encoder at a time. */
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

/** The least time between two draws a version's progress asks for (2026-11-01: four a second still reads as moving). */
export const PROGRESS_DRAW_MS = 250;

/** `whenReady`'s answer when the version could not be made, as against the recording moving or going away. */
export class VersionFailed extends Error {}

/** Another file is at the recording's path by the time it is linked to. */
class Replaced extends Error {}

/** What a card's Video is doing, for the Recordings tab: preparing (a fraction done) or failed. Absent: ready or not asked. */
/** `since`: when it was first asked for (epoch ms), so Share… can show at once what has been waiting a while. */
export type VideoState = { state: "preparing"; progress: number; since?: number } | { state: "failed" };

/** What a drag or a hand-out gives: a file to drag, or why there is none yet. */
export type HandOut = { file: string } | { preparing: true } | { failed: true };

interface Job {
  /** The recording's path now: it changes as the recording is renamed or moved in the Recordings tab (`moved`). */
  source: string;
  kind: VersionKind;
  progress: number;
  /** The recording's invalidation when it was asked for: one deleted since is not made again. */
  generation: number;
  /** When it was first asked for (epoch ms), kept when a pause makes it again: how long it has been waiting. */
  since?: number;
  /** A Sound whose Video is not made yet: the Video it is making first, with that Video's progress. */
  video?: Job | undefined;
  /** How many times its recording was renamed or moved since it was asked for. */
  moves: number;
  /** The worker reads the recording by its path, which a rename takes from it (`hold` found no link). */
  byPath?: boolean;
}

/**
 * How far a Sound made from its Video is once that Video is made: its own progress shows the Video's up to here and its
 * copy after it, so one bar runs once from empty to full (2026-11-01: it sat at 0% while the Video was made, then
 * started again).
 */
export const SOUND_AFTER_VIDEO = 0.9;

const preparing = (progress: number, since: number | undefined): VideoState =>
  ({ state: "preparing", progress, ...(since === undefined ? {} : { since }) });

/** The recording as a version is made from it: its bytes, its edit, and what it holds. */
interface Described {
  identity: SourceIdentity;
  /** `renames` when it was looked at (`inspect`). */
  renames: number;
  /** An edit is held that cannot be read or was made for another file: what it removed is not known. */
  unknownEdit?: true;
  record?: EditRecord;
  subject: VersionSubject;
  description?: EditableDescription;
  scene?: EditScene;
  plan?: ExportPlan;
}

const jobId = (source: string, kind: VersionKind): string => `${kind}\n${source}`;

/** How long a hand-out waits for the worker to say whether a file it could not read quickly is editable. */
export const INSPECT_WAIT_MS = 5_000;

/** How many of the worker's answers on editability are kept. */
const CLASSIFIED_KEPT = 64;
const identityKey = (identity: SourceIdentity): string => `${identity.size}:${identity.mtimeMs}:${identity.hash}`;

const removedOf = (record: EditRecord | undefined): Array<{ from: number; to: number }> =>
  (record?.removed ?? []).map(([from, to]) => ({ from, to }));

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

/** The edit a version is made from, as its key counts it: the cuts, and an editable recording's scene. */
function editOf(record: EditRecord | undefined): string {
  return record ? JSON.stringify({ removed: record.removed, scene: record.scene ?? null }) : "";
}

/** Every sound as recorded: each input at 100% and no stretch at a volume of its own. */
function soundsAsRecorded(scene: EditScene): boolean {
  return scene.volumes.system === 100 && scene.volumes.microphone === 100 && VOLUME_INPUTS.every((input) => volumeStretchesOf(scene, input).length === 0);
}

/**
 * Whether the picture and sound a version shows are the file's own screen and the sound players play, so it is those
 * two tracks copied: no cut, the camera left out, every sound as recorded, and the played track holding every input
 * (a mix, or one input alone).
 */
function copiable(described: Described, camera: boolean): boolean {
  const { description, scene, record } = described;
  if (!description || !scene || (record?.removed.length ?? 0) > 0 || !soundsAsRecorded(scene)) return false;
  if (camera && description.camera && scene.camera?.shown) return false;
  return description.mix === true || description.sounds.filter((sound) => sound !== "silent").length <= 1;
}

export class Sharing {
  private readonly queue: Job[] = [];
  private running: { job: Job; cancelled: boolean; done: Promise<void> } | undefined;
  /** What the worker said of files the quick read could not read, by identity, the latest last. */
  private readonly classified = new Map<string, boolean | { camera: boolean }>();
  /** The worker's answers still awaited, by file and edit. */
  private readonly asking = new Map<string, Promise<ExportPlan>>();
  /** Why the governor holds versions now (`pace`); none starts meanwhile. */
  private held: string | undefined;
  /** Versions that could not be made, by job, until asked again. */
  private readonly failed = new Set<string>();
  /** Renames and moves in the Recordings tab still under way: drags and listings wait for them (Codex pass 2). */
  private readonly moving = new Set<Promise<unknown>>();
  /** Counts each as it begins and as it ends: the same before and after a look, none came between. */
  private renames = 0;
  /** Bumped when a recording is deleted or leaves: a version made from it meanwhile is not kept (Codex F3). */
  private readonly invalidated = new Map<string, number>();

  constructor(private readonly deps: SharingDeps) {}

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
   * Each version of the recording at `source` being prepared, or that could not be (plan 100 step 3, Share…): absent for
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
   * Share… opened for the recording at `source` (plan 100 step 3): every version it offers that is a file of its own
   * and not made yet is prepared, a clear sign it will be wanted.
   */
  async openShare(source: string): Promise<void> {
    await this.movesSettled();
    const described = await this.describeQuickly(source);
    if (described.unknownEdit) return;
    for (const kind of offeredVersions(described.subject)) {
      if (!needsMaking(described.subject, kind) || kind === "original") continue;
      if (!this.deps.cache.get(this.keyOf(described, kind))) this.prepare(source, kind);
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
    this.deps.changed();
    this.pump();
  }

  /** Whether a version is being made or waits to be: what makes Low Power Mode worth reading (plan 100 step 4). */
  get working(): boolean {
    return this.running !== undefined || this.queue.length > 0;
  }

  /** Settles once nothing is being made and nothing can start now (tests; quit). */
  async idle(): Promise<void> {
    while (this.running) await this.running.done;
  }

  /** Something that paused preparing has ended: the next version starts, if nothing else pauses it. */
  resume(): void {
    this.pump();
  }

  /**
   * The governor's pace (governor.ts, plan 100 step 4): while `held`, the version being made waits at its next picture,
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
    if (!running || running.cancelled) return;
    running.cancelled = true;
    this.deps.log(`versions: pausing the ${running.job.kind} of ${running.job.source} (${why})`);
    this.deps.runner.cancel();
  }

  /** Quit: the version being made is cancelled and its unfinished files removed, within the worker's cancel bound. */
  async shutdown(boundMs = 2000): Promise<void> {
    this.queue.length = 0;
    const running = this.running;
    if (!running) return;
    this.yield("quitting");
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([running.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, boundMs); })]);
    if (timer) clearTimeout(timer);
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
   * Keeps versions only of recordings in the Recordings tab (plan 100): one gone from its path loses them at once, held
   * or not; one still on disk but outside the output folder `dir` (a folder changed, a drive's recording moved out) keeps
   * only those handed out in the last day, which a page may still be reading.
   */
  async sweep(dir: string): Promise<void> {
    await this.movesSettled();
    // Versions made, waiting or being made alike: one made after its recording left would stay (Codex review).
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
      if (job.byPath && !this.running?.cancelled) this.deps.runner.cancel();
    }
    // A Copy or Save waiting for one of its versions ends now: it asked for the file at a path the recording has left,
    // and nothing is ever given from that path again (Codex review: a running job wakes only its id as it ends, and another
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
    // Its card no longer says it is being prepared, and what follows the work hears it ended (Codex F2).
    if (dropped) this.deps.changed();
    for (const id of [...this.failed]) if (id.endsWith(`\n${source}`)) this.failed.delete(id);
    if (this.running?.job.source === source) this.yield("its recording left the folder");
  }

  /**
   * The file `kind` of the recording at `source` leaves as, ready to drag: the recording itself where the version is it,
   * else a link to its cache entry under its outgoing name. One not made yet is prepared (D1) and the answer says so.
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
    const described = await this.describeQuickly(source);
    const { subject } = described;
    // The recording as made: an editable original, or a plain recording never edited, whose Original is its Video.
    if (kind === "original" && (subject.editable || videoIsOriginal(subject))) return { file: source };
    // An edit that cannot be read, or one made for another file at this path, says the recording was edited but not
    // how: nothing made from it can be trusted to leave out what was removed, so only the Original leaves (Codex F1).
    if (described.unknownEdit) return { failed: true };
    if (!offeredVersions(subject).includes(kind)) return { failed: true };
    if (kind === "video" && videoIsOriginal(subject)) return { file: source };
    const entry = this.deps.cache.get(this.keyOf(described, kind));
    if (!entry) {
      // A plain recording's Original is a link, made now: there is nothing to wait for.
      if (kind === "original") {
        const made = await this.make({ source, kind, progress: 0, generation: this.invalidated.get(source) ?? 0, moves: 0 }, described).catch((cause: unknown) => {
          if (cause instanceof Replaced) throw cause;
          this.deps.log(`versions: no link to ${source} for its Original (${String(cause)}); giving the recording itself`);
          return undefined;
        });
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
  private async describeQuickly(source: string, wait = true): Promise<Described> {
    const { renames } = this;
    const identity = await sourceIdentity(source);
    const loaded = await this.deps.store.load(source, identity);
    const record = loaded.kind === "ok" ? loaded.record : undefined;
    const unknownEdit = loaded.kind === "stale" || loaded.kind === "unreadable";
    let editable = await this.deps.editable(source);
    let plan: ExportPlan | undefined;
    // Boxes that could not be read quickly are asked of the worker, which reads the whole file: taken as plain, an
    // editable recording's Video would be its original, with the camera and every sound (council review, 2026-12-03).
    // A file the worker cannot read either, or does not answer for in time (held behind a version Low Power Mode holds),
    // is taken as editable, so its Video is prepared or fails instead of being the original.
    // A job waits as long as the worker takes; a hand-out does not. What the worker said of this file, even after a
    // hand-out stopped waiting, is kept for the next one, so a slow file is not asked of it again and again.
    if (editable === "unknown") {
      const known = this.classified.get(identityKey(identity));
      if (known !== undefined) editable = known;
      else {
        const asked = this.inspect(source, identity, record, renames).catch(() => undefined);
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<undefined>((resolve) => { if (wait) timer = setTimeout(() => resolve(undefined), INSPECT_WAIT_MS); });
        plan = await (wait ? Promise.race([asked, late]) : asked);
        clearTimeout(timer);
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
    const asked = this.deps.runner.inspect({ source, removed }).then((plan) => {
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
    this.asking.set(ask, asked);
    return asked;
  }

  /** Reads the recording's description and plan through the worker, as making a version needs them. */
  private async describe(source: string): Promise<Described> {
    const quick = await this.describeQuickly(source, false);
    // A file the quick read could not read was inspected already, for the same edit.
    const plan = quick.plan ?? await this.inspect(source, quick.identity, quick.record, quick.renames);
    // An empty description is still a mark: the recording is editable, and one that cannot be read is not plain.
    const marked = plan.editable !== null && plan.editable !== undefined;
    const description = marked ? parseEditableDescription(plan.editable!) : undefined;
    if (marked && !description) throw new ExportFailure("malformed", "its editable description could not be read");
    if (!description) {
      const { editable: _none, ...plain } = quick.subject;
      return { ...quick, subject: plain, plan };
    }
    const scene = quick.record?.scene ? fitScene(quick.record.scene, description) : defaultScene(description);
    return {
      ...quick, plan, description, scene,
      subject: { ...quick.subject, editable: { camera: description.camera !== null, sounds: description.sounds, ...(description.mix ? { mix: true as const } : {}) } },
    };
  }

  private keyOf(described: Described, kind: VersionKind): string {
    const { identity, record } = described;
    return versionKey({ size: identity.size, mtimeMs: identity.mtimeMs, hash: identity.hash, edit: editOf(record), kind });
  }

  private pump(): void {
    if (this.running) return;
    const why = this.deps.paused() ?? this.held;
    if (why) return;
    const job = this.queue.shift();
    if (!job) return;
    const running = { job, cancelled: false, done: Promise.resolve() };
    this.running = running;
    running.done = this.run(running).finally(() => {
      if (this.running === running) this.running = undefined;
      // Requeued after a pause, it is still awaited; otherwise those waiting look again.
      if (!this.queue.some((queued) => jobId(queued.source, queued.kind) === jobId(job.source, job.kind))) this.wake(jobId(job.source, job.kind));
      this.deps.changed();
      if (this.queue.length) this.pump();
      // Nothing left: the worker goes, unless the edit view or anything else keeps it (closeIdle ends only an idle one).
      else if (!this.deps.paused()) this.deps.runner.closeIdle();
    });
  }

  private async run(running: { job: Job; cancelled: boolean }): Promise<void> {
    const { job } = running;
    const { moves } = job;
    const started = Date.now();
    try {
      const described = await this.describe(job.source);
      // Its edit follows a renamed recording a moment later: looked for at the path it left, it may read as unedited.
      await this.movesSettled();
      if (job.moves !== moves) throw new Error(`the recording moved to ${job.source} while it was looked at`);
      if (running.cancelled) throw new ExportFailure("cancelled", "paused before it began");
      if (described.unknownEdit) throw new ExportFailure("unsupported", "its edit cannot be read or was made for another file");
      // Nothing to make: the version is the recording itself. One it does not offer (a camera-free Video of a recording
      // without a camera) is refused for good, so whoever waits for it hears so (Codex review).
      if (!offeredVersions(described.subject).includes(job.kind)) throw new ExportFailure("unsupported", `the recording does not offer ${job.kind}`);
      if (!needsMaking(described.subject, job.kind)) return;
      if (this.deps.cache.get(this.keyOf(described, job.kind))) return;
      await this.make(job, described, () => running.cancelled);
      this.deps.log(`versions: prepared the ${job.kind} of ${job.source} in ${Date.now() - started} ms`);
      // A Sound waiting for this Video has come as far as its Video takes it.
      if (job.kind === "video") for (const waiting of this.queue) if (waiting.source === job.source && waiting.kind === "sound") waiting.progress = SOUND_AFTER_VIDEO;
    } catch (cause) {
      // Renamed while it was looked at, or read by its path: made again from where it is now. So is one that failed for
      // another reason after a rename, once for each rename.
      await this.movesSettled();
      if (!running.cancelled && job.moves !== moves && this.stillWanted(job)) {
        this.queue.unshift({ ...job, progress: 0 });
        return;
      }
      const cancelled = running.cancelled || (cause instanceof ExportFailure && cause.code === "cancelled");
      if (cancelled) {
        // Paused, not failed: it is made again, first, once nothing pauses it; a dropped recording's is not.
        if (running.cancelled && this.stillWanted(job)) this.queue.unshift({ ...job, progress: 0 });
        return;
      }
      this.failed.add(jobId(job.source, job.kind));
      this.deps.log(`versions: the ${job.kind} of ${job.source} could not be prepared: ${String(cause)}`);
    }
  }

  /** Whether `job`'s recording has not been deleted, nor left the folder, since it was asked for. */
  private wanted(job: Job): boolean {
    return (this.invalidated.get(job.source) ?? 0) === job.generation;
  }

  /** A paused job is taken up again unless its recording was dropped meanwhile. */
  private stillWanted(job: Job): boolean {
    return this.wanted(job) && fs.existsSync(job.source);
  }

  /**
   * A hard link in `dir` to the recording `described`, which the worker reads instead of the recording's path: it stays
   * that recording however often it is renamed and whatever takes its old name, also when the worker opens it again (a
   * failed render made again in software, Windows). None where it cannot be linked to: on another volume (an external
   * drive), locked in Finder, or no longer there.
   */
  private async hold(source: string, described: Described, dir: string): Promise<string | undefined> {
    const held = path.join(dir, `source${path.extname(source)}`);
    try {
      await this.link(source, held);
    } catch { return undefined; }
    await this.same(held, described);
    return held;
  }

  /** Rejects unless the link made from the recording's path is to the recording `described`. */
  private async same(link: string, described: Described): Promise<void> {
    if (identityKey(await sourceIdentity(link)) !== identityKey(described.identity)) throw new Replaced(`another file is at ${described.identity.path} now`);
  }

  private link(from: string, to: string): Promise<void> {
    return (this.deps.link ?? ((source, target) => fs.promises.link(source, target)))(from, to);
  }

  /** Makes `job`'s version into a new cache entry. */
  private async make(job: Job, described: Described, cancelled: () => boolean = () => false): Promise<CacheEntry> {
    const { source, kind, moves } = job;
    const cache = this.deps.cache;
    const pending = await cache.begin(this.keyOf(described, kind));
    // Where the recording is linked to, a folder of its own: a link that cannot be removed never stays in the entry.
    let holding: PendingEntry | undefined;
    let lastShown = 0, lastDrawn = -Infinity;
    const progress = (fraction: number): void => {
      // Forward only, except back to the start: the engine starts a failed render again in software (Windows).
      const restarted = fraction === 0 && lastShown > 0;
      if (!restarted && fraction - lastShown < 0.01) return;
      lastShown = fraction;
      job.progress = fraction;
      // Settings draws again at most every PROGRESS_DRAW_MS (2026-11-01): each draw builds and sends the whole view and
      // the page renders it, which a short recording's hundred steps in a few seconds turned into a stutter. Its state
      // reads the latest progress whenever anything else draws, and its end and a start again draw at once.
      const now = performance.now();
      if (!restarted && now - lastDrawn < PROGRESS_DRAW_MS) return;
      lastDrawn = now;
      this.deps.changed();
    };
    let held: string | undefined;
    /** By its path, it is the recording described only while that stays there. */
    const stayed = async (): Promise<void> => {
      await this.movesSettled();
      if (job.moves !== moves) throw new Error(`the recording moved to ${job.source} while it was read by its path`);
    };
    const reading = async (work: (from: string) => Promise<unknown>): Promise<void> => {
      if (held) { await work(held); return; }
      job.byPath = true;
      try {
        await work(job.source);
        await stayed();
      } finally { job.byPath = false; }
    };
    try {
      if (kind !== "original") {
        holding = await cache.begin(pending.key);
        held = await this.hold(source, described, holding.dir);
        if (!held) await stayed();
        if (cancelled()) throw new ExportFailure("cancelled", "paused before it began");
      }
      let content: string;
      switch (kind) {
        case "video": case "screenOnly": {
          content = "content.mp4";
          const output = path.join(pending.dir, content);
          await reading((from) => this.picture(from, described, kind === "video", output, progress));
          break;
        }
        case "sound": {
          content = "content.m4a";
          const output = path.join(pending.dir, content);
          // The Video's sound: the recording's own where the Video's sound is it, else the Video made first. Unless the
          // Video is the recording itself, the Sound's progress has followed its Video's this far (versionStates), so its
          // copy takes the rest.
          const copying = videoIsOriginal(described.subject) ? progress
            : (fraction: number): void => progress(SOUND_AFTER_VIDEO + (1 - SOUND_AFTER_VIDEO) * fraction);
          if (!videoIsOriginal(described.subject)) job.progress = SOUND_AFTER_VIDEO;
          if (videoIsOriginal(described.subject) || copiable(described, false)) {
            await reading((from) => this.deps.runner.copyTracks({ source: from, tracks: ["sound0"], output, background: true }, copying));
          } else {
            let video = cache.get(this.keyOf(described, "video"));
            if (!video) {
              const making: Job = { source: job.source, kind: "video", progress: 0, generation: job.generation, moves: 0 };
              job.video = making;
              this.deps.changed();
              try { video = await this.make(making, described, cancelled); } finally { job.video = undefined; }
            }
            if (cancelled()) throw new ExportFailure("cancelled", "paused");
            await this.deps.runner.copyTracks({ source: cache.contentPath(video), tracks: ["sound0"], output, background: true }, copying);
          }
          break;
        }
        case "original": {
          content = `content${path.extname(source) || ".mp4"}`;
          await this.link(source, path.join(pending.dir, content));
          await this.same(path.join(pending.dir, content), described);
          break;
        }
        case "sources": {
          content = "sources";
          const dir = path.join(pending.dir, content);
          await fs.promises.mkdir(dir);
          for (const file of sourceFiles(described.subject)) {
            if (cancelled()) throw new ExportFailure("cancelled", "paused");
            const output = path.join(dir, `${file.role}${trackExtension(file.track)}`);
            await reading((from) => this.deps.runner.copyTracks({ source: from, tracks: [file.track], output, background: true }, () => undefined));
          }
          break;
        }
      }
      if (cancelled()) throw new ExportFailure("cancelled", "paused");
      const entry = await cache.commit(pending, { source: job.source, kind, content });
      // Deleted while it was being put into place: what was made from it goes with it.
      if (!this.wanted(job)) {
        await cache.remove(entry.key, "its recording was deleted while it was made");
        throw new ExportFailure("cancelled", "its recording was deleted");
      }
      return entry;
    } catch (cause) {
      await cache.abandon(pending);
      throw cause;
    } finally { if (holding) await cache.abandon(holding); }
  }

  /**
   * The Video (with the camera where the edit shows it) or the Video without the camera, into `output`: the two tracks
   * copied where nothing changes them, else the edited plain recording's remux or the editable one's render.
   */
  private async picture(source: string, described: Described, withCamera: boolean, output: string, progress: (fraction: number) => void): Promise<void> {
    const removed = (described.record?.removed ?? []).map(([from, to]) => ({ from, to }));
    const { description, scene } = described;
    if (!description || !scene) {
      if (!withCamera) throw new ExportFailure("unsupported", "a plain recording's camera is part of its picture");
      await this.deps.runner.export({ source, output, removed, background: true }, progress);
      return;
    }
    const shown: EditScene = withCamera || !scene.camera ? scene : { ...scene, camera: { ...scene.camera, shown: false } };
    if (copiable({ ...described, scene: shown }, true)) {
      const tracks: CopyTrack[] = ["screen", "sound0"];
      await this.deps.runner.copyTracks({ source, tracks, output, background: true }, progress);
      return;
    }
    await this.deps.runner.export({ source, output, removed, render: exportRender(description, shown), background: true }, progress);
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

/** A copied track's extension: a picture's `.mp4`, a sound's `.m4a`. */
function trackExtension(track: CopyTrack): string {
  return track === "screen" || track === "camera" ? ".mp4" : ".m4a";
}
