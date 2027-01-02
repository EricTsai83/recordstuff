/**
 * Supervises the export worker (export-process.ts) as the capture host is supervised: a `utilityProcess` of its own,
 * forked when the edit view first needs it and ended when the view closes with nothing running, every message it sends
 * checked before use, a crash seen as its exit and a hang as two missed pongs while a request is in flight. A
 * cancelled export that has not ended within `CANCEL_BOUND_MS` is ended with its process, so cancel and quit are
 * bounded however the engine is doing; main then removes the export's unfinished file.
 *
 * Written with Effect. A worker's life is one scoped effect (`live`): however the worker ends, its scope ends the
 * process, the wait for it to be ready and the pings. Each request is an effect of its own (`ask`) that ends with the
 * first of its answer, the worker's end and its own cancel. Callers outside see promises and plain methods.
 */
import { utilityProcess, type UtilityProcess } from "electron";
import { Deferred, Effect, RcRef } from "effect";
import { isExportHostMessage, type ExportFailureCode, type ExportHostMessage, type ExportMainMessage, type ExportPlan, type ExportRequest, type ExportResult, type ExtractTrack, type CopyTracksRequest } from "../../shared/editing";
import { pipeLines } from "../lib/pipe-lines";

/** A failed inspection or export: the engine's code, or the worker's own. */
export class ExportFailure extends Error {
  readonly _tag = "ExportFailure";
  constructor(readonly code: ExportFailureCode, readonly detail: string) {
    super(`${code}: ${detail}`);
  }
}

export interface ExportHostOptions {
  /** The built export-process.js. */
  entryPath: string;
  /** The engine's `.node` file, outside the asar archive. */
  addonPath: string;
  log?: (message: string) => void;
  /** Forks the worker; tests pass a fake. */
  fork?: (entryPath: string, args: string[]) => UtilityProcess;
  readyTimeoutMs?: number;
  pingIntervalMs?: number;
  cancelBoundMs?: number;
}

/** How long a cancelled export may take to end before its process is ended. */
export const CANCEL_BOUND_MS = 1000;

/** What the worker sends back for a request it served; `copied` answers the export benchmark alone, so here it is a wrong answer. */
type Answer = Extract<ExportHostMessage, { type: "inspected" | "exported" | "extracted" | "copied" }>;

/** A request from when it is asked until it has ended, the worker's start included. */
interface Pending {
  kind: "inspect" | "export" | "extract" | "tracks";
  /** Posted to the worker; until then it waits for the worker to be ready, and a cancel ends it there. */
  sent: boolean;
  readonly answer: Deferred.Deferred<Answer, ExportFailure>;
  readonly cancelled: Deferred.Deferred<void>;
  readonly progress: ((fraction: number) => void) | undefined;
}

/** A forked worker, until `ended`. */
interface Worker {
  readonly ready: Deferred.Deferred<void>;
  /** Fails with the reason as the worker ends, however it ends; whatever needs the worker waits on this too. */
  readonly ended: Deferred.Deferred<never, ExportFailure>;
  /** Pings the worker for as long as at least one request holds it. */
  readonly pings: RcRef.RcRef<unknown>;
  /** Pings sent since the worker last answered one, or was last sent a request. */
  missedPongs: number;
  post(message: ExportMainMessage): void;
}

/** Ends `worker` for `reason`; false when it had already ended. */
const end = (worker: Worker, reason: ExportFailure): boolean => Deferred.doneUnsafe(worker.ended, Effect.fail(reason));

export class ExportHost {
  private latest: Worker | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  /** How versions prepared ahead run (`pace`), kept for a worker started later. */
  private paced = { held: false, careful: false };
  private readonly log: (message: string) => void;

  constructor(private readonly options: ExportHostOptions) {
    this.log = options.log ?? (() => undefined);
  }

  /** Whether an export is in flight. */
  get exporting(): boolean {
    return this.cancellable().length > 0;
  }

  /** The engine's plan for an edit, without writing anything. */
  inspect(request: ExportRequest): Promise<ExportPlan> {
    return this.ask("inspect", (id) => ({ type: "inspect", id, request }), (answer) => answer.type === "inspected" ? answer.plan : undefined);
  }

  /** Copies an editable recording's `track` into `output`, which must not exist, for the edit view's preview. */
  extract(request: { source: string; track: ExtractTrack; output: string }): Promise<number> {
    return this.ask("extract", (id) => ({ type: "extract", id, request }), (answer) => answer.type === "extracted" ? answer.bytes : undefined);
  }

  /**
   * Copies tracks of a recording as they are into `request.output`, which must not exist; `progress` hears the
   * fraction done, and `cancel` stops it as it stops an export.
   */
  copyTracks(request: CopyTracksRequest, progress: (fraction: number) => void): Promise<number> {
    // A whole copy answers with more than its bytes: it is asked through `copyWhole`.
    if (request.tracks.includes("whole")) return Promise.reject(new ExportFailure("invalid_range", "a whole copy is asked through copyWhole"));
    return this.ask("tracks", (id) => ({ type: "tracks", id, request }), (answer) => answer.type === "extracted" ? answer.bytes : undefined, progress);
  }

  /**
   * A recording cut short copied whole into `output`, which must not exist (2026-12-03): every track and its
   * description; the bytes, and whether the copy is an editable recording. Cancelled as an export is.
   */
  copyWhole(request: { source: string; output: string }, progress: (fraction: number) => void): Promise<{ bytes: number; editable: boolean }> {
    return this.ask("tracks", (id) => ({ type: "tracks", id, request: { ...request, tracks: ["whole"] } }),
      // One that does not say whether the copy is editable is refused, never taken as plain.
      (answer) => answer.type === "extracted" && answer.editable !== undefined ? { bytes: answer.bytes, editable: answer.editable } : undefined, progress);
  }

  /** Exports into `request.output`, which must not exist; `progress` hears the fraction done. */
  export(request: ExportRequest & { output: string }, progress: (fraction: number) => void): Promise<ExportResult> {
    return this.ask("export", (id) => ({ type: "export", id, request }), (answer) => answer.type === "exported" ? answer.result : undefined, progress);
  }

  /**
   * Asks the running export to stop; it then rejects with `cancelled`. Ended with the process if it has not after
   * `cancelBoundMs`, and rejects with `cancelled` all the same.
   */
  cancel(): void {
    const asked = this.cancellable();
    if (asked.some((request) => request.sent)) this.worker?.post({ type: "cancel" });
    for (const request of asked) Deferred.doneUnsafe(request.cancelled, Effect.void);
  }

  /**
   * How versions prepared ahead run now: `held` at their next picture, `careful` with one picture in the encoder at a
   * time. Told to the worker now and to one started later; what the person asked for is never paced.
   */
  pace(held: boolean, careful: boolean): void {
    if (this.paced.held === held && this.paced.careful === careful) return;
    this.paced = { held, careful };
    this.worker?.post({ type: "pace", held, careful });
  }

  /** Ends the worker when nothing is in flight (the edit view closed); a running export keeps it. */
  closeIdle(): void {
    if (this.pending.size === 0 && this.worker) end(this.worker, new ExportFailure("cancelled", "nothing needs the export worker"));
  }

  /** Ends the worker and fails whatever it was doing (quit after its cancel). */
  close(): void {
    if (this.worker) end(this.worker, new ExportFailure("cancelled", "RecordStuff is quitting"));
  }

  /** The worker now, if one is running or starting. */
  private get worker(): Worker | undefined {
    return this.latest && !Deferred.isDoneUnsafe(this.latest.ended) ? this.latest : undefined;
  }

  /** The requests a cancel is for, sent or still waiting for the worker. */
  private cancellable(): Pending[] {
    return [...this.pending.values()].filter(({ kind }) => kind === "export" || kind === "tracks");
  }

  /**
   * Asks the worker, started if need be, and gives what `read` makes of its answer. The request is pending from now
   * on, while the worker starts too, so cancel and quit reach it there. `ExportFailure` is every way it can fail: an
   * effect that fails otherwise does not compile here.
   */
  private ask<A>(kind: Pending["kind"], message: (id: number) => ExportMainMessage, read: (answer: Answer) => A | undefined, progress?: (fraction: number) => void): Promise<A> {
    const id = this.nextId++;
    const request: Pending = { kind, sent: false, answer: Deferred.makeUnsafe(), cancelled: Deferred.makeUnsafe(), progress };
    const asked: Effect.Effect<A, ExportFailure> = Effect.acquireUseRelease(
      Effect.sync(() => { this.pending.set(id, request); }),
      () => Effect.flatMap(this.served(request, message(id)), (answer) => {
        const value = read(answer);
        return value === undefined ? Effect.fail(new ExportFailure("malformed", `the worker's answer (${answer.type}) does not hold what ${kind} asked for`)) : Effect.succeed(value);
      }),
      () => Effect.sync(() => { this.pending.delete(id); }),
    );
    return Effect.runPromise(asked);
  }

  private served(request: Pending, message: ExportMainMessage): Effect.Effect<Answer, ExportFailure> {
    return Effect.gen({ self: this }, function* () {
      const worker = this.worker ?? (yield* this.start());
      yield* Effect.raceAllFirst([
        Deferred.await(worker.ready),
        Deferred.await(worker.ended),
        Effect.andThen(Deferred.await(request.cancelled), Effect.fail(new ExportFailure("cancelled", "the export was cancelled before it started"))),
      ]);
      yield* RcRef.get(worker.pings);
      worker.missedPongs = 0;
      request.sent = true;
      worker.post(message);
      return yield* Effect.raceAllFirst([Deferred.await(request.answer), Deferred.await(worker.ended), this.overdue(request, worker)]);
    }).pipe(Effect.scoped);
  }

  /**
   * Ends the worker when `request` is still running `cancelBoundMs` after its own cancel, which the request then hears
   * as the worker's end. A request sent after the cancel (a recovery after a version gave the worker up) has no bound.
   */
  private overdue(request: Pending, worker: Worker): Effect.Effect<never> {
    const bound = this.options.cancelBoundMs ?? CANCEL_BOUND_MS;
    return Effect.gen({ self: this }, function* () {
      yield* Deferred.await(request.cancelled);
      yield* Effect.sleep(bound);
      this.log(`export worker: the export did not end ${bound} ms after cancel; ending the worker`);
      end(worker, new ExportFailure("cancelled", "the export was cancelled"));
      return yield* Effect.never;
    });
  }

  /** Forks a worker. Its life goes on by itself (`live`), so it serves the requests after this one too. */
  private start(): Effect.Effect<Worker, ExportFailure> {
    return Effect.gen({ self: this }, function* () {
      const forked = Deferred.makeUnsafe<Worker, ExportFailure>();
      Effect.runFork(this.live(forked));
      return yield* Deferred.await(forked);
    });
  }

  /** A worker from its fork to its end. Everything it holds is its scope's, which ends it all with the worker. */
  private live(forked: Deferred.Deferred<Worker, ExportFailure>): Effect.Effect<void> {
    const { entryPath, addonPath, readyTimeoutMs = 8000, pingIntervalMs = 2000 } = this.options;
    const fork = this.options.fork ?? ((entry, args) => utilityProcess.fork(entry, args, { serviceName: "RecordStuff Export", stdio: "pipe" }));
    return Effect.gen({ self: this }, function* () {
      const child = yield* Effect.acquireRelease(
        Effect.try({ try: () => fork(entryPath, [addonPath]), catch: (cause) => new ExportFailure("export_engine_missing", String(cause)) }),
        (child) => Effect.sync(() => { child.kill(); }),
      );
      const worker: Worker = {
        ready: Deferred.makeUnsafe(), ended: Deferred.makeUnsafe(), missedPongs: 0,
        pings: yield* RcRef.make({ acquire: Effect.forkScoped(Effect.suspend(() => this.ping(worker, pingIntervalMs)), { startImmediately: true }) }),
        post: (message) => child.postMessage(message),
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => { this.latest = worker; }),
        () => Effect.sync(() => { if (this.latest === worker) this.latest = undefined; }),
      );
      this.listen(worker, child);
      yield* Effect.forkScoped(Deferred.await(worker.ready).pipe(Effect.timeoutOrElse({
        duration: readyTimeoutMs,
        orElse: () => Effect.sync(() => { end(worker, new ExportFailure("export_engine_missing", "the export worker did not report ready")); }),
      })), { startImmediately: true });
      Deferred.doneUnsafe(forked, Effect.succeed(worker));
      yield* Deferred.await(worker.ended);
    }).pipe(
      Effect.scoped,
      // Nothing waits on this effect, so what was thrown here would otherwise leave the request that started it waiting.
      Effect.catchDefect((cause) => Effect.fail(new ExportFailure("export_engine_missing", String(cause)))),
      // Whoever needed the worker hears the reason from `ended`, or from `forked` when there never was a worker.
      Effect.catch((reason) => Effect.sync(() => { Deferred.doneUnsafe(forked, Effect.fail(reason)); })),
    );
  }

  private listen(worker: Worker, child: UtilityProcess): void {
    for (const stream of [child.stdout, child.stderr]) if (stream) pipeLines(stream, (line) => this.log(`export worker: ${line}`));
    child.on("message", (message: unknown) => {
      if (!isExportHostMessage(message)) {
        this.log(`export worker: dropped an unexpected message ${JSON.stringify(message)?.slice(0, 200)}`);
        return;
      }
      if (this.worker === worker) this.receive(worker, message);
    });
    child.on("exit", (code) => {
      const inFlight = this.pending.size > 0;
      const reason = Deferred.isDoneUnsafe(worker.ready)
        ? new ExportFailure("export_worker_crashed", `the export worker exited with ${code}`)
        : new ExportFailure("export_engine_missing", `the export worker exited with ${code} before it was ready`);
      if (end(worker, reason)) this.log(`export worker: exited (${code})${inFlight ? " with work in flight" : ""}`);
    });
  }

  private receive(worker: Worker, message: ExportHostMessage): void {
    switch (message.type) {
      case "ready":
        // Before any request, which this lets go.
        worker.post({ type: "pace", ...this.paced });
        Deferred.doneUnsafe(worker.ready, Effect.void);
        return;
      case "pong": worker.missedPongs = 0; return;
      case "progress": this.pending.get(message.id)?.progress?.(message.fraction); return;
      case "inspected": case "exported": case "extracted": case "copied": this.settle(message.id, Effect.succeed(message)); return;
      case "failed": this.settle(message.id, Effect.fail(new ExportFailure(message.code, message.detail))); return;
    }
  }

  private settle(id: number, answer: Effect.Effect<Answer, ExportFailure>): void {
    const request = this.pending.get(id);
    if (request) Deferred.doneUnsafe(request.answer, answer);
  }

  /** Pings a working `worker`, and ends it once two went unanswered: its JavaScript thread is stuck. */
  private ping(worker: Worker, intervalMs: number): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      for (;;) {
        yield* Effect.sleep(intervalMs);
        if (++worker.missedPongs > 2) break;
        worker.post({ type: "ping", id: this.nextId++ });
      }
      this.log("export worker: no answer to two pings; ending it");
      end(worker, new ExportFailure("export_worker_unresponsive", "the export worker stopped answering"));
    });
  }
}
