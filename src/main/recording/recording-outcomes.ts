/**
 * How a recording ends once its session has left the recorder: saved, failed or cancelled. Each cleans up the file and
 * the interruption evidence, then tells the outcome. This runs in the background while the next recording may already
 * have started, so nothing here reads or changes the recording state; it owns only the list of saves in progress.
 */
import { randomUUID } from "node:crypto";
import type { RecordingFailure } from "../../shared/recording-result";
import { EARLY_STOP_TEXT, type FailureOutcome } from "../../shared/session-record";
import { isErrorCode, type ErrorCode } from "../../shared/state";
import { errnoCode, messageOf } from "../lib/errors";
import { NO_MEDIA_DETAIL } from "./file-writer";
import type { CancelReason, RecorderEvent, RecorderWriter, SavingRecording, SessionTrace } from "./recorder-contract";
import type { RecordingHealth } from "./recording-health";
import type { Session } from "./recording-session";

export interface RecordingOutcomesDeps {
  now: () => Date;
  /** Monotonic milliseconds, for the timing log. */
  monotonic: () => number;
  log: (message: string) => void;
  health: RecordingHealth;
  /** Keeps the failure in the history; absent keeps none. */
  publishFailure: ((result: RecordingFailure) => Promise<void>) | undefined;
  emit: (event: RecorderEvent) => void;
}

/** What an ended session's outcome reads. `writer` can still appear: an attempt may end while its file is opening. */
type EndedSession = Readonly<Pick<Session, "id" | "dir" | "opening" | "writer" | "sentinel" | "stopOnStart" | "stoppedEarly" | "microphone" |
  "microphoneLost" | "cameraLost" | "cameraNotReady" | "editable" | "recordingAt" | "stoppingAt" | "stopRequestedAt" | "hostStoppedAt">>;

/** A cleanup's file check that went unanswered (`withinCleanupCheck`). */
const CHECK_UNANSWERED = Symbol("check unanswered");

/** The app's error code a thrown value carries, or `fallback` when it carries none of them. */
export function errorCodeOf(cause: unknown, fallback: ErrorCode): ErrorCode {
  const code = errnoCode(cause);
  return isErrorCode(code) ? code : fallback;
}

export class RecordingOutcomes {
  /** Recordings whose capture stopped, still being finished; the idle state no longer waits for them. */
  private readonly savings = new Map<string, SavingRecording & { slowTimer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly deps: RecordingOutcomesDeps) {}

  /** Recordings still being saved after their capture stopped, oldest first. */
  get saving(): readonly SavingRecording[] {
    return [...this.savings.values()].map(({ sessionId, recordingPath, slow }) => ({ sessionId, recordingPath, slow }));
  }

  /**
   * Saves a recording whose capture stopped, in the background: the state is idle already. Listed in `saving` while it
   * runs, said to be slow once it outlives `saveSlowMs`, and never abandoned for being slow. Its outcome is reported
   * like any session's, without touching the state, which may belong to the next recording by then.
   */
  async save(session: EndedSession): Promise<void> {
    const writer = session.writer;
    if (!writer) return;
    const slowTimer = setTimeout(() => {
      const entry = this.savings.get(session.id);
      if (!entry) return;
      this.deps.log(`recorder: session ${session.id} still saving to ${session.dir} after ${this.deps.health.saveSlowMs} ms; the drive may not be responding`);
      entry.slow = true;
      this.deps.emit({ type: "saving", saving: this.saving });
      this.deps.emit({ type: "savingSlow", dir: session.dir, session: this.trace(session) });
    }, this.deps.health.saveSlowMs);
    this.savings.set(session.id, { sessionId: session.id, recordingPath: writer.recordingPath ?? "", slow: false, slowTimer });
    this.deps.emit({ type: "saving", saving: this.saving });
    try {
      await this.finish(session, writer);
    } finally {
      this.endSaving(session);
    }
  }

  /**
   * The failure's report and its file's outcome: the partial kept, or why not, then the failed event and the
   * sentinel's removal. Resolves whether the session's folder opening finished after all. It never touches the state:
   * a failure ends its session first, and a save in the background has no session left to end.
   */
  async failed(session: EndedSession, code: ErrorCode, detail: string, occurredAt: string): Promise<boolean> {
    const result: RecordingFailure = { id: randomUUID(), occurredAt,
      code, detail, outcome: "pending", ...(session.writer?.recordingPath ? { recordingPath: session.writer.recordingPath } : {}) };
    // Before the report, so a process that ends while the cleanup below still runs (a stalled share, then a force
    // quit) has its leftover sentinel reported under this id, not as a second entry (review pass 1, F1).
    const failing = session.sentinel.failing(result.id);
    if (failing) await failing;
    await this.publishFailure(result);
    let partialPath: string | undefined;
    let outcome: FailureOutcome = "empty";
    /** The opening finished after all: its probe wrote to the folder, whatever else ended the attempt. */
    let opened = false;
    try {
      opened = session.opening ? await session.opening.then(() => true, () => false) : false;
      const kept = session.writer ? await this.withinCleanupCheck(session.writer.abandon()) : undefined;
      if (kept === CHECK_UNANSWERED) {
        this.deps.log(`recorder: session ${session.id} partial check unanswered after ${this.deps.health.cleanupCheckMs} ms; the drive may not be responding`);
        outcome = "unknown";
      } else {
        partialPath = kept;
        outcome = session.writer?.preservationUncertain ? "unknown" : partialPath ? "partial" : "empty";
        if (outcome === "unknown") partialPath = undefined;
      }
    } catch (cause) {
      outcome = "unknown";
      this.deps.log(`recorder: failure cleanup could not be confirmed: ${messageOf(cause)}`);
    }
    const { recordingPath: initialPath, ...settledResult } = result;
    const candidate = initialPath ?? session.writer?.recordingPath;
    await this.publishFailure({ ...settledResult, outcome,
      ...(partialPath ? { partialPath } : {}),
      ...(outcome === "unknown" && candidate ? { recordingPath: candidate } : {}),
    });
    this.deps.emit({ type: "failed", code, detail, ...(partialPath === undefined ? {} : { partialPath }), outcome, session: this.trace(session) });
    await session.sentinel.clear();
    return opened;
  }

  /**
   * A cancelled attempt: no media exists before `record`, so the empty temporary file is removed and nothing is reported
   * as a failure. Waits for the file to finish opening first, so none is left behind.
   */
  async cancelled(session: EndedSession, reason: CancelReason): Promise<void> {
    await session.opening?.catch(() => undefined);
    try {
      const kept = session.writer ? await this.withinCleanupCheck(session.writer.abandon()) : undefined;
      if (kept === CHECK_UNANSWERED) this.deps.log(`recorder: cancelled session ${session.id} cleanup unanswered after ${this.deps.health.cleanupCheckMs} ms; the drive may not be responding`);
      else if (kept) this.deps.log(`recorder: cancelled session ${session.id} unexpectedly kept ${kept}`);
    } catch (cause) {
      this.deps.log(`recorder: cancelled session ${session.id} cleanup could not be confirmed: ${messageOf(cause)}`);
    }
    this.deps.emit({ type: "cancelled", reason, session: this.trace(session) });
    await session.sentinel.clear();
  }

  /** Preflight refused a start before any attempt: no session exists, so the failure names none. */
  async refused(code: ErrorCode): Promise<void> {
    const result: RecordingFailure = { id: randomUUID(), occurredAt: this.deps.now().toISOString(),
      code, detail: "", outcome: "pending" };
    await this.publishFailure(result);
    await this.publishFailure({ ...result, outcome: "empty" });
    this.deps.emit({ type: "failed", code, detail: "", preflight: true });
  }

  /** The save has an outcome: it leaves `saving` before that outcome is told. Idempotent. */
  private endSaving(session: EndedSession): void {
    const entry = this.savings.get(session.id);
    if (!entry) return;
    clearTimeout(entry.slowTimer);
    this.savings.delete(session.id);
    this.deps.emit({ type: "saving", saving: this.saving });
  }

  private async finish(session: EndedSession, writer: RecorderWriter): Promise<void> {
    const drainedAt = this.deps.monotonic();
    let finalPath: string;
    try {
      finalPath = await writer.finish();
    } catch (cause) {
      // The writer already removed the empty file: a stop that ended a cancelled start before its first frame recorded
      // nothing, which is what the cancel asked for.
      const reason = session.stopOnStart;
      this.endSaving(session);
      if (reason && cause instanceof Error && cause.cause === NO_MEDIA_DETAIL) {
        this.deps.log(`recorder: session ${session.id} cancelled (${reason}) after record was sent; capture stopped before its first frame`);
        this.deps.emit({ type: "cancelled", reason, session: this.trace(session) });
        await session.sentinel.clear();
        return;
      }
      // Zero confirmed bytes arrive here as capture_start_failed; disk errors keep their code.
      const code = errorCodeOf(cause, "output_write_failed"), detail = messageOf(cause);
      this.deps.log(`recorder: session ${session.id} failed: ${code} ${detail}`);
      await this.failed(session, code, detail, this.deps.now().toISOString());
      return;
    }
    let checkpointMs: number | undefined;
    const checkpointAt = this.deps.monotonic();
    const checkpoint = session.sentinel.complete(finalPath);
    if (checkpoint) { await checkpoint; checkpointMs = this.deps.monotonic() - checkpointAt; }
    const early = session.stoppedEarly ? ` (stopped early: ${EARLY_STOP_TEXT[session.stoppedEarly]})` : "";
    this.deps.log(`recorder: session ${session.id} file finalized ${finalPath}${early}`);
    this.logFinalizeTiming(session, drainedAt, checkpointMs);
    this.endSaving(session);
    this.deps.emit({ type: "saved", path: finalPath, ...(session.stoppedEarly ? { stoppedEarly: session.stoppedEarly } : {}),
      ...(session.microphoneLost ? { microphoneLost: true as const } : {}), ...(session.cameraLost ? { cameraLost: true as const } : {}),
      ...(session.cameraNotReady ? { cameraNotReady: true as const } : {}),
      ...(session.microphone.recorded.length > 1 ? { microphones: [...session.microphone.recorded] } : {}),
      ...(session.editable ? { editable: true as const } : {}),
      session: this.trace(session) });
    await session.sentinel.clear();
  }

  /** Where the wait between stop and saved went; stop-to-ready itself is the state lines' interval. */
  private logFinalizeTiming(session: EndedSession, drainedAt: number, checkpointMs: number | undefined): void {
    const timings = session.writer?.finishTimings;
    const ms = (value: number | undefined): string => value === undefined ? "?" : String(Math.round(value));
    const span = (from: number | undefined, to: number | undefined): number | undefined =>
      from === undefined || to === undefined ? undefined : to - from;
    this.deps.log(`recorder: session ${session.id} finalize timing: host ${ms(span(session.stopRequestedAt, session.hostStoppedAt))} ms, ` +
      `writes ${ms(span(session.hostStoppedAt, drainedAt))} ms, flush ${ms(timings?.flushMs)} ms, ` +
      `finalize ${ms(timings?.finalizeMs)} ms ${timings ? timings.fragmented === undefined ? "to plain MP4" : `kept fragmented (${timings.fragmented})` : "?"}, ` +
      `close ${ms(timings?.closeMs)} ms, ` +
      `publish ${ms(timings?.publishMs)} ms by ${timings?.method ?? "?"}${timings?.linkError ? ` (link ${timings.linkError})` : ""}, ` +
      `cleanup ${ms(timings?.cleanupMs)} ms${timings?.cleanupError ? ` (temporary name kept: ${timings.cleanupError})` : ""}, ` +
      `checkpoint ${ms(checkpointMs)} ms; ` +
      `${session.writer?.bytesWritten ?? "?"} bytes`);
  }

  /** `work`'s answer, or CHECK_UNANSWERED once `cleanupCheckMs` passed without one (a drive that stopped answering). */
  private async withinCleanupCheck<T>(work: Promise<T>): Promise<T | typeof CHECK_UNANSWERED> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unanswered = new Promise<typeof CHECK_UNANSWERED>((resolve) => { timer = setTimeout(() => resolve(CHECK_UNANSWERED), this.deps.health.cleanupCheckMs); });
    try { return await Promise.race([work, unanswered]); }
    finally { clearTimeout(timer); }
  }

  private async publishFailure(result: RecordingFailure): Promise<void> {
    this.deps.emit({ type: "failureStatus", result });
    try { await this.deps.publishFailure?.(result); }
    catch (cause) { this.deps.log(`recorder: failure result publication failed: ${messageOf(cause)}`); }
  }

  private trace(session: EndedSession): SessionTrace {
    const recordingPath = session.writer?.recordingPath;
    return {
      id: session.id,
      ...(recordingPath ? { recordingPath } : {}),
      ...(session.recordingAt ? { recordingAt: session.recordingAt } : {}),
      ...(session.stoppingAt ? { stoppingAt: session.stoppingAt } : {}),
    };
  }
}
