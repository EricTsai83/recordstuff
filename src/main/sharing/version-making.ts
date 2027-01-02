/**
 * Making a version of a recording (sharing.ts says which, and when) into a new entry of the cache. Written with Effect:
 * every folder it makes is a scoped resource, so one that fails or is cancelled leaves nothing in the cache. A cancel
 * stops it while it waits for the export worker and between steps; an entry already put into place is kept.
 *
 * A Video that needs no rendering is not rendered: an editable recording with no cut, the camera absent and every sound
 * as recorded is its screen and the sound players play, copied without re-encoding. An edited plain recording's Video is
 * its kept parts joined, as its export is; an editable one's is rendered. Sound only is the Video's sound copied; the
 * Sources are each track copied; a plain recording's Original is a hard link to it under its outgoing name.
 */
import fs from "node:fs";
import path from "node:path";
import { Data, Effect, Exit, type Scope } from "effect";
import type { CopyTrack, CopyTracksRequest, ExportPlan, ExportRequest } from "../../shared/editing";
import { exportRender, VOLUME_INPUTS, volumeStretchesOf, type EditableDescription, type EditScene } from "../../shared/editable";
import { sourceFiles, videoIsOriginal, type VersionKind, type VersionSubject } from "../../shared/versions";
import { sourceIdentity, type EditRecord, type SourceIdentity } from "../editing/edit-store";
import { ExportFailure } from "../editing/export-host";
import { workerStep } from "../editing/worker-step";
import { files, stopIfCancelled, type FileFailure } from "../lib/cancellable";
import { versionKey, type CacheEntry, type PendingEntry, type VersionCache } from "./version-cache";

/** The least time between two draws a version's progress asks for (2026-11-01: four a second still reads as moving). */
const PROGRESS_DRAW_MS = 250;

/**
 * How far a Sound made from its Video is once that Video is made: its own progress shows the Video's up to here and its
 * copy after it, so one bar runs once from empty to full (2026-11-01: it sat at 0% while the Video was made, then
 * started again).
 */
export const SOUND_AFTER_VIDEO = 0.9;

/** One version asked for. */
export interface Job {
  /** The recording's path now: it changes as the recording is renamed or moved in the Recordings tab. */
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
  /** The worker reads the recording by its path, which a rename takes from it: it could not be linked to. */
  byPath?: boolean;
}

/** The recording as a version is made from it: its bytes, its edit, and what it holds. */
export interface Described {
  identity: SourceIdentity;
  /** How many renames had begun or ended when it was looked at. */
  renames: number;
  /** An edit is held that cannot be read or was made for another file: what it removed is not known. */
  unknownEdit?: true;
  record?: EditRecord;
  subject: VersionSubject;
  description?: EditableDescription;
  scene?: EditScene;
  plan?: ExportPlan;
}

/** The recording moved while it was looked at, or while it was read by its path: what was read may be another's. */
export class Moved extends Data.TaggedError("Moved")<{ readonly message: string }> {}

/** Another file is at the recording's path by the time it is linked to. */
export class Replaced extends Data.TaggedError("Replaced")<{ readonly message: string }> {}

export type MakingFailure = ExportFailure | FileFailure | Moved | Replaced;

/** What making a version asks of the export worker's supervisor. */
export interface MakingRunner {
  export(request: ExportRequest & { output: string }, progress: (fraction: number) => void): Promise<{ bytes: number }>;
  copyTracks(request: CopyTracksRequest, progress: (fraction: number) => void): Promise<number>;
  cancel(): void;
}

export interface VersionMakerDeps {
  cache: VersionCache;
  runner: MakingRunner;
  link(from: string, to: string): Promise<void>;
  /** Settles once no rename or move in the Recordings tab is under way. */
  movesSettled(): Promise<void>;
  /** Whether the job's recording has not been deleted, nor left the folder, since it was asked for. */
  wanted(job: Job): boolean;
  /** The job's progress is to be drawn. */
  changed(): void;
}

/** The edit a version is made from, as its key counts it: the cuts, and an editable recording's scene. */
function editOf(record: EditRecord | undefined): string {
  return record ? JSON.stringify({ removed: record.removed, scene: record.scene ?? null }) : "";
}

/** The key of `kind` made from the recording as `described`. */
export function keyOf(described: Described, kind: VersionKind): string {
  const { identity, record } = described;
  return versionKey({ size: identity.size, mtimeMs: identity.mtimeMs, hash: identity.hash, edit: editOf(record), kind });
}

export const identityKey = (identity: SourceIdentity): string => `${identity.size}:${identity.mtimeMs}:${identity.hash}`;

export const removedOf = (record: EditRecord | undefined): Array<{ from: number; to: number }> =>
  (record?.removed ?? []).map(([from, to]) => ({ from, to }));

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

/** A copied track's extension: a picture's `.mp4`, a sound's `.m4a`. */
function trackExtension(track: CopyTrack): string {
  return track === "screen" || track === "camera" ? ".mp4" : ".m4a";
}

/** Runs `work` with the path the worker reads the recording from. */
type Reading = <A>(work: (from: string) => Effect.Effect<A, MakingFailure>) => Effect.Effect<A, MakingFailure>;

export class VersionMaker {
  constructor(private readonly deps: VersionMakerDeps) {}

  /** Makes `job`'s version into a new cache entry. */
  make(job: Job, described: Described): Effect.Effect<CacheEntry, MakingFailure> {
    const { cache } = this.deps;
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      const pending = yield* this.folder(keyOf(described, job.kind), (exit) => Exit.isSuccess(exit));
      const content = job.kind === "original" ? yield* this.original(job.source, described, pending.dir) : yield* this.made(job, described, pending.dir);
      yield* stopIfCancelled;
      const entry = yield* files(() => cache.commit(pending, { source: job.source, kind: job.kind, content }));
      // Deleted while it was being put into place: what was made from it goes with it.
      if (!this.deps.wanted(job)) {
        yield* files(() => cache.remove(entry.key, "its recording was deleted while it was made"));
        return yield* Effect.fail(new ExportFailure("cancelled", "its recording was deleted"));
      }
      return entry;
    }));
  }

  /** A folder of the cache to work on the entry `key` in, gone with the scope unless it was put into place by then. */
  private folder(key: string, placed: (exit: Exit.Exit<unknown, unknown>) => boolean = () => false): Effect.Effect<PendingEntry, FileFailure, Scope.Scope> {
    const { cache } = this.deps;
    return Effect.acquireRelease(files(() => cache.begin(key)), (pending, exit) => (placed(exit) ? Effect.void : Effect.promise(() => cache.abandon(pending))));
  }

  /** The plain recording itself, linked into `dir`. */
  private original(source: string, described: Described, dir: string): Effect.Effect<string, MakingFailure> {
    const content = `content${path.extname(source) || ".mp4"}`, link = path.join(dir, content);
    return files(() => this.deps.link(source, link)).pipe(Effect.andThen(this.same(link, described)), Effect.as(content));
  }

  /** What the worker makes of the recording, into `dir`; the name of the file or folder it is. */
  private made(job: Job, described: Described, dir: string): Effect.Effect<string, MakingFailure, Scope.Scope> {
    return Effect.gen({ self: this }, function* () {
      const reading = yield* this.reading(job, described);
      yield* stopIfCancelled;
      const progress = this.progressOf(job);
      switch (job.kind) {
        case "sound": {
          yield* this.sound(job, described, reading, path.join(dir, "content.m4a"), progress);
          return "content.m4a";
        }
        case "sources": {
          const folder = path.join(dir, "sources");
          yield* files(() => fs.promises.mkdir(folder));
          for (const file of sourceFiles(described.subject)) {
            yield* stopIfCancelled;
            yield* reading((from) => this.copied(from, [file.track], path.join(folder, `${file.role}${trackExtension(file.track)}`), () => undefined));
          }
          return "sources";
        }
        default: {
          yield* reading((from) => this.picture(from, described, job.kind === "video", path.join(dir, "content.mp4"), progress));
          return "content.mp4";
        }
      }
    });
  }

  /**
   * How the worker reads the recording: through a hard link to it, which stays that recording however often it is
   * renamed and whatever takes its old name, also when the worker opens it again (a failed render made again in software,
   * Windows). Where it cannot be linked to (on another volume, locked in Finder, or no longer there) by its path, and what
   * was read counts only if the recording stayed there.
   */
  private reading(job: Job, described: Described): Effect.Effect<Reading, MakingFailure, Scope.Scope> {
    return Effect.gen({ self: this }, function* () {
      const { source, moves } = job;
      // A folder of its own: a link that cannot be removed never stays in the entry.
      const folder = yield* this.folder(keyOf(described, job.kind));
      const held = path.join(folder.dir, `source${path.extname(source)}`);
      const linked = yield* files(() => this.deps.link(source, held)).pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
      if (linked) {
        yield* this.same(held, described);
        const fromLink: Reading = (work) => work(held);
        return fromLink;
      }
      const stayed = Effect.promise(() => this.deps.movesSettled()).pipe(Effect.andThen(Effect.suspend(() => (job.moves === moves ? Effect.void
        : Effect.fail(new Moved({ message: `the recording moved to ${job.source} while it was read by its path` }))))));
      yield* stayed;
      const byPath: Reading = (work) => Effect.suspend(() => {
        job.byPath = true;
        return work(job.source);
      }).pipe(Effect.tap(stayed), Effect.ensuring(Effect.sync(() => { job.byPath = false; })));
      return byPath;
    });
  }

  /** Fails unless the link made from the recording's path is to the recording `described`. */
  private same(link: string, described: Described): Effect.Effect<void, FileFailure | Replaced> {
    return Effect.flatMap(files(() => sourceIdentity(link)), (identity) => (identityKey(identity) === identityKey(described.identity) ? Effect.void
      : Effect.fail(new Replaced({ message: `another file is at ${described.identity.path} now` }))));
  }

  /**
   * The Video's sound into `output`: the recording's own where the Video's sound is it, else the Video made first. Unless
   * the Video is the recording itself, the Sound's progress has followed its Video's this far, so its copy takes the rest.
   */
  private sound(job: Job, described: Described, reading: Reading, output: string, progress: (fraction: number) => void): Effect.Effect<void, MakingFailure> {
    const { cache } = this.deps;
    return Effect.gen({ self: this }, function* () {
      const own = videoIsOriginal(described.subject);
      const copying = own ? progress : (fraction: number): void => progress(SOUND_AFTER_VIDEO + (1 - SOUND_AFTER_VIDEO) * fraction);
      if (!own) job.progress = SOUND_AFTER_VIDEO;
      if (own || copiable(described, false)) {
        yield* reading((from) => this.copied(from, ["sound0"], output, copying));
        return;
      }
      let video = cache.get(keyOf(described, "video"));
      if (!video) {
        const making: Job = { source: job.source, kind: "video", progress: 0, generation: job.generation, moves: 0 };
        job.video = making;
        this.deps.changed();
        video = yield* this.make(making, described).pipe(Effect.ensuring(Effect.sync(() => { job.video = undefined; })));
      }
      yield* stopIfCancelled;
      yield* this.copied(cache.contentPath(video), ["sound0"], output, copying);
    });
  }

  /**
   * The Video (with the camera where the edit shows it) or the Video without the camera, into `output`: the two tracks
   * copied where nothing changes them, else the edited plain recording's remux or the editable one's render.
   */
  private picture(source: string, described: Described, withCamera: boolean, output: string, progress: (fraction: number) => void): Effect.Effect<void, MakingFailure> {
    const removed = removedOf(described.record);
    const { description, scene } = described;
    if (!description || !scene) {
      if (!withCamera) return Effect.fail(new ExportFailure("unsupported", "a plain recording's camera is part of its picture"));
      return this.exported({ source, output, removed, background: true }, progress);
    }
    const shown: EditScene = withCamera || !scene.camera ? scene : { ...scene, camera: { ...scene.camera, shown: false } };
    if (copiable({ ...described, scene: shown }, true)) return this.copied(source, ["screen", "sound0"], output, progress);
    return this.exported({ source, output, removed, render: exportRender(description, shown), background: true }, progress);
  }

  private exported(request: ExportRequest & { output: string }, progress: (fraction: number) => void): Effect.Effect<void, MakingFailure> {
    const { runner } = this.deps;
    return Effect.asVoid(workerStep(() => runner.export(request, progress), () => runner.cancel()));
  }

  private copied(source: string, tracks: CopyTrack[], output: string, progress: (fraction: number) => void): Effect.Effect<void, MakingFailure> {
    const { runner } = this.deps;
    return Effect.asVoid(workerStep(() => runner.copyTracks({ source, tracks, output, background: true }, progress), () => runner.cancel()));
  }

  /** Keeps `job`'s progress as the worker says it, and asks for a draw when it is worth one. */
  private progressOf(job: Job): (fraction: number) => void {
    let lastShown = 0, lastDrawn = -Infinity;
    return (fraction) => {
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
  }
}
