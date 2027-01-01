/**
 * Watches one recording while it runs: media must keep arriving, and the drive it is written to must keep space to save
 * it. It owns both timers and what it has already warned about; the recorder decides what a stall or a full drive does.
 */
import { messageOf } from "../lib/errors";
import type { RecordingHealth } from "./recording-health";

export interface RecordingWatchDeps {
  sessionId: string;
  /** The output folder, polled for free space. */
  dir: string;
  health: RecordingHealth;
  /** Available bytes on the volume holding `dir`; absent disables the disk guard. */
  freeSpace: ((dir: string) => Promise<number>) | undefined;
  log: (message: string) => void;
  /** Whether the recording still runs; an answer about the disk that comes afterwards is ignored. */
  recording: () => boolean;
  /** No media arrived for too long although the capture process still answers. */
  onStalled: (detail: string) => void;
  /** Too little space is left to go on. */
  onDiskLow: () => void;
}

export class RecordingWatch {
  /** Guard between media reports after media began; the recorder's first-media deadline covers the time before. */
  private stall: ReturnType<typeof setTimeout> | undefined;
  private disk: ReturnType<typeof setTimeout> | undefined;
  private diskWarned = false;
  private diskPollFailed = false;

  constructor(private readonly deps: RecordingWatchDeps) {}

  /**
   * Media arrived. One timer between media reports: warn once at the first bound,
   * fail at the second with the partial file preserved. Heartbeats only prove
   * the capture process answers; this proves media still arrives.
   */
  mediaArrived(): void {
    if (this.stall) clearTimeout(this.stall);
    const { stallWarnMs, stallFailMs } = this.deps.health;
    this.stall = setTimeout(() => {
      this.deps.log(`recorder: session ${this.deps.sessionId} no media for ${stallWarnMs} ms`);
      this.stall = setTimeout(() => {
        this.stall = undefined;
        this.deps.onStalled(`capture stalled: no media for ${stallFailMs} ms while the capture host still responded`);
      }, stallFailMs - stallWarnMs);
    }, stallWarnMs);
  }

  /** Polls on one timer, never overlapping; a failed poll is logged once and ignored. */
  watchDisk(): void {
    const { sessionId, dir, freeSpace, log } = this.deps;
    if (!freeSpace) return;
    const { diskPollMs, diskWarnBytes, diskStopBytes } = this.deps.health;
    this.disk = setTimeout(() => {
      void freeSpace(dir).then((free) => {
        if (!this.deps.recording()) return;
        if (free < diskStopBytes) {
          this.disk = undefined;
          log(`recorder: session ${sessionId} ${free} bytes free in ${dir}, below ${diskStopBytes}; stopping early to save while space remains`);
          this.deps.onDiskLow();
          return;
        }
        if (free < diskWarnBytes && !this.diskWarned) {
          this.diskWarned = true;
          log(`recorder: session ${sessionId} ${free} bytes free in ${dir}, below ${diskWarnBytes}`);
        }
        this.watchDisk();
      }, (cause: unknown) => {
        if (!this.diskPollFailed) log(`recorder: session ${sessionId} free-space check failed: ${messageOf(cause)}`);
        this.diskPollFailed = true;
        if (this.deps.recording()) this.watchDisk();
      });
    }, diskPollMs);
  }

  /** A stop was asked for: space no longer matters, while media still has to arrive until capture has stopped. */
  stopWatchingDisk(): void {
    if (this.disk) clearTimeout(this.disk);
    this.disk = undefined;
  }

  /** Capture is over. */
  end(): void {
    this.stopWatchingDisk();
    if (this.stall) clearTimeout(this.stall);
    this.stall = undefined;
  }
}
