/**
 * Waiting for a version (`Sharing.whenReady`): a Copy, a Save to… or the notification that a recording is saved asks for
 * a file that may still be made. Written with Effect: whoever waits is known from before the first look until the wait is
 * over, so an end or a move that comes while it looks is heard too, and nothing is remembered once nobody waits.
 */
import { Data, Deferred, Effect } from "effect";
import type { VersionKind } from "../../shared/versions";

/** What a drag or a hand-out gives: a file to drag, or why there is none yet. */
export type HandOut = { file: string } | { preparing: true } | { failed: true };

/** `whenReady`'s answer when the version could not be made, as against the recording moving or going away. */
export class VersionFailed extends Error {
  readonly _tag = "VersionFailed";
}

/** The recording left the path it was asked for at, or was deleted: another may come there, never given in its place. */
export class RecordingLeft extends Data.TaggedError("RecordingLeft")<{ readonly message: string }> {}

interface Waiting {
  readonly source: string;
  readonly kind: VersionKind;
  /** Done when the version's making ends, however it ends, or its recording leaves; a new one for each look. */
  ended: Deferred.Deferred<void>;
  /** The making failed since this was asked for: it is not tried again for it. */
  failed: boolean;
  /** Where its recording went, once it left. */
  left?: string;
}

export class VersionWaits {
  private readonly waiting = new Set<Waiting>();

  /** The recordings someone waits for. */
  sources(): string[] {
    return [...this.waiting].map(({ source }) => source);
  }

  /**
   * The file `look` gives once it gives one: it looks again each time the version's making ends, until that fails. `look`
   * is told whether the wait is over already (it failed since this was asked for, or its recording left), so as not to
   * have it made.
   */
  wait<E>(source: string, kind: VersionKind, look: (over: () => boolean) => Effect.Effect<HandOut, E>): Effect.Effect<string, E | VersionFailed | RecordingLeft> {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const waiting: Waiting = { source, kind, ended: Deferred.makeUnsafe(), failed: false };
        this.waiting.add(waiting);
        return waiting;
      }),
      (waiting) => Effect.gen(function* () {
        const stayed = Effect.suspend(() => (waiting.left === undefined ? Effect.void
          : Effect.fail(new RecordingLeft({ message: `the recording ${waiting.left}` }))));
        for (;;) {
          // Before the look: a version that ends while it looks is heard.
          const ended = waiting.ended = Deferred.makeUnsafe<void>();
          const given = yield* look(() => waiting.failed || waiting.left !== undefined);
          yield* stayed;
          if ("file" in given) return given.file;
          if ("preparing" in given) {
            yield* Deferred.await(ended);
            yield* stayed;
          }
          if ("failed" in given || waiting.failed) return yield* Effect.fail(new VersionFailed(`the ${kind} of ${source} could not be made`));
        }
      }),
      (waiting) => Effect.sync(() => { this.waiting.delete(waiting); }),
    );
  }

  /** The making of a version ended: whoever waits for it looks again, or hears that it failed. */
  ended(source: string, kind: VersionKind, failed: boolean): void {
    for (const waiting of this.waiting) {
      if (waiting.source !== source || waiting.kind !== kind) continue;
      waiting.failed ||= failed;
      Deferred.doneUnsafe(waiting.ended, Effect.void);
    }
  }

  /**
   * The recording at `from` moved: whoever waits for one of its versions hears so now, since nothing is ever given from
   * that path again. Asked again, it is the recording at its new path.
   */
  moved(from: string, to: string): void {
    this.left(from, `moved from ${from} to ${to}`);
  }

  /** The recording at `source` was deleted: whoever waits for one of its versions hears so now. */
  deleted(source: string): void {
    this.left(source, `at ${source} was deleted`);
  }

  private left(source: string, how: string): void {
    for (const waiting of this.waiting) {
      if (waiting.source !== source) continue;
      waiting.left = how;
      Deferred.doneUnsafe(waiting.ended, Effect.void);
    }
  }
}
