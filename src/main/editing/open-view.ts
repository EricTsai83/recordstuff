/**
 * One open edit view: what it holds, and everything it is doing. Written with Effect: its work (reading the recording,
 * copying its preview tracks, saving its edit, the folder dialog) runs through `run`, and closing the view ends all of
 * it where it waits, so nothing asks afterwards whether the view is still there. Only what must not stop half way says
 * so (`Effect.uninterruptible`): a request at the worker, which is answered first, and an edit being written.
 */
import { Cause, Effect, type Fiber, type Scope } from "effect";
import type { EditorExport, EditorView, ExportPlan, PreviewTrack } from "../../shared/editing";
import type { EditableDescription } from "../../shared/editable";
import { SerialQueue } from "../lib/serial-queue";
import type { EditRecord, SourceIdentity } from "./edit-store";

export class OpenView {
  state: EditorView["state"] = "loading";
  reason?: string;
  identity?: SourceIdentity;
  /** The saved edit, or a stale one kept as found. */
  record?: EditRecord;
  plan?: ExportPlan;
  saveFailure?: string;
  export: EditorExport = { phase: "idle" };
  /** Save a copy…'s folder when the person changed it; the recording's own otherwise. */
  copyFolder?: string;
  /** An editable recording's description, and its preview tracks once copied. */
  editable?: { description: EditableDescription; preview: Partial<Record<PreviewTrack, string>> };
  /** Its saves, one at a time in the order asked for. */
  readonly saves = new SerialQueue();
  private readonly working = new Set<Fiber.Fiber<void>>();
  private over = false;

  constructor(
    /** Counts the views opened: its preview's addresses and files carry it, so an earlier view's are never taken for its own. */
    readonly number: number,
    readonly id: string,
    readonly path: string,
    readonly name: string,
  ) {}

  /** Only for work that goes on through a close: an edit being written. Anything else has ended by then. */
  get closed(): boolean {
    return this.over;
  }

  /**
   * Runs `work` while the view is open, what it acquires released as it ends. It may `answer` before its end; ended
   * without an answer, by a close or by itself, the answer is `otherwise`.
   */
  run<A>(work: (answer: (value: A) => void) => Effect.Effect<void, never, Scope.Scope>, otherwise: A): Promise<A> {
    if (this.over) return Promise.resolve(otherwise);
    return new Promise((resolve, reject) => {
      const fiber = Effect.runFork(Effect.suspend(() => work(resolve)).pipe(
        Effect.scoped,
        Effect.catchCause((cause) => Effect.sync(() => { if (!Cause.hasInterruptsOnly(cause)) reject(Cause.squash(cause)); })),
        Effect.ensuring(Effect.sync(() => resolve(otherwise))),
      ));
      this.working.add(fiber);
      fiber.addObserver(() => this.working.delete(fiber));
    });
  }

  /** Ends the view: none of its work takes another step, and what it held on disk goes. */
  close(): void {
    this.over = true;
    for (const fiber of [...this.working]) fiber.interruptUnsafe();
  }
}
