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

/** The recording left the path it was asked for at: another may come there, which is never given in its place. */
export class MovedAway extends Data.TaggedError("MovedAway")<{ readonly message: string }> {}

interface Waiting {
  readonly source: string;
  readonly kind: VersionKind;
  /** Done when the version's making ends, however it ends, or its recording moves; a new one for each look. */
  ended: Deferred.Deferred<void>;
  movedTo?: string;
}

export class VersionWaits {
  private readonly waiting = new Set<Waiting>();

  /** The file `look` gives once it gives one: it is asked again each time the version's making ends. `failed`: it ended so. */
  wait<E>(source: string, kind: VersionKind, look: Effect.Effect<HandOut, E>, failed: () => boolean): Effect.Effect<string, E | VersionFailed | MovedAway> {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const waiting: Waiting = { source, kind, ended: Deferred.makeUnsafe() };
        this.waiting.add(waiting);
        return waiting;
      }),
      (waiting) => Effect.gen(function* () {
        const stayed = Effect.suspend(() => (waiting.movedTo === undefined ? Effect.void
          : Effect.fail(new MovedAway({ message: `the recording moved from ${source} to ${waiting.movedTo}` }))));
        const couldNot = Effect.suspend(() => Effect.fail(new VersionFailed(`the ${kind} of ${source} could not be made`)));
        for (;;) {
          // Before the look: a version that ends while it looks is looked for again.
          const ended = waiting.ended = Deferred.makeUnsafe<void>();
          const given = yield* look;
          yield* stayed;
          if ("file" in given) return given.file;
          if ("failed" in given) return yield* couldNot;
          yield* Deferred.await(ended);
          yield* stayed;
          if (failed()) return yield* couldNot;
        }
      }),
      (waiting) => Effect.sync(() => { this.waiting.delete(waiting); }),
    );
  }

  /** The making of a version ended, however it ended: whoever waits for it looks again. */
  ended(source: string, kind: VersionKind): void {
    for (const waiting of this.waiting) if (waiting.source === source && waiting.kind === kind) Deferred.doneUnsafe(waiting.ended, Effect.void);
  }

  /**
   * The recording at `from` moved: whoever waits for one of its versions hears so now, since nothing is ever given from
   * that path again. Asked again, it is the recording at its new path.
   */
  moved(from: string, to: string): void {
    for (const waiting of this.waiting) {
      if (waiting.source !== from) continue;
      waiting.movedTo = to;
      Deferred.doneUnsafe(waiting.ended, Effect.void);
    }
  }
}
