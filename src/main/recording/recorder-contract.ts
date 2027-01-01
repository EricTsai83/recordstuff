/**
 * What the recorder asks of the modules around it, and what it tells them: the capture host it drives, the file writer
 * and countdown overlay it is given, everything else injected into it (`RecorderDeps`), and the events it sends. Types
 * only, so a module on either side can read its part without reading the state machine in `recorder.ts`.
 */
import type { CameraLayout } from "../../shared/camera-layout";
import type { AudioVolume } from "../../shared/audio-volume";
import type { RecordingFailure } from "../../shared/recording-result";
import type { DisplayFailure, WindowApp } from "../../shared/display";
import type { HostErrorCode, HostMessage, MicrophoneChoice, HealthSample, WindowChoice } from "../../shared/protocol";
import type { CountdownSeconds } from "../../shared/countdown";
import type { CaptureReport, QualitySettings } from "../../shared/quality";
import type { ErrorCode, RecordingState } from "../../shared/state";
import type { RecordingHealth } from "./recording-health";
import type { SentinelStore } from "./session-sentinel";
import type { EarlyStop, FailureOutcome, SessionTiming } from "../../shared/session-record";
import type { FinishTimings } from "./file-writer";

export interface RecorderWriter {
  readonly recordingPath?: string;
  /** The name the finished file is published under, chosen again when a Live preview becomes a recording (D20). */
  retarget?(finalPath: string): void;
  readonly preservationUncertain?: boolean;
  /** Confirmed bytes and the steps of a successful finish; diagnostics only. */
  readonly bytesWritten?: number;
  readonly finishTimings?: FinishTimings | undefined;
  /**
   * Publishes the finished file under the final name; resolves with it. Rejects instead of publishing zero bytes,
   * and with the engine's write error when it could not finish the file.
   */
  finish(): Promise<string>;
  /** Close and keep the partial file; resolves with its path if it was kept. */
  abandon(): Promise<string | undefined>;
}

/** What one session captures besides the quality (plan 074); a snapshot taken when the session begins. */
export interface SessionCapture {
  /**
   * False when the session records no system audio (plan 101); "app" when it records only `window`'s app (plan 103,
   * D14); absent records all of it.
   */
  systemAudio?: false | "app";
  /** The window the session records instead of a display (plan 103); absent records the display. */
  window?: WindowChoice;
  /** Present only when the microphone is on. */
  microphone?: MicrophoneChoice;
  /** Present only when the camera is on (plan 075). */
  camera?: SessionCamera;
  /** Plan 087: the screen, each sound and the camera on tracks of their own; present only for an editable recording. */
  editable?: true;
}

/**
 * A window as a session records it (plan 103): the engine's window and owner, whether the other apps' sound is taken too,
 * and the app and title the menu bar names it by while it records (D9).
 */
export interface SessionWindow extends WindowChoice {
  otherAppsAudio: boolean;
  app: WindowApp & { path: string };
  title: string;
  /** Where it was when the start found it, in Electron's coordinates: the countdown's digit goes at its top-right (D6). */
  frame: { x: number; y: number; width: number; height: number };
}

/** The camera setting as a session reads it (plan 075): the device and the layout, whose position the host picks for the display. */
export interface SessionCamera {
  deviceId?: string;
  layout: CameraLayout;
}

/** The microphone setting as a session reads it: the choice, and the device's name for the log. */
export interface SessionMicrophone extends MicrophoneChoice {
  label?: string;
}

export interface RecorderHost {
  /**
   * Ensures the capture host is up and posts `start` with the quality
   * snapshot; rejects if it cannot. The host replies `prepared`, not recording.
   * `recordingPath` is the temporary file the writer opened, which the native
   * engine writes itself (plan 076, D3).
   */
  start(sessionId: string, quality: QualitySettings, recordingPath?: string, capture?: SessionCapture): Promise<void>;
  /** Begins encoding the prepared session (plan 040); throws when it cannot be sent. */
  record(sessionId: string): void;
  stop(sessionId: string): void;
  /** The session's camera from its next frame on (plan 075, D7 and D13); absent where no camera is composed. */
  setCamera?(sessionId: string, camera: SessionCamera, hidden: boolean): void;
  /** Mutes the session's system audio and microphone, or not, from their next sound on (plan 075, D19). */
  setMuted?(sessionId: string, system: boolean, microphone: boolean): void;
  /** The session's inputs' volumes in dB from their next sound on (plan 075, D21). */
  setGains?(sessionId: string, gain: AudioVolume): void;
  /** Records another microphone from now on (plan 079, D3); false when the host does not run the session. */
  setMicrophone?(sessionId: string, deviceId: string | undefined): boolean;
  onMessage(listener: (message: HostMessage) => void): void;
  onFailure(
    listener: (code: "capture_host_crashed" | "capture_host_unresponsive", detail: string) => void,
  ): void;
}

/** How the overlay presents this session's countdown; a snapshot taken when the session begins. */
export interface CountdownPresentation {
  /** A tick plays with each digit (plan 046). */
  sound: boolean;
  /** A window's recording (plan 103, D6): the digit goes at this frame's top-right, not the display's. */
  window?: { x: number; y: number; width: number; height: number };
  /** A line under the digit (plan 097): the problems the recording starts with, so the user can still cancel. */
  notice?: string;
}

/**
 * Draws the countdown digit (plan 040). Recorder stays free of Electron: the
 * app injects the overlay window. Errors are logged and never fail a
 * recording; the tray still shows the countdown.
 */
export interface CountdownPresenter {
  /** Preparation began and a countdown will follow: build the overlay so the first digit appears on time. */
  prepare?(presentation: CountdownPresentation): void;
  show(remaining: number, presentation: CountdownPresentation): void;
  update(remaining: number): void;
  /** Fades the digit out; resolves once it is gone from the screen. */
  dismiss(): Promise<void>;
  /** Removes the overlay at once: cancel, failure, or a dismissal past its bound. Idempotent. */
  close(): void;
}

export interface RecorderDeps {
  host: RecorderHost;
  /** Windows lacks Media Foundation (plan 078), found at launch: a start is refused, as the tray and Settings explain. */
  mediaComponentsMissing?: boolean;
  outputDir: () => string;
  /** Read once per session when it starts; later changes affect the next recording only. */
  quality: () => QualitySettings;
  /** Read once per session like quality; absent means no countdown. */
  countdownSeconds?: () => CountdownSeconds;
  /** Read once per session with the countdown; absent means silent. */
  countdownSound?: () => boolean;
  /** The problems a recording starts with (plan 097), read once per session with the countdown; absent or empty is none. */
  countdownNotice?: () => string | undefined;
  /** Whether the session records the system's sound (plan 101), read once per session like quality; absent means on. */
  systemAudio?: () => boolean;
  /**
   * Brings the window a prepared start records to the front (plan 103, D6), just before its countdown or, with none, its
   * recording: main activates its app on macOS, the session's process raises it on Windows. Absent does nothing.
   */
  bringForward?: (window: SessionWindow, sessionId: string) => void;
  /** Read once per session like quality (plan 074); absent means off. */
  microphone?: () => SessionMicrophone;
  /** The same for the camera (plan 075); absent, or undefined from it, means off. */
  camera?: () => SessionCamera | undefined;
  /** The inputs' volumes (plan 075, D21), read when a session is prepared and sent again by `updateGains`; absent is 0 dB. */
  audioVolume?: () => AudioVolume;
  /**
   * Whether the session records an editable file (plan 087): the setting, or the tray's Start editable recording once.
   * Read once per session like quality; absent is never. An editable session records every input as it comes (plan 097,
   * D6): at 100%, never muted, the camera never hidden; Edit… sets them afterwards.
   */
  editable?: () => boolean;
  countdown?: CountdownPresenter;
  /** Monotonic milliseconds for countdown anchors and timing logs; defaults to `performance.now()`. */
  monotonic?: () => number;
  ensureWritableDir: (dir: string) => Promise<void>;
  openWriter: (recordingPath: string, finalPath: string) => Promise<RecorderWriter>;
  /**
   * The saved file's name, without its extension, for a recording requested at `date`; read once per session. Defaults
   * to `formatTimestamp`. `app` names the app of a window's recording (plan 103, D17).
   */
  fileName?: (date: Date, app?: string) => string;
  now?: () => Date;
  newSessionId?: () => string;
  /** Returns an error code when recording is impossible on this machine. */
  preflight?: () => ErrorCode | undefined;
  /**
   * Lets the owner replace a host-reported error code with the real cause it
   * knows about (e.g. main denied the display-media request for `no_display`).
   */
  mapHostError?: (code: HostErrorCode) => ErrorCode;
  /** Called when a new session begins; lets the owner reset per-session state. */
  onSessionStart?: (sessionId: string) => void;
  startTimeoutMs?: number;
  /** Time for the OS capture request, including interactive permission prompts. */
  captureRequestTimeoutMs?: number;
  stopTimeoutMs?: number;
  /** Quit may allow stop-response failure cleanup a small additional margin. */
  shutdownTimeoutMs?: number;
  log?: (message: string) => void;
  /** Result verification/publication is part of the attempt’s owned work. */
  publishFailure?: (result: RecordingFailure) => Promise<void>;
  /** Available bytes on the volume holding `dir`; absent disables the disk guard. */
  freeSpace?: (dir: string) => Promise<number>;
  /** Interruption evidence: written before the temporary file exists, removed on the terminal outcome. */
  sentinels?: SentinelStore;
  /** Overrides for the `RECORDING_HEALTH` guards, for tests. */
  health?: Partial<RecordingHealth>;
}

/**
 * What cancelled an attempt before capture began (plan 040). A cancel is not a failure.
 * `preview`: a Live preview let go of (plan 075, D20), never recorded.
 * `windowUnavailable`: the window to record went or was minimized before the recording began (plan 103, D20).
 */
export type CancelReason = "toggle" | "menu" | "quit" | "sleep" | "preview" | "windowUnavailable";

/**
 * The session a terminal event belongs to (plan 029). A failure's cleanup can
 * finish after the next session started, so completion order is no identity.
 */
export interface SessionTrace extends SessionTiming {
  id: string;
  /** The temporary file the session opened, when it got that far. */
  recordingPath?: string;
}

export type RecorderEvent =
  | { type: "failureStatus"; result: RecordingFailure }
  | { type: "state"; state: RecordingState }
  /**
   * `microphoneLost`: the microphone dropped out partway, and that part has system audio only (plan 074);
   * `cameraLost`: the camera did, and that part shows the screen alone (plan 075); `cameraNotReady`: the camera gave no
   * picture in the time it has to start, and the recording shows the screen alone until it did (plan 090). `microphones`: the devices recorded
   * in turn, when the user switched while recording (plan 079, D3).
   */
  | { type: "saved"; path: string; stoppedEarly?: EarlyStop; microphoneLost?: true; cameraLost?: true; cameraNotReady?: true; microphones?: string[]; session: SessionTrace;
    /** An editable recording (plan 087), whose Video is prepared once it is saved (plan 100, D2). */
    editable?: true }
  /** The microphone stopped while recording; the recording goes on without it. Told once per session (plan 074). */
  | { type: "microphoneLost"; sessionId: string; detail: string }
  /** The camera stopped while recording; the recording goes on without it. Told once per session (plan 075). */
  | { type: "cameraLost"; sessionId: string; detail: string }
  /** The camera gave no first frame in time; the recording goes on without it until it does. Told once per session (plan 090). */
  | { type: "cameraNotReady"; sessionId: string; detail: string }
  /** The camera's state in `camera` changed (plan 090): Settings redraws what its preview says. */
  | { type: "cameraState" }
  /** One second of a recording's health (plan 100 step 4), for the governor of versions prepared alongside it. */
  | { type: "health"; sessionId: string; health: HealthSample }
  /** The host confirmed capture; `requested` is the session snapshot, `capture` what it got. */
  | { type: "captureStarted"; sessionId: string; requested: QualitySettings; capture: CaptureReport }
  | { type: "displayFailed"; detail: DisplayFailure }
  | { type: "failed"; code: ErrorCode; detail: string; partialPath?: string; outcome: FailureOutcome; session: SessionTrace; preflight?: never }
  /** Preflight refused before any attempt: no session exists, and none is borrowed. */
  | { type: "failed"; code: ErrorCode; detail: string; partialPath?: never; preflight: true }
  | { type: "permissionRequested"; needsRelaunch: boolean }
  /** No media existed: the temporary file is removed and idle returns without a failure. */
  | { type: "cancelled"; reason: CancelReason; session: SessionTrace }
  /**
   * A Live preview (plan 075, D20) began, became live, ended or could not start (`failure`, which is no recording's:
   * nothing is reported or kept). The state stays idle throughout; this says what the Recording Studio shows.
   */
  | { type: "preview"; failure?: { code: ErrorCode; detail: string } }
  /** Recordings being saved after capture stopped changed: one began or ended, or became slow (`Recorder.saving`). */
  | { type: "saving"; saving: readonly SavingRecording[] }
  /** A save outlived `saveSlowMs`: its drive may have stopped answering. Told once per save. */
  | { type: "savingSlow"; dir: string; session: SessionTrace };

/** A recording whose capture stopped and whose file is still being finished in the background. */
export interface SavingRecording {
  sessionId: string;
  /** The temporary `.recording.mp4` being finished. */
  recordingPath: string;
  /** It outlived `saveSlowMs`. */
  slow: boolean;
}

export interface PermissionStatus {
  granted: boolean;
  needsRelaunch: boolean;
}
