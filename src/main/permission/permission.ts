/**
 * macOS screen-recording permission (docs/system-design/recording.md), designed after Cap's
 * lesson: what the OS *says* is only a hint; what capture can actually *see*
 * is the truth, and that check is expensive so it is bounded and cached.
 *
 * Two stages on every poll:
 *   1. `getMediaAccessStatus('screen')` — cheap, never prompts.
 *   2. Only when stage 1 says granted and we have not yet proven capture
 *      works: `desktopCapturer.getSources` must list at least one screen
 *      within a timeout. Right after a grant, before the app relaunches,
 *      stage 1 says granted while stage 2 sees nothing — that is the
 *      `needsRelaunch` case. Success is cached for the process lifetime.
 *
 * While not granted, one `getSources` call is made so macOS registers the
 * app in the Screen Recording list and shows its own prompt; the user then
 * only has to flip the switch instead of adding the app by hand.
 *
 * Only stage 1 is polled on the 5-second interval, and polling it is cheap on
 * purpose: it never prompts and materialises nothing, so it costs a syscall.
 * Stage 2 is the expensive one and never rides that interval — Cap's
 * screen-recording poller re-ran the equivalent macOS call
 * (`SCShareableContent`, which materialises every window/app/display) for the
 * whole process lifetime and leaked ~15 MB/min until macOS exhausted swap
 * (CapSoftware/Cap issue #2023). Caching one success for the process is what
 * makes that safe, and a runtime revocation is still caught by stage 1 and by
 * the capture attempt itself. The one repeat is a failed validation (the
 * `needsRelaunch` state), retried on the backoff below, at most once per
 * `retryMaxMs` until the app relaunches or the grant is withdrawn.
 *
 * At most one watcher-owned `getSources` call — prompt or validation — is
 * ever unresolved (plan 027). The validation deadline only shows relaunch
 * guidance: a call that never returns keeps its slot, so the watcher then
 * polls stage 1 alone rather than stacking native requests. A failed
 * validation retries with a bounded backoff counted from its completion.
 *
 * Permission changes in System Settings, and a menu bar app is not reliably
 * activated afterwards (its Settings window is usually closed), so `activate`
 * alone would miss it; poll every 5 seconds.
 * Windows needs nothing and this module is never used there.
 */
import { app, desktopCapturer, shell, systemPreferences } from "electron";

const SCREEN_CAPTURE_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

function screenCaptureGranted(): boolean {
  return systemPreferences.getMediaAccessStatus("screen") === "granted";
}

export function openScreenCaptureSettings(): Promise<void> {
  return shell.openExternal(SCREEN_CAPTURE_SETTINGS_URL);
}

/**
 * Notification permission has no status API to poll — `getMediaAccessStatus`
 * covers microphone, camera and screen only — so the app never mirrors it.
 * This is the recovery path the settings panel offers instead.
 */
const NOTIFICATION_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.Notifications-Settings.extension";

export function openNotificationSettings(): Promise<void> {
  return shell.openExternal(NOTIFICATION_SETTINGS_URL);
}

/**
 * The microphone (plan 074). Unlike notifications, macOS answers for it, so Settings shows a denial; reading the
 * status never prompts. Windows has no status to read and no prompt: a refused device is the engine's
 * `microphone_unavailable`.
 */
const MICROPHONE_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";

export function openMicrophoneSettings(): Promise<void> {
  return shell.openExternal(MICROPHONE_SETTINGS_URL);
}

/**
 * The camera (plan 075), as the microphone: macOS answers for it and Settings shows a denial; Windows has no status to
 * read, only its privacy page, which Settings names.
 */
const CAMERA_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera";
const WINDOWS_CAMERA_SETTINGS_URL = "ms-settings:privacy-webcam";

export function openCameraSettings(platform: NodeJS.Platform = process.platform): Promise<void> {
  return shell.openExternal(platform === "win32" ? WINDOWS_CAMERA_SETTINGS_URL : CAMERA_SETTINGS_URL);
}

/**
 * Accessibility (2026-12-02, the maintainer's choice after plan 103): what lets **Bring the recorded window to the
 * front** raise the window itself rather than only activate its app. macOS has no allow-or-deny prompt for it: asking
 * shows the system's notice, which sends the user to System Settings and lists RecordStuff there turned off, and a grant
 * is learned only by reading it again. Reading never asks.
 */
const ACCESSIBILITY_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

export function openAccessibilitySettings(): Promise<void> {
  return shell.openExternal(ACCESSIBILITY_SETTINGS_URL);
}

/** Whether RecordStuff may use Accessibility, on macOS; undefined where there is none to read. Never asks. */
export function accessibilityAllowed(platform: NodeJS.Platform = process.platform): boolean | undefined {
  return platform === "darwin" ? systemPreferences.isTrustedAccessibilityClient(false) : undefined;
}

/** Asks macOS while it does not allow it, showing its notice; answers whether it is allowed now. True elsewhere. */
export function askAccessibility(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "darwin" || systemPreferences.isTrustedAccessibilityClient(true);
}

/** Windows Settings → Optional features, where the Media Feature Pack is installed (plan 078). */
const OPTIONAL_FEATURES_URL = "ms-settings:optionalfeatures";

export function openOptionalFeatures(): Promise<void> {
  return shell.openExternal(OPTIONAL_FEATURES_URL);
}

/** Where the system lists apps that open at login (2026-12-07): Login Items on macOS, Startup apps on Windows. */
export function openLoginItemSettings(platform: NodeJS.Platform = process.platform): Promise<void> {
  return shell.openExternal(platform === "darwin" ? "x-apple.systempreferences:com.apple.LoginItems-Settings.extension" : "ms-settings:startupapps");
}

export type MicrophoneAccess = "granted" | "denied" | "restricted" | "not-determined" | "unknown";

export type CameraAccess = MicrophoneAccess;

/** macOS's answer for the camera, or undefined where there is none to read. */
export function cameraAccess(platform: NodeJS.Platform = process.platform): CameraAccess | undefined {
  return platform === "darwin" ? systemPreferences.getMediaAccessStatus("camera") : undefined;
}

/** macOS's answer, or undefined where there is none to read. */
export function microphoneAccess(platform: NodeJS.Platform = process.platform): MicrophoneAccess | undefined {
  return platform === "darwin" ? systemPreferences.getMediaAccessStatus("microphone") : undefined;
}

/**
 * Asks macOS once, while it never has, so the prompt follows the user's own action; answers whether access is
 * allowed. Anything but macOS answers true: there the device's own refusal is what tells.
 */
export async function askMicrophoneAccess(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== "darwin") return true;
  const status = systemPreferences.getMediaAccessStatus("microphone");
  if (status === "granted") return true;
  if (status !== "not-determined") return false;
  return systemPreferences.askForMediaAccess("microphone");
}

/** The same for the camera (plan 075): asked when the Camera switch is turned on. */
export async function askCameraAccess(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== "darwin") return true;
  const status = systemPreferences.getMediaAccessStatus("camera");
  if (status === "granted") return true;
  if (status !== "not-determined") return false;
  return systemPreferences.askForMediaAccess("camera");
}

/** Number of screens capture can currently see; throws when macOS refuses. */
async function countCapturableScreens(): Promise<number> {
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: 0, height: 0 },
  });
  return sources.length;
}

export interface PermissionStatus {
  granted: boolean;
  needsRelaunch: boolean;
}

export interface PermissionWatcherOptions {
  /** Poll period; also the first retry delay after a failed validation. */
  intervalMs?: number;
  /** A validation still unanswered after this shows relaunch guidance; its request stays owned. */
  validateTimeoutMs?: number;
  /** Upper bound of the retry backoff, which doubles from `intervalMs` after each failure. */
  retryMaxMs?: number;
  /** Injectable for tests; defaults to the Electron APIs above. */
  isGranted?: () => boolean;
  countScreens?: () => Promise<number>;
  /** Registers the activation listener and returns its removal. */
  onActivate?: (listener: () => void) => () => void;
  log?: (message: string) => void;
}

interface Enumeration {
  purpose: "prompt" | "validate";
  /** The permission generation it started in; a newer generation makes its result stale. */
  generation: number;
}

export class PermissionWatcher {
  private timer: ReturnType<typeof setInterval> | undefined;
  private removeActivate: (() => void) | undefined;
  private running = false;
  /** Stage 2 passed once; capture works for the rest of this process. */
  private validated = false;
  /** OS says granted but capture sees nothing, a capture was refused, or validation is overdue. */
  private relaunchRequired = false;
  /** The registration/prompt call is made at most once per process. */
  private prompted = false;
  /** Bumped by revocation, a refused capture and stop(): older validations are stale. */
  private generation = 0;
  /**
   * The one watcher-owned getSources call, prompt or validation. It is held
   * until that promise itself settles: a deadline cannot cancel the native
   * request, so a replacement would only pile up another one.
   */
  private inFlight: Enumeration | undefined;
  /** UI deadline for an unanswered validation; firing shows guidance, never frees `inFlight`. */
  private deadline: ReturnType<typeof setTimeout> | undefined;
  /** Next validation after a failure, measured from that failure's completion. */
  private retry: ReturnType<typeof setTimeout> | undefined;
  private retryDelayMs: number;
  private last: PermissionStatus | undefined;

  private readonly intervalMs: number;
  private readonly validateTimeoutMs: number;
  private readonly retryMaxMs: number;
  private readonly isGranted: () => boolean;
  private readonly countScreens: () => Promise<number>;
  private readonly onActivate: (listener: () => void) => () => void;
  private readonly log: (message: string) => void;

  constructor(
    private readonly onChange: (status: PermissionStatus) => void,
    options: PermissionWatcherOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 5000;
    this.validateTimeoutMs = options.validateTimeoutMs ?? 4000;
    this.retryMaxMs = options.retryMaxMs ?? 60_000;
    this.retryDelayMs = this.intervalMs;
    this.isGranted = options.isGranted ?? screenCaptureGranted;
    this.countScreens = options.countScreens ?? countCapturableScreens;
    this.onActivate = options.onActivate ?? ((listener) => {
      app.on("activate", listener);
      return () => app.removeListener("activate", listener);
    });
    this.log = options.log ?? (() => undefined);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.check();
    this.timer = setInterval(() => this.check(), this.intervalMs);
    this.removeActivate = this.onActivate(() => this.check());
  }

  /** Ends polling and timers; a request still in flight stays owned until it settles, then is ignored. */
  stop(): void {
    this.running = false;
    this.generation += 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.removeActivate?.();
    this.removeActivate = undefined;
    this.clearDeadline();
    this.clearRetry();
  }

  /**
   * A capture attempt was refused for permission reasons even though we had
   * validated earlier (macOS can revoke at runtime). Drop the cache and treat
   * it as the stale-TCC case until a fresh validation proves otherwise; this
   * evidence is newer than any validation still in flight.
   */
  markRelaunchRequired(): void {
    if (!this.running || !this.isGranted()) return;
    this.generation += 1;
    this.validated = false;
    this.relaunchRequired = true;
    this.clearDeadline();
    this.check();
  }

  check(): void {
    if (!this.running) return;
    if (!this.isGranted()) {
      // Losing the grant resets everything; a later grant is validated afresh.
      this.generation += 1;
      this.validated = false;
      this.relaunchRequired = false;
      this.clearDeadline();
      this.clearRetry();
      this.retryDelayMs = this.intervalMs;
      this.emit({ granted: false, needsRelaunch: false });
      this.promptOnce();
      return;
    }
    if (this.validated) {
      this.emit({ granted: true, needsRelaunch: false });
      return;
    }
    if (this.relaunchRequired) this.emit({ granted: false, needsRelaunch: true });
    this.validate();
  }

  /**
   * Make macOS list the app and show its own prompt (docs/system-design/recording.md).
   * It shares the single enumeration slot, so it waits for a pending validation.
   */
  private promptOnce(): void {
    if (this.prompted || this.inFlight) return;
    this.prompted = true;
    this.enumerate("prompt");
  }

  /**
   * Stage 2: one request at a time, a UI deadline, and a backoff after
   * failure, so a transient failure (e.g. a wedged capture service after sleep)
   * still heals without user action. Success is cached.
   */
  private validate(): void {
    if (this.retry) return;
    if (!this.relaunchRequired && !this.deadline) {
      this.deadline = setTimeout(() => this.overdue(), this.validateTimeoutMs);
    }
    if (this.inFlight) return;
    this.enumerate("validate");
  }

  /** The validation is unanswered: guide the user to relaunch, but keep owning the request. */
  private overdue(): void {
    this.deadline = undefined;
    if (!this.running || this.validated) return;
    if (!this.isGranted()) {
      this.check();
      return;
    }
    // The slot may still hold the prompt call, in which case no validation was ever sent: the log says which waits.
    this.log(this.inFlight?.purpose === "prompt"
      ? `permission: the prompt call is unanswered after ${this.validateTimeoutMs} ms, so no validation was sent; no new request until it settles`
      : `permission: validation unanswered after ${this.validateTimeoutMs} ms; no new request until it settles`);
    this.relaunchRequired = true;
    this.emit({ granted: false, needsRelaunch: true });
  }

  private enumerate(purpose: Enumeration["purpose"]): void {
    const request: Enumeration = { purpose, generation: this.generation };
    this.inFlight = request;
    let pending: Promise<number>;
    try {
      pending = this.countScreens();
    } catch (cause) {
      pending = Promise.reject(cause);
    }
    pending.then(
      (count) => this.settle(request, { count }),
      (cause: unknown) => this.settle(request, { cause }),
    );
  }

  private settle(request: Enumeration, outcome: { count: number } | { cause: unknown }): void {
    // Only a request's own settlement frees the slot.
    if (this.inFlight === request) this.inFlight = undefined;
    if (request.purpose === "prompt") {
      this.log("count" in outcome
        ? `permission: prompt call returned ${outcome.count} screen(s) without a grant`
        : `permission: prompt call refused as expected: ${String(outcome.cause)}`);
      // A grant that arrived meanwhile is validated now that the slot is free.
      this.check();
      return;
    }
    if (!this.running || request.generation !== this.generation) {
      this.log(`permission: ignored a superseded validation (${"count" in outcome ? `${outcome.count} screen(s)` : String(outcome.cause)})`);
      this.check();
      return;
    }
    // The grant may have been withdrawn while we were waiting.
    if (!this.isGranted()) {
      this.check();
      return;
    }
    this.clearDeadline();
    const ok = "count" in outcome && outcome.count > 0;
    this.log(
      "cause" in outcome ? `permission: validation failed: ${String(outcome.cause)}`
        : ok ? `permission: granted and capture sees ${outcome.count} screen(s)`
        : "permission: OS reports granted but capture sees no screens",
    );
    this.validated = ok;
    this.relaunchRequired = !ok;
    if (ok) {
      this.retryDelayMs = this.intervalMs;
      this.emit({ granted: true, needsRelaunch: false });
      return;
    }
    this.emit({ granted: false, needsRelaunch: true });
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(delay * 2, this.retryMaxMs);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.check();
    }, delay);
  }

  private clearDeadline(): void {
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = undefined;
  }

  private clearRetry(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
  }

  private emit(status: PermissionStatus): void {
    if (this.last && this.last.granted === status.granted && this.last.needsRelaunch === status.needsRelaunch) {
      return;
    }
    this.last = status;
    this.onChange(status);
  }
}
