/**
 * One attempt to record, from Start (or a Live preview) until its capture ends, as the recorder keeps it. Types only:
 * the recorder is the one that writes it (`recorder.ts`); the parts with state of their own are objects here.
 */
import type { CaptureReport, QualitySettings } from "../../shared/quality";
import type { EarlyStop } from "../../shared/session-record";
import type { RecordedMicrophone } from "./recorded-microphone";
import type { CancelReason, RecorderWriter, SessionCamera, SessionWindow } from "./recorder-contract";
import type { RecordingCountdown } from "./recording-countdown";
import type { RecordingWatch } from "./recording-watch";
import type { SessionSentinelTracker } from "./session-sentinel";

/**
 * `opening` probes the folder and opens the temporary file; `preparing` waits
 * for the host's `prepared`; `countdown` shows the digits; `arming` sent
 * `record` and waits for `started` (docs/system-design/recording.md).
 * `previewing`: a Live preview's prepared session, held without writing until Start takes it (plan 075, D20).
 */
export type Phase = "opening" | "preparing" | "previewing" | "countdown" | "arming" | "recording" | "stopping";

export interface Session {
  id: string;
  phase: Phase;
  /** Quality snapshot taken when the session was created. */
  quality: QualitySettings;
  /** Its countdown, by the choices read when the session was created, or again when Start took its Live preview; absent without one. */
  countdown?: RecordingCountdown;
  /** Whether the session records the system's sound (plan 101), a snapshot taken when the session was created. */
  systemAudio: boolean;
  /** The window recorded instead of a display (plan 103), a snapshot taken with `systemAudio`. */
  window?: SessionWindow;
  /** What it records of the microphone, and a switch of it (plans 074 and 079). */
  microphone: RecordedMicrophone;
  /** The engine told that the microphone stopped while recording. */
  microphoneLost?: boolean;
  /** Camera snapshot taken when the session was created (plan 075); absent is off. */
  camera?: SessionCamera;
  /** The engine told that the camera stopped while recording. */
  cameraLost?: boolean;
  /** The engine told that the camera gave no first frame in time (plan 090). */
  cameraNotReady?: boolean;
  /** What the camera does now (plan 090): absent until its first frame, which the engine tells as `cameraReady`. */
  cameraState?: "ready" | "notReady" | "lost";
  /** Hidden from the tray (D13); the camera stays open. */
  cameraHidden?: boolean;
  /**
   * A Live preview's session (plan 075, D20), until Start takes it: the state stays idle, nothing is reported as a
   * recording's, and its file is named again when Start takes it. `promote`: Start came before it was prepared.
   */
  preview?: { promote?: boolean };
  /** The name Start gave a taken preview's file (D20), applied once its writer opens if it was still opening. */
  claimedTarget?: string;
  /** Muted from the Recording Studio (plan 075, D19), for this recording only. */
  systemMuted?: boolean;
  microphoneMuted?: boolean;
  /** An editable recording (plan 087), read once when the session begins; it records every input as it comes (plan 097, D6). */
  editable?: boolean;
  /** Quit or sleep arrived before capture was prepared: cancel instead of counting down or recording. */
  cancelOnPrepared?: CancelReason;
  /** What `prepared` reported; carried on `captureStarted`. */
  capture?: CaptureReport;
  /** Monotonic times for the timing log. */
  requestedAt: number;
  recordSentAt?: number;
  stopRequestedAt?: number;
  hostStoppedAt?: number;
  /**
   * `stopped` arrived and the finalizer owns the attempt: late host errors and
   * loss, a duplicate `stopped`, progress and display removal are ignored; only
   * the engine's outcome for the file can still fail it.
   */
  finalizing: boolean;
  /**
   * A cancel, quit or sleep that came after `record` went out: capture stops as soon as it starts. Should it stop
   * before a single frame, nothing was recorded, and that is the cancel, not a failed start.
   */
  stopOnStart?: CancelReason;
  /** The engine reported bytes written; nothing written neither satisfies the first-media deadline nor counts as media. */
  hasMedia: boolean;
  writer?: RecorderWriter;
  opening?: Promise<void>;
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** Output folder. */
  dir: string;
  startedAt: string;
  /** Set when the host confirmed capture and when stop was requested; carried on the terminal event. */
  recordingAt?: string;
  stoppingAt?: string;
  /** That media keeps arriving and its drive keeps space, while it records. */
  watch: RecordingWatch;
  stoppedEarly?: EarlyStop;
  /** Interruption evidence, from before the temporary file exists to the terminal outcome. */
  sentinel: SessionSentinelTracker;
}
