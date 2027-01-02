/**
 * Work that can be cancelled and is always cleaned up, written with Effect. It runs uninterruptible: a cancel stops it
 * only where it says so, between steps (`stopIfCancelled`) and where it waits for the export worker
 * (editing/worker-step.ts), so a file operation is never left half done.
 */
import { Effect, Fiber } from "effect";

/** Something failed outside the worker: a file, its folder or a journal. `code` is the system's, or the thrower's own. */
export class FileFailure extends Error {
  readonly _tag = "FileFailure";
  readonly code: string | undefined;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.code = (cause as NodeJS.ErrnoException | undefined)?.code;
  }
}

/** File work, done to its end, whose failure is expected and has to be answered. */
export function files<A>(work: () => Promise<A>): Effect.Effect<A, FileFailure> {
  return Effect.tryPromise({ try: work, catch: (cause) => new FileFailure(cause) });
}

/** A point between two steps where cancelled work stops. */
export const stopIfCancelled: Effect.Effect<void> = Effect.interruptible(Effect.void);

/** One piece of such work, from the moment its place is taken until its clean-up is done. */
export class CancellableRun {
  private asked = false;
  private fiber: Fiber.Fiber<void> | undefined;

  get cancelled(): boolean {
    return this.asked;
  }

  /**
   * Runs `work`, which handles every way it can end: a cancel reaches it only where it lets one in. Its first steps run
   * before this returns, so the fiber is known to a cancel, and hears of an earlier one, before any of them.
   */
  start(work: Effect.Effect<void>): void {
    Effect.runFork(Effect.uninterruptible(Effect.withFiber<void>((fiber) => {
      this.fiber = fiber as Fiber.Fiber<void>;
      if (this.asked) fiber.interruptUnsafe();
      return work;
    })));
  }

  cancel(): void {
    this.asked = true;
    this.fiber?.interruptUnsafe();
  }

  /**
   * Settles when the work has ended, clean-up included, or after `boundMs`: a volume that stops answering is not waited
   * for longer.
   */
  ended(boundMs?: number): Promise<void> {
    if (!this.fiber) return Promise.resolve();
    const end = Effect.asVoid(Fiber.await(this.fiber));
    return Effect.runPromise(boundMs === undefined ? end : Effect.asVoid(Effect.timeoutOption(end, boundMs)));
  }
}
