/**
 * The settings window (docs/system-design/desktop.md): one sandboxed panel
 * that opens from the tray, stays open while the user changes preferences,
 * and never becomes a second source of truth.
 *
 * Main owns every decision. The panel receives a rendered view and returns a
 * group/choice id; this class validates the sender, resolves the id against a
 * freshly built model and hands the resulting action to the same handler the
 * tray uses. Closing the window does not quit the menu-bar app.
 */
import { DEFAULT_SETTINGS_SIZE, MIN_SETTINGS_SIZE, fitSettingsSize, restoredPosition, type SettingsWindowState, type WindowPosition, type WindowSize } from "./settings-window-state";
import { BrowserWindow, app, ipcMain, screen, type BaseWindow, type BrowserWindowConstructorOptions, type IpcMainInvokeEvent, type Rectangle, type WebContents } from "electron";
import path from "node:path";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { isShareStutter, shareStutterLine } from "../../shared/share-stutter";
import { FULL_SCREEN_STEPS, SETTINGS_CHANNELS, SHORTCUT_CAPTURE_TIMEOUT_MS, ZOOM_STEPS, isFolderChoice, isMoveChoice, isRenameChoice, type FolderChoice, type MoveChoice, type RenameChoice, type SettingsChoiceResult, type SettingsTab, type SettingsView } from "../../shared/settings-panel";
import { fileNameProblemText, fileNameTemplateProblem, folderProblemText, type FolderProblem } from "../../shared/file-name";
import type { MoveFailure, MoveProblem, RenameProblem } from "../library/recordings-library";
import { formatBytes } from "../../shared/quality";
import type { FailureHelp, FailureHelpAction } from "../../shared/settings-panel";
import { FAILURE_HELP_ACTIONS, isShareChoice, type ShareChoice } from "../../shared/settings-panel";
import type { RecordingState } from "../../shared/state";

import { proposesHotkey, settingsAction, settingsChecked, settingsView } from "./settings-model";
import { TRAFFIC_LIGHT_POSITION } from "../../shared/window-controls";
import { preferencesUnlocked } from "../recording/recording-lock";
import { validateAccelerator, isSettingsShortcut, SETTINGS_SHORTCUT_RESERVED } from "../../shared/hotkey";
import { sentences, translate, type Language } from "../../shared/i18n";
import { originalDragNote } from "../../shared/versions";
import { ZOOM_KEYS } from "../../shared/shortcut-catalog";
import { isFullScreenChoice, type FullScreenChoice, type PlaybackEdit } from "../../shared/video-player";
import { isEditorChoice, type EditorChoice } from "../../shared/editing";
import type { VideoFullScreen } from "../library/video-fullscreen";
import type { WindowFullScreen } from "./window-full-screen";
import type { AppAction, AppContext } from "../app/ui-model";

const HISTORY_PAGE_ROWS = 50;
/** Escapes this soon after a video's fullscreen ended belong to the press that ended it. */
const FULLSCREEN_ESCAPE_QUIET_MS = 1000;
export { ZOOM_STEPS };
export type ZoomRequest = "in" | "out" | "reset";
/** The step a zoom request lands on from `current`, which may lie between steps (a value saved by another version). */
export function nextZoom(current: number, request: ZoomRequest): number {
  if (request === "reset") return 1;
  const steps = request === "in" ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
  return steps.find(step => request === "in" ? step > current + 0.001 : step < current - 0.001) ?? steps.at(-1)!;
}
/** The zoom key a keyboard event is, by the key it types: ⌘= or ⌘+ zooms in (with or without Shift), ⌘- out, ⌘0 resets. */
export function zoomRequest(input: { type: string; key: string; meta: boolean; control: boolean; alt: boolean }, platform: NodeJS.Platform): ZoomRequest | undefined {
  const command = platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  if (input.type !== "keyDown" || !command || input.alt) return undefined;
  const has = (keys: readonly string[]): boolean => keys.includes(input.key);
  return has(ZOOM_KEYS.in) ? "in" : has(ZOOM_KEYS.out) ? "out" : has(ZOOM_KEYS.reset) ? "reset" : undefined;
}
/**
 * The one description of the Settings window, for the app and for the Settings fixture alike, so the fixture's
 * screenshots show the window the app opens (same frame, same content size) and cannot drift from it: `size`
 * is fitted to `workArea` and placed at `position` when it is given and still on it (`restoredPosition`), else centred
 * in it, and the minimum follows `MIN_SETTINGS_SIZE` within it.
 */
export function settingsWindowOptions(options: {
  platform: NodeJS.Platform; preloadPath: string; title: string; size: WindowSize; workArea: Rectangle; position?: WindowPosition;
}): BrowserWindowConstructorOptions & WindowSize {
  const { workArea } = options;
  const size = fitSettingsSize(options.size, workArea);
  const placed = restoredPosition(options.position, size, workArea);
  return {
    ...size,
    x: placed?.x ?? Math.round(workArea.x + (workArea.width - size.width) / 2),
    y: placed?.y ?? Math.round(workArea.y + (workArea.height - size.height) / 2),
    minWidth: Math.min(MIN_SETTINGS_SIZE.width, workArea.width),
    minHeight: Math.min(MIN_SETTINGS_SIZE.height, workArea.height),
    show: false,
    title: options.title,
    // Zoom and full screen stay the system's own (2026-10-08, the maintainer's request): the green button, a double
    // click on the page's drag regions as System Settings says, Window → Zoom and View → Toggle Full Screen.
    // macOS: the sidebar runs to the top edge with the window controls inset in it; the page draws
    // its own drag region and keeps the title for the window list and accessibility. Elsewhere the native frame stays.
    // A recording played full screen moves the window over the whole display, the menu bar's strip too, which macOS
    // otherwise keeps a window out of (window-full-screen.ts, issue #88).
    ...(options.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION }, enableLargerThanScreen: true } : {}),
    webPreferences: {
      preload: options.preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  };
}
/** How long a painted page that never reports its content may stay hidden: a broken page still opens. */
const REVEAL_FALLBACK_MS = 1000;
/** How long main's delay is watched after Share… is asked to open: past its answer, the wait and the longest morph. */
const SHARE_WATCH_MS = 3000;

export interface SettingsWindowOptions {
  state: () => RecordingState;
  context: () => AppContext;
  /**
   * The same handler the tray uses; it re-checks the recording state itself.
   * An action with no committed value reports its own outcome as a boolean;
   * anything else is judged by whether the requested choice is committed now.
   */
  act: (action: AppAction) => Promise<boolean | void>;
  capture?: (armed: boolean) => void;
  geometry?: Pick<SettingsWindowState, "size" | "save"> & Partial<Pick<SettingsWindowState, "flush" | "zoom" | "saveZoom" | "position" | "savePosition">>;
  /** Renames a listed recording (recordings-library.ts `rename`): its new id, or why it was not renamed. */
  rename?: (id: string, name: string) => Promise<{ id: string } | { problem: RenameProblem; failure?: MoveFailure }>;
  /** Moves a listed recording into a listed folder, or with `null` into the output folder (recordings-library.ts `move`). */
  move?: (id: string, folder: string | null) => Promise<{ id: string } | { problem: MoveProblem; failure?: MoveFailure }>;
  /**
   * Share… for a listed recording (plan 100 step 3): opened, dragged, copied or saved; true when it took effect, or why
   * not (a version still being prepared for a drag, one that could not be made, a save not chosen).
   */
  share?: (contents: WebContents, id: string, choice: ShareChoice) => Promise<true | { problem: "preparing" | "failed" | "cancelled" }>;
  /** A way out offered beside a failure (plan 100): System Settings' Storage, RecordStuff's data folder, or its log. */
  help?: (action: FailureHelpAction) => Promise<boolean>;
  /** The edit view's actions for a listed recording (plan 085): resolves whether the action took effect. */
  edit?: (id: string, choice: EditorChoice) => Promise<boolean>;
  /** The recording's open edit as the full-screen viewer plays it, when its edit view is open (2026-10-27). */
  editPlayback?: (id: string) => Promise<PlaybackEdit | undefined>;
  /** The Recordings tab's folder actions (recordings-library.ts): the folder made or renamed, or why not. */
  folders?: {
    create: (name: string) => Promise<{ folder: string } | { problem: FolderProblem }>;
    rename: (folder: string, name: string) => Promise<{ folder: string } | { problem: FolderProblem; failure?: MoveFailure }>;
    remove: (folder: string) => Promise<true | { problem: FolderProblem }>;
    /** Remembers the category shown (`undefined` every recording, `null` Uncategorized) across windows and launches. */
    show: (folder: string | null | undefined) => Promise<true | { problem: FolderProblem }>;
    favorite: (folder: string, favorite: boolean) => Promise<true | { problem: FolderProblem }>;
  };
  /** The window is about to be shown: on macOS the app becomes a Dock app with its menus while it is open (app-menu.ts). */
  opened?: () => void;
  /** The window was shown or regained focus: what it lists from disk may have changed meanwhile. */
  activated?: () => void;
  /** The window closed or its page died: nothing needs to follow the disk for it any more. */
  closed?: () => void;
  /**
   * Starts dragging a listed recording out of the page: its Video, or with `original` (⌥-drag) the recording as made
   * (plan 100); false when it is no longer listed, and why not when its Video is still being prepared or failed.
   */
  drag?: (contents: WebContents, id: string, original: boolean) => Promise<boolean | { problem: "preparing" | "failed" }>;
  /** Plays a listed recording full screen in a window of its own (video-fullscreen.ts). */
  fullScreen?: Pick<VideoFullScreen, "play" | "close"> & Partial<Pick<VideoFullScreen, "prepare">>;
  /** Plays a recording full screen in this window itself, the video going on (issue #88, window-full-screen.ts). */
  windowFullScreen?: Pick<WindowFullScreen, "enter" | "leave" | "drawn" | "end" | "left" | "isActive" | "blurred" | "focused" | "dispose">;
  /**
   * A quit has begun. `context().quitting` says so only 300 ms later, for the tray's sake; what this window opens
   * itself, rather than through `act`, which refuses at once, asks this.
   */
  quitRequested?: () => boolean;
  /**
   * The page has the camera preview in sight, or `undefined`: no page has (plan 075 step 7). Also told when the
   * window closes, its page dies or RecordStuff is hidden.
   */
  cameraPreview?: (page: WebContents | undefined) => void;
  /**
   * The page shows the Recording tab's Input level in a focused window, or `undefined` (plan 079, D1): cleared when the
   * window loses focus, closes or its page dies, and given again when it regains focus.
   */
  microphoneLevel?: (page: WebContents | undefined) => void;
  /** The window is in sight, or no longer is (plan 079, D2): the device list is followed only while it is. */
  monitor?: (open: boolean) => void;
  /** The page has the Recording Studio's meters in sight, or `undefined` (plan 075, D19); cleared as `cameraPreview` is. */
  levels?: (page: WebContents | undefined) => void;
  /** The Recording Studio is open in a window in sight, or not (plan 075, D20); told closed as `levels` is cleared. */
  studio?: (open: boolean) => void;
  /** Whether Share… versions are being made or wait to be (sharing.ts `working`), for a stutter's log line. */
  sharePreparing?: () => boolean;
  log?: (message: string) => void;
  /** A development run's renderer server (electron-vite), never a packaged App's (startup-guard.ts `packaged`). */
  devUrl?: string | undefined;
}

/**
 * One custom-shortcut capture. The object is its ownership token: only the
 * window that armed it, its own timeout, or the request sent from it can end
 * it, so a late event from an older window never ends a newer capture.
 */
interface CaptureLease {
  readonly window: BrowserWindow;
  readonly timer: ReturnType<typeof setTimeout>;
  submitted?: boolean;
}

export class SettingsWindow {
  private resultFocus = 0;
  private revision = 0;
  /** Failure rows sent to the page; "Show more failures" pages through the rest until the window closes. */
  private historyLimit = HISTORY_PAGE_ROWS;
  private resultEntry = false;
  private entryTab: SettingsTab = "failures";
  /** The recording the last Recordings entry brings into view; sent with that entry's token only. */
  private libraryFocus: string | undefined;
  /** Holds both global shortcuts suspended; never held by a pending save. */
  private lease: CaptureLease | undefined;
  private captureTimedOut = false;
  private window: BrowserWindow | undefined;
  /** Until when Escape is dropped: a second after a video's fullscreen ended. */
  private escapeQuietUntil = 0;
  /** Hidden by Hide RecordStuff until it is opened again: a first paint still pending must not show it (review pass 2, F2). */
  private hiddenByUser = false;
  /** The current window was shown with its content; before that, its own reveal shows it. */
  private painted = false;
  /** Shows the current window once its page reports its first content, or `ready-to-show` plus a fallback. */
  private reveal: (() => void) | undefined;
  /** The last show asked for the window without taking the keys from the app in use (a recording's start). */
  private inactive = false;
  /** Shown inactive: the app takes its Dock icon and menus (`opened`) only once the user clicks into the window. */
  private openedOnFocus = false;
  private resizeTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSize: WindowSize | undefined;
  private currentZoom: number | undefined;
  /** One save at a time, in request order: a queued request is never a failure. */
  private queue: Promise<unknown> = Promise.resolve();
  /** What the current page asked to watch (plan 075), given again when its window is shown. */
  private watched = { preview: false, levels: false, studio: false, microphoneLevel: false };
  /** The last view the page received by any route; an identical refresh is not pushed again. */
  private delivered: string | undefined;
  /**
   * Main's event-loop delay from Share… being asked to open until the page's stutter report or `SHARE_WATCH_MS`
   * (share-stutter.ts): whether main was busy while the panel grew.
   */
  private shareWatch: { delay: IntervalHistogram; timer: ReturnType<typeof setTimeout> } | undefined;

  constructor(private readonly options: SettingsWindowOptions) {
    const authorize = (event: IpcMainInvokeEvent): BrowserWindow => {
      const window = this.window;
      const contents = window?.webContents;
      if (!window || !contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
        throw new Error("Invalid settings sender");
      }
      return window;
    };
    ipcMain.handle(SETTINGS_CHANNELS.zoom, (event, request: unknown) => {
      authorize(event);
      if (request !== "in" && request !== "out" && request !== "reset") throw new Error("Invalid zoom request");
      this.zoom(request);
    });
    ipcMain.handle(SETTINGS_CHANNELS.capture, (event, armed: unknown) => {
      const window = authorize(event);
      if (armed === false) this.release(this.leaseOf(window));
      else if (armed === true && !this.lease && window.isFocused() && preferencesUnlocked(this.options.state()) && !this.quitStarted()) {
        this.captureTimedOut = false;
        const lease: CaptureLease = { window, timer: setTimeout(() => {
          if (this.lease !== lease) return;
          this.captureTimedOut = !lease.submitted;
          this.release(lease);
          this.refresh();
        }, SHORTCUT_CAPTURE_TIMEOUT_MS) };
        this.lease = lease;
        this.options.capture?.(true);
      }
      return this.deliver(this.view());
    });
    ipcMain.handle(SETTINGS_CHANNELS.ready, (event) => {
      authorize(event);
      this.reveal?.();
    });
    ipcMain.handle(SETTINGS_CHANNELS.read, (event) => {
      authorize(event);
      return this.deliver(this.view());
    });
    ipcMain.handle(SETTINGS_CHANNELS.cameraPreview, (event, watching: unknown) => {
      const window = authorize(event);
      if (typeof watching !== "boolean") throw new Error("Invalid camera preview request");
      this.watched.preview = watching;
      this.options.cameraPreview?.(watching && window.isVisible() ? window.webContents : undefined);
    });
    ipcMain.handle(SETTINGS_CHANNELS.watchLevels, (event, watching: unknown) => {
      const window = authorize(event);
      if (typeof watching !== "boolean") throw new Error("Invalid levels request");
      this.watched.levels = watching;
      this.options.levels?.(watching && window.isVisible() ? window.webContents : undefined);
    });
    ipcMain.handle(SETTINGS_CHANNELS.watchMicrophoneLevel, (event, watching: unknown) => {
      const window = authorize(event);
      if (typeof watching !== "boolean") throw new Error("Invalid microphone level request");
      this.watched.microphoneLevel = watching;
      this.options.microphoneLevel?.(watching && window.isVisible() && window.isFocused() ? window.webContents : undefined);
    });
    ipcMain.handle(SETTINGS_CHANNELS.watchStudio, (event, open: unknown) => {
      const window = authorize(event);
      if (typeof open !== "boolean") throw new Error("Invalid studio request");
      this.watched.studio = open;
      this.options.studio?.(open && window.isVisible());
    });
    ipcMain.handle(SETTINGS_CHANNELS.shareStutter, (event, report: unknown) => {
      authorize(event);
      if (!isShareStutter(report)) throw new Error("Invalid share stutter report");
      const delay = report.opening ? this.shareWatch?.delay : undefined;
      const mainLongestMs = delay ? delay.max / 1e6 : undefined;
      this.endShareWatch();
      this.log(shareStutterLine(report, { upMs: process.uptime() * 1000, preparing: this.options.sharePreparing?.() ?? false, mainLongestMs }));
    });
    ipcMain.handle(SETTINGS_CHANNELS.fullScreen, async (event, step: unknown) => {
      const window = authorize(event);
      if (typeof step !== "string" || !(FULL_SCREEN_STEPS as readonly string[]).includes(step)) throw new Error("Invalid full screen step");
      const fullScreen = this.options.windowFullScreen;
      if (!fullScreen) return false;
      if (step === "drawn") { fullScreen.drawn(window); return true; }
      if (step === "leave") {
        // An Escape pressed again as it leaves would otherwise close the player it returns to.
        this.escapeQuietUntil = Date.now() + FULLSCREEN_ESCAPE_QUIET_MS;
        return fullScreen.leave(window);
      }
      // Nothing new opens while a quit runs or the window is hidden.
      if (this.quitStarted() || this.hiddenByUser || !window.isVisible()) return false;
      // The size it was just given is saved now: the full screen's own resizes drop a save still waiting (review, 2026-12-08).
      this.flushSize();
      // Escape is quiet a second after a full screen ends; a new one answers it at once, from its first frame, and a
      // refused one leaves the quiet as it was (review, 2026-12-08).
      const quiet = this.escapeQuietUntil;
      if (!fullScreen.isActive(window)) this.escapeQuietUntil = 0;
      const entered = fullScreen.enter(window);
      if (!entered && this.escapeQuietUntil === 0) this.escapeQuietUntil = quiet;
      return entered;
    });
    ipcMain.handle(SETTINGS_CHANNELS.choose, (event, group: unknown, choice: unknown) => {
      const window = authorize(event);
      if (group === "history" && choice === "more") {
        this.historyLimit += HISTORY_PAGE_ROWS;
        return this.deliver({ view: this.view(), applied: true });
      }
      // A result action waits for durable history; it must not hold preference saves or shortcut capture.
      if (typeof group === "string" && group.startsWith("recordingResult:")) return this.applyResult(group, choice, window);
      // Full screen answers when the viewer leaves it, with where the video is then.
      if (typeof group === "string" && group.startsWith("recordingFile:") && isFullScreenChoice(choice)) return this.playFullScreen(group, choice, window);
      if (typeof group === "string" && group.startsWith("recordingFile:") && isRenameChoice(choice)) return this.applyRename(group, choice, window);
      if (typeof group === "string" && group.startsWith("recordingFile:") && isMoveChoice(choice)) return this.applyMove(group, choice, window);
      if (group === "libraryFolder") return this.applyFolder(choice, window);
      if (group === "failureHelp") return this.applyHelp(choice, window);
      if (typeof group === "string" && group.startsWith("recordingShare:")) return this.applyShare(group, choice, window);
      // The edit view (plan 085): files, never preferences; an export answers once started and reports by the view.
      if (typeof group === "string" && group.startsWith("recordingEdit:")) return this.applyEdit(group, choice, window);
      // A recording's actions touch files, not preferences, and a drag must start while the pointer is still down.
      if (typeof group === "string" && group.startsWith("recordingFile:")) return this.applyFile(group, choice, window);
      // The Recordings tab's layout and Undo: no recording lock, no shortcut capture, nothing to wait behind.
      if (group === "library") return this.applyLibrary(choice, window);
      // Completing a request ends the capture it was sent from, never a later one.
      const lease = this.leaseOf(window);
      if (group === "hotkey") {
        this.captureTimedOut = false;
        if (lease) lease.submitted = true;
      }
      const run = this.queue.then(() => this.apply(group, choice, lease, window));
      this.queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    });
  }

  showRecordingResult(): void {
    this.showEntry("failures");
  }

  /** The shortcut-failure banner's entry: General, where the shortcut card is. */
  showShortcut(): void {
    this.showEntry("general");
  }

  /** Help → Keyboard Shortcuts (app-menu.ts): the list of every shortcut (plan 073). */
  showShortcutList(): void {
    this.showEntry("shortcuts");
  }

  /** A saved recording's entry, from its notification: Recordings, with that recording in view when listed. */
  showLibrary(fileId?: string): void {
    this.libraryFocus = fileId;
    this.showEntry("library");
  }

  /**
   * The Recording Studio (plan 075, D19), from the tray and the Camera section's link; `inactive` as a recording starts
   * with Open Recording Studio when recording starts on (2026-10-28), so the app being recorded keeps the keys.
   */
  showStudio(inactive = false): void {
    this.showEntry("studio", inactive);
  }

  /** The capture-warning banner's entry: Recording, where the resolution warning is shown. */
  showRecording(): void {
    this.showEntry("recording");
  }

  /** An explicit entry: a new token makes the page select `tab` once, however it was left. */
  private showEntry(tab: SettingsTab, inactive = false): void {
    this.entryTab = tab;
    this.resultFocus++;
    this.show(true, inactive);
  }

  /**
   * Hide RecordStuff (⌘H, app-menu.ts): the window goes out of sight as it is, and comes back as it was the next
   * time it is opened. A shortcut being recorded is let go, and a video playing full screen for it ends. A window in
   * full screen leaves it first, as macOS leaves an empty Space behind a hidden one; it comes back windowed.
   * Resolves once the window is out of sight, or false when it was opened again first.
   */
  hide(): Promise<boolean> {
    this.options.fullScreen?.close();
    const window = this.window;
    if (!window || window.isDestroyed()) return Promise.resolve(true);
    this.endFullScreen(window);
    this.hiddenByUser = true;
    this.release(this.leaseOf(window));
    this.options.cameraPreview?.(undefined);
    this.options.levels?.(undefined);
    this.options.studio?.(false);
    // The player stops first: hidden, RecordStuff has no Dock icon, and a sound from nowhere would be hard to trace.
    window.webContents.send(SETTINGS_CHANNELS.hidden);
    if (!window.isFullScreen()) {
      window.hide();
      return Promise.resolve(true);
    }
    return new Promise(resolve => {
      const done = (): void => {
        window.removeListener("leave-full-screen", done);
        window.removeListener("closed", done);
        if (window.isDestroyed()) return resolve(true);
        if (this.window !== window || !this.hiddenByUser) return resolve(false);
        window.hide();
        resolve(true);
      };
      window.once("leave-full-screen", done);
      window.once("closed", done);
      window.setFullScreen(false);
    });
  }

  /**
   * `inactive` (2026-10-28): shown over other windows without making RecordStuff the active app, so the keys stay with
   * the app in use; the Dock icon and the app's menus come once the user clicks into the window (opened, below).
   */
  show(resultEntry = false, inactive = false): void {
    this.hiddenByUser = false;
    this.resultEntry = resultEntry;
    this.inactive = inactive;
    this.openedOnFocus = inactive;
    // A menu-bar app has no Dock icon, so showing a window does not bring the
    // app forward on its own; without this the panel can open behind the
    // frontmost app, the same reason index.ts focuses before a file dialog.
    if (!inactive) this.options.opened?.();
    // A video played full screen from this window starts from a page already loaded (video-fullscreen.ts).
    this.options.fullScreen?.prepare?.();
    if (process.platform === "darwin" && !inactive) app.focus({ steal: true });
    this.options.activated?.();
    const existing = this.window;
    if (existing && !existing.isDestroyed()) {
      // A window still loading would show blank; its own reveal shows it. Inactive, a window in sight stays as it is and a
      // minimized one stays minimized: only a hidden one is brought back, without the keys.
      if (this.painted) {
        if (inactive) {
          if (!existing.isVisible() && !existing.isMinimized()) existing.showInactive();
        } else {
          if (existing.isMinimized()) existing.restore();
          existing.show();
          existing.focus();
        }
      }
      this.refresh();
      return;
    }
    // A new window starts from the first page, however far the previous one paged.
    this.historyLimit = HISTORY_PAGE_ROWS;
    const view = this.view();
    // Where it was last, on the display it lay on (2026-10-26, the maintainer's request); a new window, or one whose
    // display has gone, opens centred on the display under the pointer, as before.
    const savedSize = this.options.geometry?.size ?? DEFAULT_SETTINGS_SIZE, saved = this.options.geometry?.position;
    const display = saved ? screen.getDisplayMatching({ ...saved, ...savedSize }) : undefined;
    const position = display && restoredPosition(saved, fitSettingsSize(savedSize, display.workArea), display.workArea) ? saved : undefined;
    const workArea = position ? display!.workArea : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const options = settingsWindowOptions({ platform: process.platform, preloadPath: path.join(__dirname, "../preload/settings.js"),
      title: view.title, size: savedSize, workArea, ...(position ? { position } : {}) });
    const size = { width: options.width, height: options.height };
    const madeAt = performance.now();
    const window = new BrowserWindow(options);
    this.window = window;
    this.painted = false;
    this.delivered = undefined;
    let lastSize = size;
    window.on("resize", () => {
      if (window.isMinimized()) return;
      // A zoomed or full-screen window is not the size to reopen at; its animation's sizes are dropped with it.
      if (window.isMaximized() || window.isFullScreen() || this.playingFullScreen(window)) {
        clearTimeout(this.resizeTimer);
        this.pendingSize = undefined;
        return;
      }
      const [width, height] = window.getSize();
      if (width === undefined || height === undefined) return;
      if (width === lastSize.width && height === lastSize.height) return;
      lastSize = { width, height };
      this.pendingSize = lastSize;
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.flushSize(), 250);
    });
    // Where it is, for the next window: saved once a move settles and as it closes; a zoomed or full-screen window's
    // place is not one to reopen at.
    const place = (): void => {
      if (window.isDestroyed() || window.isMinimized() || window.isMaximized() || window.isFullScreen() || this.playingFullScreen(window)) return;
      const [x, y] = window.getPosition();
      if (x !== undefined && y !== undefined) this.options.geometry?.savePosition?.({ x, y });
    };
    let moveTimer: ReturnType<typeof setTimeout> | undefined;
    window.on("move", () => { clearTimeout(moveTimer); moveTimer = setTimeout(place, 250); });
    // A recording full screen in it ends while the window still lives: once `closed`, Electron skips what would give the
    // menu bar and the Dock back (review, 2026-12-08).
    window.on("close", () => { clearTimeout(moveTimer); this.endFullScreen(window); place(); });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    // `ready-to-show` is the first frame, painted before the page has read its view, so
    // showing then flashes an empty window; the page reports when its content is painted.
    let revealTimer: ReturnType<typeof setTimeout> | undefined;
    const reveal = (): void => {
      clearTimeout(revealTimer);
      if (this.window !== window || this.painted || window.isDestroyed()) return;
      this.painted = true;
      // When the window opens with its content, measured from its making (plan 076 step 4: a renderer started ahead of
      // time, or none).
      this.options.log?.(`settings: window shown ${Math.round(performance.now() - madeAt)} ms after it was made`);
      // Painted while hidden: it stays hidden, and the next open shows it as it is.
      if (this.hiddenByUser) return;
      if (this.inactive) {
        window.showInactive();
        return;
      }
      window.show();
      window.focus();
    };
    this.reveal = reveal;
    window.once("ready-to-show", () => {
      if (this.window === window && !this.painted) revealTimer = setTimeout(reveal, REVEAL_FALLBACK_MS);
    });
    window.on("blur", () => {
      // A recording full screen in it steps down for the app now in front (⌘Tab), and back up with the focus.
      this.options.windowFullScreen?.blurred(window);
      this.release(this.leaseOf(window));
      // The meter reads the microphone only for a window in front (plan 079, D1).
      if (this.window === window && this.watched.microphoneLevel) this.options.microphoneLevel?.(undefined);
      this.refresh();
    });
    // Escapes pressed again as a video's fullscreen ends, and a held Escape's repeats, never reach the page:
    // Chromium turned one into a close request that shut the player without a keydown the page could refuse, and
    // the next one closed the window (2026-10-04, traced on the built app). Main drops them before the page, the
    // dialog and the menu see them.
    window.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape" && (input.isAutoRepeat || Date.now() < this.escapeQuietUntil)) event.preventDefault();
      // ⌘+, ⌘- and ⌘0 zoom this window's page on every platform; the View menu shows the same keys without binding them.
      // While the shortcut editor records they are candidates like any other chord, so the page must receive them.
      const zoom = this.leaseOf(window) ? undefined : zoomRequest(input, process.platform);
      if (zoom) { event.preventDefault(); this.zoom(zoom); }
    });
    // Zoom is this window's alone: by default Chromium shares it with every page of the same origin, the full-screen
    // video and the countdown overlay included.
    window.webContents.setZoomMode("isolated");
    window.webContents.setZoomFactor(this.zoomFactor());
    window.webContents.on("did-finish-load", () => { if (!window.isDestroyed()) window.webContents.setZoomFactor(this.zoomFactor()); });
    window.on("focus", () => {
      this.options.windowFullScreen?.focused(window);
      if (this.window !== window) return;
      if (this.openedOnFocus) {
        this.openedOnFocus = false;
        this.options.opened?.();
      }
      if (this.watched.microphoneLevel && window.isVisible()) this.options.microphoneLevel?.(window.webContents);
      this.options.activated?.();
    });
    // The device list is followed while the window is in sight (plan 079, D2).
    window.on("hide", () => { if (this.window === window) this.options.monitor?.(false); });
    // A page can ask to watch before its window is shown (a new window opened at the Recording Studio, or one shown
    // again after Hide RecordStuff): what it asked for is given once it is in sight.
    window.on("show", () => {
      if (this.window !== window || window.isDestroyed()) return;
      this.options.monitor?.(true);
      if (this.watched.preview) this.options.cameraPreview?.(window.webContents);
      if (this.watched.levels) this.options.levels?.(window.webContents);
      if (this.watched.studio) this.options.studio?.(true);
    });
    // A dead page cannot be revived in place; the next show creates a fresh
    // window instead. No automatic reload, so a page that keeps crashing
    // cannot loop.
    window.webContents.on("render-process-gone", (_event, details) => {
      this.log(`settings window: renderer gone (${details.reason}); disposing the window`);
      this.retire(window);
      if (!window.isDestroyed()) window.destroy();
    });
    // Minimised on macOS while a recording plays full screen in it (⌘M still minimises a window that may not be, and
    // Minimize All reaches it too; desktop round, 2026-12-08): it ends as with Hide, and comes back from the Dock windowed.
    // Not on Windows, where leaving the system's full screen as the window minimises would show it again (review,
    // 2026-12-08): there it stays full screen and comes back so.
    if (process.platform === "darwin") window.on("minimize", () => this.endFullScreen(window));
    // Taken out of full screen by the system while a recording plays full screen in it: the page lays out windowed.
    window.on("leave-full-screen", () => {
      if (this.options.windowFullScreen?.left(window) && !window.isDestroyed()) window.webContents.send(SETTINGS_CHANNELS.fullScreenEnded);
    });
    window.on("closed", () => {
      clearTimeout(revealTimer);
      this.flushSize();
      this.retire(window);
    });
    // The panel needs a language before it can read anything, so that it can
    // report a failed read in the user's language.
    const devUrl = this.options.devUrl;
    const loading = devUrl
      ? window.loadURL(`${new URL("settings.html", devUrl).href}?lang=${view.language}`)
      : window.loadFile(path.join(__dirname, "../renderer/settings.html"), { query: { lang: view.language } });
    void loading.catch((cause: unknown) => {
      this.log(`settings window: load failed: ${String(cause)}`);
      if (!window.isDestroyed()) window.destroy();
    });
  }

  /**
   * Push the current projection; a closed panel needs nothing. Many events
   * refresh without changing what the panel shows (display metrics, a state
   * the panel does not project), so a view identical to the last one the page
   * received is not sent: the page would only redo its reconciliation.
   */
  refresh(): void {
    if (!preferencesUnlocked(this.options.state())) this.release(this.lease);
    const window = this.window;
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
    const view = this.view();
    const serialized = JSON.stringify({ ...view, revision: undefined });
    if (serialized === this.delivered) return;
    this.delivered = serialized;
    window.setTitle(view.title);
    window.webContents.send(SETTINGS_CHANNELS.changed, view);
  }

  /** A view returned by an invoke: the page renders it, so it is what the page holds now. */
  private deliver<T extends SettingsView | SettingsChoiceResult>(result: T, recipient = this.window): T {
    if (recipient === this.window) this.delivered = JSON.stringify({ ...("view" in result ? result.view : result), revision: undefined });
    return result;
  }

  destroy(): void {
    this.flushSize();
    this.delivered = undefined;
    this.release(this.lease);
    ipcMain.removeHandler(SETTINGS_CHANNELS.capture);
    ipcMain.removeHandler(SETTINGS_CHANNELS.read);
    ipcMain.removeHandler(SETTINGS_CHANNELS.ready);
    ipcMain.removeHandler(SETTINGS_CHANNELS.choose);
    ipcMain.removeHandler(SETTINGS_CHANNELS.zoom);
    ipcMain.removeHandler(SETTINGS_CHANNELS.cameraPreview);
    ipcMain.removeHandler(SETTINGS_CHANNELS.watchLevels);
    ipcMain.removeHandler(SETTINGS_CHANNELS.watchMicrophoneLevel);
    ipcMain.removeHandler(SETTINGS_CHANNELS.watchStudio);
    ipcMain.removeHandler(SETTINGS_CHANNELS.shareStutter);
    this.endShareWatch();
    ipcMain.removeHandler(SETTINGS_CHANNELS.fullScreen);
    this.options.windowFullScreen?.dispose();
    this.window?.destroy();
    this.window = undefined;
  }

  async flush(): Promise<void> { this.flushSize(); await this.options.geometry?.flush?.(); }

  /** The saved zoom, or 100%. */
  private zoomFactor(): number { return this.currentZoom ?? this.options.geometry?.zoom ?? 1; }

  /** Zooms the open window's page one step in or out, or back to 100% (⌘+, ⌘-, ⌘0 and the View menu), and remembers it. */
  zoom(request: ZoomRequest): void {
    const window = this.window;
    const factor = nextZoom(this.zoomFactor(), request);
    this.currentZoom = factor;
    this.options.geometry?.saveZoom?.(factor);
    if (window && !window.isDestroyed()) {
      window.webContents.setZoomFactor(factor);
      window.webContents.send(SETTINGS_CHANNELS.zoomChanged, {
        factor, canZoomIn: factor < ZOOM_STEPS.at(-1)!, canZoomOut: factor > ZOOM_STEPS[0],
      });
    }
  }

  private flushSize(): void {
    clearTimeout(this.resizeTimer);
    this.resizeTimer = undefined;
    if (this.pendingSize) {
      this.options.geometry?.save(this.pendingSize);
      this.pendingSize = undefined;
    }
  }

  private view(): SettingsView {
    const view = settingsView(this.options.state(), { ...this.options.context(), historyLimit: this.historyLimit });
    view.revision = ++this.revision;
    view.resultFocus = this.resultEntry ? this.resultFocus : 0;
    if (this.resultEntry && this.entryTab !== "failures") view.entryTab = this.entryTab;
    if (this.resultEntry && this.entryTab === "library" && this.libraryFocus) view.libraryFocus = this.libraryFocus;
    const shortcut = view.groups.find(group => group.kind === "shortcut");
    if (shortcut) {
      shortcut.capturing = this.lease !== undefined;
      if (this.captureTimedOut) shortcut.captureTimedOut = true;
      // Capture suspends the registration; that is not a failure to report or retry.
      if (this.lease) { delete shortcut.diagnostics; delete shortcut.actions; }
    }
    return view;
  }

  private leaseOf(window: BrowserWindow): CaptureLease | undefined {
    return this.lease?.window === window ? this.lease : undefined;
  }

  /**
   * Resume the committed registrations, even while a save is pending: the
   * save registers its own result once persisted. Idempotent, and a lease
   * that already ended cannot end its successor.
   */
  private release(lease: CaptureLease | undefined): void {
    if (!lease || this.lease !== lease) return;
    this.lease = undefined;
    clearTimeout(lease.timer);
    this.options.capture?.(false);
  }

  /** Close and crash act only on their own window, never on its replacement. */
  private retire(window: BrowserWindow): void {
    this.release(this.leaseOf(window));
    if (this.window !== window) return;
    // A video playing full screen for it has nothing left to return to.
    this.options.fullScreen?.close();
    this.options.windowFullScreen?.end(window);
    this.window = undefined; this.reveal = undefined; this.captureTimedOut = false;
    this.watched = { preview: false, levels: false, studio: false, microphoneLevel: false };
    this.options.cameraPreview?.(undefined);
    this.options.microphoneLevel?.(undefined);
    this.options.monitor?.(false);
    this.options.levels?.(undefined);
    this.options.studio?.(false);
    this.options.closed?.();
  }

  /**
   * View → Toggle Full Screen (⌃⌘F) for the window in front: with a recording full screen in this window its page leaves
   * it as Escape does; any other window takes the system's full screen or leaves it, as the menu role did.
   */
  toggleFullScreen(target: BaseWindow | undefined): void {
    const window = this.window;
    if (window && target === window && !window.isDestroyed() && this.playingFullScreen(window)) {
      window.webContents.send(SETTINGS_CHANNELS.fullScreenExit);
      return;
    }
    if (!target || target.isDestroyed()) return;
    // The edit view's full-screen window (video-fullscreen.ts) is in the simple full screen and takes no other: the
    // item leaves it, as the menu role did.
    if (process.platform === "darwin" && target.isSimpleFullScreen()) target.setSimpleFullScreen(false);
    else if (target.isFullScreenable()) target.setFullScreen(!target.isFullScreen());
  }

  /** A recording plays full screen in `window` itself, or is on its way in or out (issue #88). */
  private playingFullScreen(window: BrowserWindow): boolean {
    return this.options.windowFullScreen?.isActive(window) === true;
  }

  /** Main ends a recording's full screen in `window` at once, and its page lays out windowed again. */
  private endFullScreen(window: BrowserWindow): void {
    if (this.options.windowFullScreen?.end(window) && !window.isDestroyed()) window.webContents.send(SETTINGS_CHANNELS.fullScreenEnded);
  }

  /** A quit has begun, including the 300 ms before `context().quitting` says so: nothing this window starts itself begins then. */
  private quitStarted(): boolean {
    return this.options.quitRequested?.() === true || this.options.context().quitting === true;
  }

  private async applyFile(group: string, choice: unknown, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const action = settingsAction(this.options.state(), this.options.context(), group, choice);
    if (!action || typeof action !== "object" || !("recordingFile" in action)) this.log(`settings window: refused ${JSON.stringify({ group, choice })}`);
    const file = action && typeof action === "object" && "recordingFile" in action ? action.recordingFile : undefined;
    const dragged = !file ? false : file.action === "drag" || file.action === "dragOriginal"
      ? !recipient.isDestroyed() && !this.quitStarted() && (await this.options.drag?.(recipient.webContents, file.id, file.action === "dragOriginal") ?? false)
      : await this.options.act(action!) === true;
    const applied = dragged === true;
    const view = this.view();
    // A Video not ready yet (plan 100, D1): the drag waits, and a toast says why, titled, with what ⌥-drag gives
    // meanwhile under it (2026-11-01: a line kept over the recordings, and a scrim over the card's picture, before).
    if (typeof dragged === "object") {
      const item = file ? view.library?.items.find((entry) => entry.id === file.id) : undefined;
      const note = originalDragNote({ editable: Boolean(item?.editable), edited: Boolean(item?.edited) }, process.platform, view.language);
      return this.deliver({ view, applied: false,
        failure: translate(dragged.problem === "preparing" ? "Can't copy while still combining video and sound" : "Can't copy: video and sound could not be combined", view.language),
        failureDetail: dragged.problem === "preparing" ? note : sentences([translate("Drag again to retry.", view.language), note], view.language) }, recipient);
    }
    const failure = translate("Could not complete this action. Try again.", view.language);
    return this.deliver({ view, applied, ...(applied ? {} : { failure }) }, recipient);
  }

  /**
   * Renames a listed recording to the name typed in its card. The id must be listed now; the name is checked by the
   * library (file-name.ts), never trusted. The reply carries the new id, so the page keeps the renamed card's focus.
   */
  private async applyRename(group: string, choice: RenameChoice, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const id = group.slice("recordingFile:".length);
    const listed = this.options.context().library?.files.some(file => file.id === id) === true;
    if (!listed || !this.options.rename || recipient.isDestroyed() || this.quitStarted()) {
      this.log(`settings window: refused ${JSON.stringify({ group, choice: "rename" })}`);
      const view = this.view();
      return this.deliver({ view, applied: false, failure: fileNameProblemText("missing", view.language) }, recipient);
    }
    const outcome = await this.options.rename(id, choice.name);
    const view = this.view();
    return this.deliver("id" in outcome
      ? { view, applied: true, renamed: outcome.id }
      : { view, applied: false, ...moveFailureText(outcome, view.language) }, recipient);
  }

  /**
   * Moves a listed recording into a folder the tab offers, or back into the output folder (plan 071). The id must be
   * listed now and the folder is checked by the library; the reply carries the new id, so the page keeps the card's focus.
   */
  private async applyMove(group: string, choice: MoveChoice, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const id = group.slice("recordingFile:".length);
    const listed = this.options.context().library?.files.some(file => file.id === id) === true;
    if (!listed || !this.options.move || recipient.isDestroyed() || this.quitStarted()) {
      this.log(`settings window: refused ${JSON.stringify({ group, choice: "move" })}`);
      const view = this.view();
      return this.deliver({ view, applied: false, failure: fileNameProblemText("missing", view.language) }, recipient);
    }
    const outcome = await this.options.move(id, choice.folder);
    const view = this.view();
    if ("id" in outcome) return this.deliver({ view, applied: true, renamed: outcome.id }, recipient);
    const said = outcome.problem === "folderMissing" ? { failure: folderProblemText("missing", view.language) }
      : outcome.problem === "exists" ? { failure: translate("A recording with this name is already in that category.", view.language) }
        : moveFailureText({ problem: outcome.problem, ...(outcome.failure ? { failure: outcome.failure } : {}) }, view.language);
    return this.deliver({ view, applied: false, ...said }, recipient);
  }

  /**
   * An edit view action for a listed recording (plan 085). The id must be listed now, except for closing the view,
   * which a recording that went away may still need; the ranges are checked again by main and the engine.
   */
  private async applyEdit(group: string, choice: unknown, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const id = group.slice("recordingEdit:".length);
    const listed = this.options.context().library?.files.some(file => file.id === id) === true;
    const closing = isEditorChoice(choice) && choice.action === "close";
    if (!isEditorChoice(choice) || !this.options.edit || recipient.isDestroyed() || (!listed && !closing) || (this.quitStarted() && !closing)) {
      this.log(`settings window: refused ${JSON.stringify({ group, choice: isEditorChoice(choice) ? choice.action : choice })}`);
      const view = this.view();
      return this.deliver({ view, applied: false, failure: translate("Could not complete this action. Try again.", view.language) }, recipient);
    }
    const applied = await this.options.edit(id, choice);
    return this.deliver({ view: this.view(), applied }, recipient);
  }

  /** The Recordings tab's folder actions (plan 071): names are checked and folders resolved by the library, never trusted. */
  private async applyFolder(choice: unknown, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const folders = this.options.folders;
    if (!isFolderChoice(choice) || !folders || recipient.isDestroyed() || this.quitStarted()) {
      this.log(`settings window: refused ${JSON.stringify({ group: "libraryFolder", choice: isFolderChoice(choice) ? choice.action : choice })}`);
      const view = this.view();
      return this.deliver({ view, applied: false, failure: translate("Could not complete this action. Try again.", view.language) }, recipient);
    }
    const outcome = await this.runFolder(folders, choice);
    const view = this.view();
    if (outcome === true) return this.deliver({ view, applied: true }, recipient);
    return this.deliver("folder" in outcome
      ? { view, applied: true, folder: outcome.folder }
      : { view, applied: false, ...(isEditMoveProblem(outcome.problem) ? moveFailureText({ problem: outcome.problem, ...("failure" in outcome && outcome.failure ? { failure: outcome.failure } : {}) }, view.language)
        : { failure: folderProblemText(outcome.problem, view.language) }) }, recipient);
  }

  /**
   * Share… (plan 100 step 3): the id must be listed now and the choice well formed; a drag must start while the pointer is
   * still down, so it is answered at once, and a copy or a save waits for what it gives to be ready.
   */
  private async applyShare(group: string, choice: unknown, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const id = group.slice("recordingShare:".length);
    const listed = this.options.context().library?.files.some(file => file.id === id) === true;
    if (!listed || !isShareChoice(choice) || !this.options.share || recipient.isDestroyed() || this.quitStarted()) {
      this.log(`settings window: refused ${JSON.stringify({ group, choice })}`);
      const view = this.view();
      return this.deliver({ view, applied: false, failure: translate("Could not complete this action. Try again.", view.language) }, recipient);
    }
    if (choice.action === "open") this.startShareWatch();
    const outcome = await this.options.share(recipient.webContents, id, choice);
    const view = this.view();
    if (outcome === true) return this.deliver({ view, applied: true }, recipient);
    const failure = outcome.problem === "cancelled" ? undefined
      : translate(outcome.problem === "preparing" ? "Still being prepared. It can be dragged once it is ready; Copy and Save to… wait for it." : "This file could not be made. Try again.", view.language);
    return this.deliver({ view, applied: false, ...(failure ? { failure } : {}), ...(outcome.problem === "preparing" ? { preparing: true as const } : {}) }, recipient);
  }

  /** A way out beside a failure (plan 100): opened as asked, from any page that offered it. */
  private async applyHelp(choice: unknown, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const applied = (FAILURE_HELP_ACTIONS as readonly unknown[]).includes(choice) && !recipient.isDestroyed()
      ? await this.options.help?.(choice as FailureHelpAction) ?? false : false;
    if (!applied) this.log(`settings window: refused ${JSON.stringify({ group: "failureHelp", choice })}`);
    const view = this.view();
    return this.deliver({ view, applied, ...(applied ? {} : { failure: translate("Could not complete this action. Try again.", view.language) }) }, recipient);
  }

  private runFolder(folders: NonNullable<SettingsWindowOptions["folders"]>, choice: FolderChoice): Promise<true | { folder: string } | { problem: FolderProblem; failure?: MoveFailure }> {
    switch (choice.action) {
      case "createFolder": return folders.create(choice.name);
      case "renameFolder": return folders.rename(choice.folder, choice.name);
      case "removeFolder": return folders.remove(choice.folder);
      case "showFolder": return folders.show(choice.folder);
      case "showAll": return folders.show(undefined);
      case "favorite": return folders.favorite(choice.folder, choice.favorite);
    }
  }

  /** The Recordings tab's layout and Undo, resolved like any other offered choice. */
  private async applyLibrary(choice: unknown, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const action = settingsAction(this.options.state(), this.options.context(), "library", choice);
    if (!action) this.log(`settings window: refused ${JSON.stringify({ group: "library", choice })}`);
    const outcome = action ? await this.options.act(action) : false;
    const applied = typeof outcome === "boolean" ? outcome : settingsChecked(this.options.state(), this.options.context(), "library", choice);
    const view = this.view();
    return this.deliver({ view, applied, ...(applied ? {} : { failure: translate("Could not complete this action. Try again.", view.language) }) }, recipient);
  }

  /**
   * Plays a listed recording full screen over the screen this window is on (video-fullscreen.ts); this window keeps
   * its size. The source is the listing's own URL for the id, never one the page sent. Answers once the viewer has
   * left, with where the video was, and gives this window its focus back.
   */
  private async playFullScreen(group: string, choice: FullScreenChoice, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const id = group.slice("recordingFile:".length);
    const item = this.view().library?.items.find(entry => entry.id === id);
    const fullScreen = this.options.fullScreen;
    // From the edit view, its edit as main holds it, played as the preview plays it; none open for it is refused.
    const edit = choice.edited ? await this.options.editPlayback?.(id) : undefined;
    // While a quit runs nothing new opens, as every other action is refused then (`settingsAction`).
    if (!item || !fullScreen || recipient.isDestroyed() || this.quitStarted() || (choice.edited && !edit)) {
      this.log(`settings window: refused ${JSON.stringify({ group, choice: "fullscreen" })}`);
      const view = this.view();
      return this.deliver({ view, applied: false }, recipient);
    }
    const playback = await fullScreen.play({
      src: item.video,
      state: choice.state,
      display: screen.getDisplayMatching(recipient.getBounds()).bounds,
      language: this.options.context().language,
      title: item.title,
      ...(edit ? { edit } : {}),
      closed: () => { if (!recipient.isDestroyed() && this.window === recipient) recipient.focus(); },
    });
    this.escapeQuietUntil = Date.now() + FULLSCREEN_ESCAPE_QUIET_MS;
    const view = this.view();
    return this.deliver({ view, applied: playback !== undefined, ...(playback ? { playback } : {}) }, recipient);
  }

  private async applyResult(group: string, choice: unknown, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const action = settingsAction(this.options.state(), this.options.context(), group, choice);
    if (!action) this.log(`settings window: refused ${JSON.stringify({ group, choice })}`);
    const applied = action ? await this.options.act(action) === true : false;
    const view = this.view();
    return this.deliver({ view, applied, ...(applied ? {} : { failure: view.failure }) }, recipient);
  }

  private async apply(group: unknown, choice: unknown, lease: CaptureLease | undefined, recipient: BrowserWindow): Promise<SettingsChoiceResult> {
    const action = settingsAction(this.options.state(), this.options.context(), group, choice);
    if (!action) {
      this.log(`settings window: refused ${JSON.stringify({ group, choice })}`);
      this.release(lease);
      const view = this.view();
      // A refused shortcut says why once, in the card's own error; its diagnostics keep describing the registration.
      const platform = this.options.context().platform;
      const error = proposesHotkey(group, choice)
        ? isSettingsShortcut(choice, platform) ? SETTINGS_SHORTCUT_RESERVED : validateAccelerator(choice, platform).error
        : undefined;
      // A pattern that cannot name a file says why, as the field's own error; the same text fails the same way again.
      const templateProblem = group === "fileName" && typeof choice === "string" ? fileNameTemplateProblem(choice.trim()) : undefined;
      if (templateProblem) return this.deliver({ view, applied: false, failure: fileNameProblemText(templateProblem, view.language), refused: true }, recipient);
      return this.deliver({ view, applied: false, ...(error ? { failure: translate(error, view.language), refused: true as const } : { failure: view.failure }) }, recipient);
    }
    let outcome: boolean | void;
    try {
      // A confirmed save runs to completion even after its window has gone.
      outcome = await this.options.act(action);
    } finally {
      this.release(lease);
    }
    const applied = typeof outcome === "boolean"
      ? outcome
      : settingsChecked(this.options.state(), this.options.context(), group, choice);
    // An action that opened nothing says what failed, not that a setting could not be applied.
    const language = this.options.context().language;
    const actionFailure = action === "revealLog" ? translate("Could not complete this action. Try again.", language)
      : group === "about" || action === "openUpdate" ? translate("Could not open the link. Try again.", language)
      : action === "openNotificationSettings" ? translate("Could not open System Settings. Allow RecordStuff in System Settings → Notifications.", language)
      : action === "retryShortcuts" ? translate("The shortcut is still unavailable; another app may be using it.", language)
      : action === "openOutputDir" ? translate("Could not open the output folder", language)
      // Turned back off because macOS refuses it (2026-10-26): says why and where to allow it, not a failed save.
      : isTurningOn(action, "setCamera") ? translate("RecordStuff cannot use the camera. Allow it in System Settings → Privacy & Security → Camera.", language)
      : isTurningOn(action, "setMicrophone") ? translate("RecordStuff cannot use the microphone. Allow it in System Settings → Privacy & Security → Microphone.", language)
      // Open at login stays off while the system holds it for approval or refused it: says where, not a failed save.
      : isTurningOn(action, "setOpenAtLogin") ? translate(this.options.context().openAtLogin === "approval"
        ? this.options.context().platform === "darwin"
          ? "RecordStuff needs approval to open at login. Allow it in System Settings → General → Login Items."
          : "RecordStuff could not be set to open at login. Check Settings → Apps → Startup."
        : "RecordStuff could not be set to open at login. Try again.", language)
      : undefined;
    return this.deliver({
      view: this.view(),
      applied,
      ...(actionFailure && !applied ? { failure: actionFailure } : {}),
    }, recipient);
  }

  private startShareWatch(): void {
    this.endShareWatch();
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    this.shareWatch = { delay, timer: setTimeout(() => this.endShareWatch(), SHARE_WATCH_MS) };
  }

  private endShareWatch(): void {
    if (!this.shareWatch) return;
    this.shareWatch.delay.disable();
    clearTimeout(this.shareWatch.timer);
    this.shareWatch = undefined;
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}

/** An action that turns the camera's or the microphone's switch on. */
function isTurningOn(action: unknown, key: "setCamera" | "setMicrophone" | "setOpenAtLogin"): boolean {
  return typeof action === "object" && action !== null && (action as Record<string, unknown>)[key] === true;
}

const isEditMoveProblem = (problem: string): problem is MoveFailure["problem"] =>
  problem === "editDiskFull" || problem === "editNoPermission" || problem === "editReadOnly" || problem === "editUnreadable" || problem === "editFailed";

/**
 * What a rename or move that did not happen says (plan 100): a name's own problem as before; an edit that could not be
 * written for the new path says why in the user's words, with what was full, which folder or which code, and offers
 * the way out (Storage, the data folder in Finder, the log). Every one says the recording and its edit are unchanged.
 */
export function moveFailureText(outcome: { problem: RenameProblem; failure?: MoveFailure }, language: Language): { failure: string; failureHelp?: FailureHelp } {
  const mac = process.platform === "darwin";
  const { problem, failure } = outcome;
  const help = (action: FailureHelpAction): FailureHelp => ({ action, label: translate(action === "storageSettings" ? "Open Storage settings"
    : action === "revealData" ? (mac ? "Show in Finder" : "Show in File Explorer") : "Show log", language) });
  switch (problem) {
    case "editDiskFull": return {
      failure: failure?.free !== undefined
        ? translate("Not renamed: the disk that holds RecordStuff's edits is full ({free} free). Free some space, then try again. The recording and its edit are unchanged.", language, { free: formatBytes(failure.free) })
        : fileNameProblemText(problem, language),
      ...(mac ? { failureHelp: help("storageSettings") } : {}),
    };
    case "editNoPermission": return {
      failure: failure ? translate("Not renamed: RecordStuff cannot write to its data folder ({folder}), whose permissions may have been changed. The recording and its edit are unchanged.", language, { folder: failure.folder })
        : fileNameProblemText(problem, language),
      failureHelp: help("revealData"),
    };
    case "editReadOnly": return { failure: fileNameProblemText(problem, language), failureHelp: help("revealData") };
    case "editFailed": return {
      failure: failure?.code ? translate("Not renamed: the edit could not be saved for the new name (error {code}). The recording and its edit are unchanged; the log has the details.", language, { code: failure.code })
        : fileNameProblemText(problem, language),
      failureHelp: help("revealLog"),
    };
    default: return { failure: fileNameProblemText(problem, language) };
  }
}
