/** Asking the export worker (export-host.ts) from work written with Effect. */
import { Effect } from "effect";
import { FileFailure, stopIfCancelled } from "../lib/cancellable";
import { ExportFailure } from "./export-host";

const noop = (): void => undefined;

/** An answer of the worker's. Left to itself a request is never given up, so its caller says what an interrupt does to it. */
export function asked<A>(ask: () => Promise<A>): Effect.Effect<A, ExportFailure | FileFailure> {
  return Effect.tryPromise({ try: ask, catch: (cause) => (cause instanceof ExportFailure ? cause : new FileFailure(cause)) });
}

/**
 * Asks the worker and waits for its answer, unless cancelled already. A cancel asks it to stop (`cancel`), and the work
 * goes on to its clean-up only once the worker has answered: until then it may still be writing the file. Asking and
 * being ready for a cancel are one step, so one that arrives while the worker is asked finds it asked.
 */
export function workerStep<A>(ask: () => Promise<A>, cancel: () => void): Effect.Effect<A, ExportFailure | FileFailure> {
  return Effect.uninterruptible(Effect.andThen(stopIfCancelled, Effect.suspend(() => {
    const answer = ask();
    return Effect.interruptible(asked(() => answer)).pipe(
      Effect.onInterrupt(() => Effect.ensuring(Effect.sync(cancel), Effect.promise(() => answer.then(noop, noop)))),
    );
  })));
}
