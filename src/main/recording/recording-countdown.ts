/**
 * One recording's countdown: its digits, the overlay that draws them, and when capture may begin. The recorder decides
 * when it starts and what happens afterwards; this owns the timers and whether the overlay may be on screen.
 */
import { COUNTDOWN_TIMING, type CountdownSeconds } from "../../shared/countdown";
import { messageOf } from "../lib/errors";
import type { CountdownPresentation, CountdownPresenter } from "./recorder-contract";

export interface RecordingCountdownDeps {
  sessionId: string;
  /** How long it counts, and how the overlay shows it; the choices of the start it belongs to. */
  seconds: CountdownSeconds;
  presentation: CountdownPresentation;
  /** Draws the digit; absent counts without an overlay. */
  presenter: CountdownPresenter | undefined;
  /** Monotonic milliseconds. */
  monotonic: () => number;
  log: (message: string) => void;
  /** Whether the recorder is still counting down for this recording; a timer that fires afterwards does nothing. */
  counting: () => boolean;
  /** A digit is due: the recorder's state says it, which the tray shows. */
  onDigit: (remaining: number) => void;
  /** The seconds passed and the overlay is gone from the screen: capture may begin. */
  onDone: () => void;
}

export class RecordingCountdown {
  /** Monotonic time `begin` was called; every tick is measured from it. */
  private anchor = 0;
  private timers: Array<ReturnType<typeof setTimeout>> = [];
  /** Capture may begin once both hold: N seconds passed and the overlay is gone. */
  private elapsed = false;
  private dismissed = false;
  /** The overlay may be on screen or loading; `end` closes it. */
  private overlay = false;

  constructor(private readonly deps: RecordingCountdownDeps) {}

  get seconds(): CountdownSeconds {
    return this.deps.seconds;
  }

  /** A tick plays with each digit. */
  get sound(): boolean {
    return this.deps.presentation.sound;
  }

  /** Milliseconds from `begin` to `time`, for the timing log. */
  sinceBegan(time: number): number {
    return Math.round(time - this.anchor);
  }

  /** Capture is being prepared and the countdown will follow: builds the overlay so the first digit appears on time. */
  prepare(): void {
    if (!this.deps.presenter) return;
    this.overlay = true;
    this.present("prepare", (presenter) => presenter.prepare?.(this.deps.presentation));
  }

  /**
   * Ticks from one monotonic anchor, so timer lateness never accumulates. The
   * overlay is asked to leave `overlayLeadMs` before N seconds; `record` goes
   * out at N seconds, or when the dismissal settles if that is later.
   */
  begin(): void {
    const { seconds, presentation } = this.deps;
    const { tickMs, overlayLeadMs } = COUNTDOWN_TIMING;
    this.anchor = this.deps.monotonic();
    this.deps.onDigit(seconds);
    if (this.deps.presenter) {
      this.overlay = true;
      this.present("show", (presenter) => presenter.show(seconds, presentation));
    }
    const at = (offsetMs: number, run: () => void): void => {
      this.timers.push(setTimeout(run, Math.max(0, this.anchor + offsetMs - this.deps.monotonic())));
    };
    for (let k = 1; k < seconds; k += 1) {
      const remaining = seconds - k;
      at(k * tickMs, () => {
        if (!this.deps.counting()) return;
        this.deps.onDigit(remaining);
        if (this.overlay) this.present("update", (presenter) => presenter.update(remaining));
      });
    }
    at(seconds * tickMs - overlayLeadMs, () => this.dismissOverlay());
    at(seconds * tickMs, () => {
      this.elapsed = true;
      this.finishWhenReady();
    });
  }

  /** The recording goes on, was cancelled or failed: clears the timers set so far and closes the overlay. Idempotent. */
  end(): void {
    this.clearTimers();
    this.closeOverlay();
  }

  /** Waits for the overlay's confirmation within a bound; past it, the overlay is destroyed and capture proceeds. */
  private dismissOverlay(): void {
    const { presenter, sessionId, log } = this.deps;
    if (!this.deps.counting()) return;
    if (!presenter || !this.overlay) {
      this.dismissed = true;
      this.finishWhenReady();
      return;
    }
    const began = this.deps.monotonic();
    let bound: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      bound = setTimeout(() => resolve("timeout"), COUNTDOWN_TIMING.dismissTimeoutMs);
      this.timers.push(bound);
    });
    const dismissal = Promise.resolve()
      .then(() => presenter.dismiss())
      .then(() => "dismissed" as const, (cause: unknown) => {
        log(`recorder: countdown overlay dismiss failed: ${messageOf(cause)}`);
        return "error" as const;
      });
    void Promise.race([dismissal, timedOut]).then((outcome) => {
      clearTimeout(bound);
      if (!this.deps.counting()) return;
      if (outcome === "timeout") {
        log(`recorder: session ${sessionId} countdown overlay did not confirm dismissal within ${COUNTDOWN_TIMING.dismissTimeoutMs} ms; destroying it`);
      } else {
        log(`recorder: session ${sessionId} countdown overlay ${outcome} after ${Math.round(this.deps.monotonic() - began)} ms`);
      }
      this.closeOverlay();
      this.dismissed = true;
      this.finishWhenReady();
    });
  }

  private finishWhenReady(): void {
    if (!this.deps.counting() || !this.elapsed || !this.dismissed) return;
    this.clearTimers();
    this.deps.onDone();
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  private closeOverlay(): void {
    if (!this.overlay) return;
    this.overlay = false;
    this.present("close", (presenter) => presenter.close());
  }

  /** The overlay never fails a recording: what it throws is logged. */
  private present(what: string, act: (presenter: CountdownPresenter) => void): void {
    const { presenter } = this.deps;
    if (!presenter) return;
    try { act(presenter); }
    catch (cause) { this.deps.log(`recorder: countdown overlay ${what} failed: ${messageOf(cause)}`); }
  }
}
