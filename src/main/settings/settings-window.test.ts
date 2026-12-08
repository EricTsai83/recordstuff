import { DEFAULT_CAMERA_LAYOUT } from "../../shared/camera-layout";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_QUALITY } from "../../shared/quality";
import { DEFAULT_HOTKEY, SETTINGS_SHORTCUT, type HotkeySettings } from "../../shared/hotkey";
import type { RecordingState } from "../../shared/state";

const mock = vi.hoisted(() => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const windows: any[] = [];
  const focus = vi.fn();
  let load: () => Promise<void> = () => Promise.resolve();
  class Window {
    webContents = {
      mainFrame: {},
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      send: vi.fn(),
      isDestroyed: () => false,
      setZoomMode: vi.fn(),
      setZoomFactor: vi.fn(),
    };
    events = new Map<string, () => void>();
    isMinimized = vi.fn(() => false);
    isMaximized = vi.fn(() => false);
    restore = vi.fn();
    show = vi.fn();
    showInactive = vi.fn();
    focus = vi.fn();
    setTitle = vi.fn();
    fullScreen = false;
    setFullScreenable = vi.fn();
    setFullScreen = vi.fn((on: boolean) => { this.fullScreen = on; });
    isFullScreen = () => this.fullScreen;
    getSize = vi.fn(() => [this.options.width, this.options.height]);
    getBounds = () => ({ x: 0, y: 0, width: this.options.width, height: this.options.height });
    getPosition = vi.fn(() => [this.options.x, this.options.y]);
    loadFile = vi.fn(() => load());
    loadURL = vi.fn(() => load());
    destroyed = false;
    isDestroyed = () => this.destroyed;
    isFocused = () => true;
    visible = true;
    isVisible = () => this.visible;
    destroy = vi.fn(() => {
      this.destroyed = true;
      this.events.get("closed")?.();
    });
    close = vi.fn(() => { this.events.get("close")?.(); this.destroy(); });
    once = (name: string, callback: () => void) => this.events.set(name, callback);
    on = this.once;
    removeListener = (name: string, callback: () => void) => { if (this.events.get(name) === callback) this.events.delete(name); };
    constructor(public options: any) {
      windows.push(this);
    }
  }
  return {
    handlers,
    windows,
    focus,
    Window,
    failNextLoad: (reason: string) => {
      load = () => Promise.reject(new Error(reason));
    },
    resetLoad: () => {
      load = () => Promise.resolve();
    },
  };
});
vi.mock("electron", () => ({
  app: { isPackaged: true, focus: mock.focus },
  BrowserWindow: mock.Window,
  screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workAreaSize: { width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getDisplayMatching: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }) },
  ipcMain: {
    handle: (name: string, fn: (...args: any[]) => any) => mock.handlers.set(name, fn),
    removeHandler: (name: string) => mock.handlers.delete(name),
  },
}));
import { SettingsWindow, moveFailureText, nextZoom, settingsWindowOptions, zoomRequest, type SettingsWindowOptions } from "./settings-window";
import { MoveFailure } from "../library/recordings-library";
import { shortcutCatalog } from "../../shared/shortcut-catalog";
import { TRAFFIC_LIGHT_POSITION, TRAFFIC_LIGHT_ZONE } from "../../shared/window-controls";
import type { AppAction, AppContext } from "../app/ui-model";
import { preferencesUnlocked } from "../recording/recording-lock";
import { AppShortcuts } from "../shortcuts/shortcuts";

const context: AppContext = {
  platform: "darwin",
  outputDir: "/tmp/recordings",
  homeDir: "/tmp",
  quality: DEFAULT_QUALITY,
  countdown: 3, countdownSound: true,
  language: "en",
  hotkey: { ...DEFAULT_HOTKEY, registered: true },
  updates: { state: { kind: "idle" }, enabled: true },
  notifications: true,
  displays: [], display: { kind: "primary" },
};

/** A panel wired to a mutable copy of the committed settings. */
function setup(overrides: { studio?: SettingsWindowOptions["studio"]; levels?: SettingsWindowOptions["levels"]; cameraPreview?: SettingsWindowOptions["cameraPreview"]; act?: (action: AppAction) => Promise<boolean | void>; state?: () => RecordingState; geometry?: SettingsWindowOptions["geometry"]; opened?: () => void; closed?: () => void; fullScreen?: SettingsWindowOptions["fullScreen"]; windowFullScreen?: SettingsWindowOptions["windowFullScreen"]; quitRequested?: () => boolean; drag?: SettingsWindowOptions["drag"]; rename?: SettingsWindowOptions["rename"]; move?: SettingsWindowOptions["move"]; folders?: SettingsWindowOptions["folders"]; share?: SettingsWindowOptions["share"] } = {}) {
  const live = { ...context };
  let state: RecordingState = { type: "idle" };
  const act = overrides.act ?? vi.fn(async (action: AppAction) => {
    if (typeof action !== "string" && "setLanguage" in action) live.language = action.setLanguage;
  });
  const log = vi.fn();
  const capture = vi.fn();
  const panel = new SettingsWindow({
    ...(overrides.geometry ? { geometry: overrides.geometry } : {}),
    ...(overrides.opened ? { opened: overrides.opened } : {}),
    ...(overrides.closed ? { closed: overrides.closed } : {}),
    ...(overrides.fullScreen ? { fullScreen: overrides.fullScreen } : {}),
    ...(overrides.windowFullScreen ? { windowFullScreen: overrides.windowFullScreen } : {}),
    ...(overrides.quitRequested ? { quitRequested: overrides.quitRequested } : {}),
    ...(overrides.drag ? { drag: overrides.drag } : {}),
    ...(overrides.rename ? { rename: overrides.rename } : {}),
    ...(overrides.move ? { move: overrides.move } : {}),
    ...(overrides.folders ? { folders: overrides.folders } : {}),
    ...(overrides.share ? { share: overrides.share } : {}),
    ...(overrides.cameraPreview ? { cameraPreview: overrides.cameraPreview } : {}),
    ...(overrides.levels ? { levels: overrides.levels } : {}),
    ...(overrides.studio ? { studio: overrides.studio } : {}),
    capture,
    state: overrides.state ?? (() => state),
    context: () => live,
    act,
    log,
  });
  return {
    panel,
    capture,
    act,
    log,
    live,
    setState: (next: RecordingState) => (state = next),
    window: () => mock.windows[0],
    read: (event: unknown) => mock.handlers.get("settings:read")!(event),
    choose: (event: unknown, group: unknown, choice: unknown) =>
      mock.handlers.get("settings:choose")!(event, group, choice) as Promise<{ view: any; applied: boolean }>,
    event: () => ({ sender: mock.windows[0].webContents, senderFrame: mock.windows[0].webContents.mainFrame }),
  };
}

/** Electron's render-process-gone, as the real webContents reports it. */
function crash(window: any): void {
  window.webContents.on.mock.calls.find((call: any[]) => call[0] === "render-process-gone")[1]({}, { reason: "crashed" });
}
const from = (window: any) => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
/** The page reports that its first content is painted. */
const ready = (window: any) => mock.handlers.get("settings:ready")!(from(window));

beforeEach(() => {
  mock.handlers.clear();
  mock.windows.length = 0;
  mock.focus.mockClear();
  mock.resetLoad();
});

describe("settings window lifecycle", () => {
  it("plays a listed recording full screen in a window of its own and answers with where the video was (2026-10-05)", async () => {
    const played: Array<{ src: string; display: unknown; closed?: () => void }> = [];
    const fullScreen = { close: vi.fn(), prepare: vi.fn(), play: vi.fn(async (request: { src: string; display: unknown; closed?: () => void }) => {
      played.push(request);
      return { time: 42, playing: true, volume: 0.5, muted: false };
    }) };
    let quitRequested = false;
    const s = setup({ fullScreen, quitRequested: () => quitRequested });
    s.live.library = { dir: "/Users/eric/Movies/RecordStuff", loading: false, failed: false,
      files: [{ id: "abc", path: "/Users/eric/Movies/RecordStuff/a.mp4", name: "a.mp4", size: 1, recordedAt: 0, version: "1" }] };
    s.panel.show();
    // Opening the window has a full-screen page loaded for it ahead of the request (video-fullscreen.ts).
    expect(fullScreen.prepare).toHaveBeenCalledOnce();
    const window = s.window();
    const state = { time: 3, playing: true, volume: 0.5, muted: false };
    const result = await s.choose(s.event(), "recordingFile:abc", { action: "fullscreen", state }) as { applied: boolean; playback?: unknown; view: any };
    // The source is the listing's own URL for the id, over the screen this window is on; this window keeps its size.
    const listed = result.view.library.items[0].video;
    expect([played[0]!.src, played[0]!.display, result.applied, result.playback]).toEqual([listed, { x: 0, y: 0, width: 1440, height: 900 }, true, { time: 42, playing: true, volume: 0.5, muted: false }]);
    expect(fullScreen.play).toHaveBeenCalledWith(expect.objectContaining({ state }));
    // Its name over the picture is main's own, from the listing: the recording's name, as the card shows it (2026-10-06).
    const item = result.view.library.items[0];
    expect((played[0] as { title?: string }).title).toBe(item.title);
    // Leaving gives this window its focus back.
    window.focus.mockClear(); played[0]!.closed?.();
    expect(window.focus).toHaveBeenCalledOnce();
    // An id the listing does not have plays nothing.
    const refused = await s.choose(s.event(), "recordingFile:gone", { action: "fullscreen", state });
    expect([refused.applied, fullScreen.play.mock.calls.length]).toEqual([false, 1]);
    // Nor does anything while a quit runs, as every other action is refused then.
    s.live.quitting = true;
    const quitting = await s.choose(s.event(), "recordingFile:abc", { action: "fullscreen", state });
    expect([quitting.applied, fullScreen.play.mock.calls.length]).toEqual([false, 1]);
    delete s.live.quitting;
    // Nor in the 300 ms before the tray says a quit runs: a quit refuses at once what this window opens itself.
    quitRequested = true;
    const requested = await s.choose(s.event(), "recordingFile:abc", { action: "fullscreen", state });
    expect([requested.applied, fullScreen.play.mock.calls.length]).toEqual([false, 1]);
    quitRequested = false;
    // Its window closing ends a video still playing for it, and the page waiting for the next.
    window.close();
    expect(fullScreen.close).toHaveBeenCalled();
  });
  it("tells Share… when a drag is refused only because its files are still being prepared (review, 2026-11-01)", async () => {
    let outcome: { problem: "preparing" | "failed" } = { problem: "preparing" };
    const s = setup({ share: vi.fn(async () => outcome) });
    s.live.library = { dir: "/Users/eric/Movies/RecordStuff", loading: false, failed: false,
      files: [{ id: "abc", path: "/Users/eric/Movies/RecordStuff/a.mp4", name: "a.mp4", size: 1, recordedAt: 0, version: "1" }] };
    s.panel.show();
    const waiting = await s.choose(s.event(), "recordingShare:abc", { action: "drag", kinds: ["video"] }) as { applied: boolean; failure?: string; preparing?: true };
    expect([waiting.applied, waiting.preparing, waiting.failure]).toEqual([false, true, "Still being prepared. It can be dragged once it is ready; Copy and Save to… wait for it."]);
    outcome = { problem: "failed" };
    const failed = await s.choose(s.event(), "recordingShare:abc", { action: "drag", kinds: ["video"] }) as { applied: boolean; failure?: string; preparing?: true };
    expect([failed.applied, failed.preparing, failed.failure]).toEqual([false, undefined, "This file could not be made. Try again."]);
  });

  it("writes a Share… morph's stutter the page reports to the log, with main's delay since the opening, and refuses a malformed one (2026-12-08)", async () => {
    const s = setup({ share: vi.fn(async () => true as const) });
    s.live.library = { dir: "/d", loading: false, failed: false, files: [{ id: "abc", path: "/d/a.mp4", name: "a.mp4", size: 1, recordedAt: 0, version: "1" }] };
    s.panel.show();
    const report = (value: unknown) => mock.handlers.get("settings:share-stutter")!(s.event(), value);
    const stutter = { opening: true, durationMs: 465, frames: 12, longest: [{ atMs: 70, ms: 200 }], pageWorkMs: 3, nth: 1, sincePageMs: 42_000 };
    await s.choose(s.event(), "recordingShare:abc", { action: "open" });
    await report(stutter);
    expect(s.log).toHaveBeenLastCalledWith(expect.stringMatching(/^share: the opening stuttered: longest frames 200 ms at 70 ms; .*; main longest delay \d+ ms; .*versions idle$/));
    // A closing has no opening of its own to have watched main since.
    await report({ ...stutter, opening: false });
    expect(s.log).toHaveBeenLastCalledWith(expect.stringContaining("main not measured"));
    const lines = s.log.mock.calls.length;
    expect(() => report({ ...stutter, extra: 1 })).toThrow();
    expect(() => report({ ...stutter, longest: [] })).toThrow();
    expect(() => report({ ...stutter, durationMs: Number.NaN })).toThrow();
    expect(() => mock.handlers.get("settings:share-stutter")!({ sender: {}, senderFrame: {} }, stutter)).toThrow();
    expect(s.log.mock.calls.length).toBe(lines);
  });

  it("drops Escapes for a second after a video's fullscreen ended, and a held Escape's repeats always", async () => {
    vi.useFakeTimers();
    try {
      const fullScreen = { close: vi.fn(), play: vi.fn(async () => ({ time: 0, playing: false, volume: 1, muted: false })) };
      const s = setup({ fullScreen });
      s.live.library = { dir: "/d", loading: false, failed: false, files: [{ id: "abc", path: "/d/a.mp4", name: "a.mp4", size: 1, recordedAt: 0, version: "1" }] };
      s.panel.show();
      const window = s.window();
      const input = (window.webContents.on.mock.calls as Array<[string, (event: { preventDefault: () => void }, input: { type: string; key: string; isAutoRepeat: boolean }) => void]>)
        .find(([name]) => name === "before-input-event")![1];
      const press = (isAutoRepeat = false): boolean => { const event = { preventDefault: vi.fn() }; input(event, { type: "keyDown", key: "Escape", isAutoRepeat }); return event.preventDefault.mock.calls.length > 0; };
      expect([press(), press(true)]).toEqual([false, true]);
      await s.choose(s.event(), "recordingFile:abc", { action: "fullscreen", state: { time: 0, playing: false, volume: 1, muted: false } });
      vi.advanceTimersByTime(900);
      expect(press()).toBe(true);
      vi.advanceTimersByTime(200);
      expect(press()).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it("says once when its window closes, so nothing keeps following the disk for it", () => {
    const closed = vi.fn();
    const s = setup({ closed });
    s.panel.show();
    s.window().close();
    expect(closed).toHaveBeenCalledTimes(1);
    s.panel.show();
    crash(mock.windows[1]);
    expect(closed).toHaveBeenCalledTimes(2);
    s.panel.destroy();
    expect(closed).toHaveBeenCalledTimes(2);
  });

  it("tells main whether the Recording Studio is open in sight, and that it is not once hidden or closed (plan 075, D20)", async () => {
    const studio = vi.fn();
    const s = setup({ studio });
    s.panel.show();
    const window = s.window();
    const watch = (value: unknown) => mock.handlers.get("settings:watch-studio")!(s.event(), value);
    await watch(true);
    expect(studio).toHaveBeenLastCalledWith(true);
    window.visible = false;
    await watch(true);
    expect(studio).toHaveBeenLastCalledWith(false);
    window.visible = true;
    window.events.get("show")?.();
    expect(studio).toHaveBeenLastCalledWith(true);
    window.hide = vi.fn();
    s.panel.hide();
    expect(studio).toHaveBeenLastCalledWith(false);
    expect(() => watch("open")).toThrow();
  });

  it("tells main whether its page watches the Studio's meters, and that none does once closed (plan 075, D19)", async () => {
    const levels = vi.fn();
    const s = setup({ levels });
    s.panel.show();
    const window = s.window();
    const watch = (value: unknown) => mock.handlers.get("settings:watch-levels")!(s.event(), value);
    await watch(true);
    expect(levels).toHaveBeenLastCalledWith(window.webContents);
    expect(() => watch(1)).toThrow();
    // Asked before the window is shown: given once it is.
    window.visible = false;
    await watch(true);
    expect(levels).toHaveBeenLastCalledWith(undefined);
    window.visible = true;
    window.events.get("show")?.();
    expect(levels).toHaveBeenLastCalledWith(window.webContents);
    window.close();
    expect(levels).toHaveBeenLastCalledWith(undefined);
  });

  it("tells main whether its page watches the camera preview, and that none does once hidden or closed (plan 075 step 7)", async () => {
    const cameraPreview = vi.fn();
    const s = setup({ cameraPreview });
    s.panel.show();
    const window = s.window();
    const watch = (value: unknown) => mock.handlers.get("settings:camera-preview")!(s.event(), value);
    await watch(true);
    expect(cameraPreview).toHaveBeenLastCalledWith(window.webContents);
    await watch(false);
    expect(cameraPreview).toHaveBeenLastCalledWith(undefined);
    window.visible = false;
    await watch(true);
    expect(cameraPreview, "a window out of sight watches nothing").toHaveBeenLastCalledWith(undefined);
    expect(() => watch("yes")).toThrow();
    expect(() => mock.handlers.get("settings:camera-preview")!({ sender: {}, senderFrame: {} }, true)).toThrow();
    window.visible = true;
    await watch(true);
    window.hide = vi.fn();
    s.panel.hide();
    expect(cameraPreview).toHaveBeenLastCalledWith(undefined);
    await watch(true);
    window.close();
    expect(cameraPreview).toHaveBeenLastCalledWith(undefined);
  });

  it("hides its window as it is on Hide RecordStuff and shows it again as it was (2026-10-05)", () => {
    const fullScreen = { close: vi.fn(), play: vi.fn() };
    const opened = vi.fn();
    const s = setup({ fullScreen, opened });
    s.panel.show();
    const window = s.window();
    ready(window);
    window.hide = vi.fn();
    s.panel.hide();
    expect([window.hide.mock.calls.length, fullScreen.close.mock.calls.length, window.destroyed ?? false]).toEqual([1, 1, false]);
    // The page hears it first, so its player stops rather than sounding from a window out of sight.
    expect(window.webContents.send).toHaveBeenCalledWith("settings:hidden");
    window.show.mockClear();
    s.panel.show();
    // The same window, not a new one, and the app is told it is opening again.
    expect([mock.windows.length, window.show.mock.calls.length, opened.mock.calls.length]).toEqual([1, 1, 2]);
  });
  it("leaves full screen before hiding, as macOS would leave an empty Space behind, unless opened again meanwhile (2026-10-08)", async () => {
    const s = setup();
    s.panel.show();
    const window = s.window();
    ready(window);
    window.hide = vi.fn();
    window.fullScreen = true;
    const hiding = s.panel.hide();
    expect([window.setFullScreen.mock.lastCall, window.hide.mock.calls.length]).toEqual([[false], 0]);
    window.events.get("leave-full-screen")!();
    expect([await hiding, window.hide.mock.calls.length]).toEqual([true, 1]);
    // Opened again before full screen was left: it stays in sight, and the caller keeps it a Dock app.
    s.panel.show();
    window.fullScreen = true;
    const reopened = s.panel.hide();
    s.panel.show();
    window.events.get("leave-full-screen")!();
    expect([await reopened, window.hide.mock.calls.length]).toEqual([false, 1]);
  });
  it("keeps a window hidden while it was still loading hidden, and shows it on the next open (review pass 2, F2)", () => {
    const s = setup();
    s.panel.show();
    const window = s.window();
    window.hide = vi.fn();
    s.panel.hide();
    window.show.mockClear();
    // Its first paint arrives after Hide: it stays out of sight.
    ready(window);
    expect(window.show).not.toHaveBeenCalled();
    s.panel.show();
    expect(window.show).toHaveBeenCalledOnce();
  });
  it("says before every show that its window is opening, so the app can take its Dock icon and menus (app-menu.ts)", () => {
    const opened = vi.fn();
    const s = setup({ opened });
    s.panel.show();
    expect(opened).toHaveBeenCalledTimes(1);
    s.panel.show();
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it("opens the Recording Studio without taking the keys as a recording starts: shown inactive, the Dock icon and menus once clicked into (2026-10-28)", () => {
    const opened = vi.fn();
    const s = setup({ opened });
    s.panel.showStudio(true);
    expect(mock.focus).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    ready(s.window());
    expect(s.window().showInactive).toHaveBeenCalledOnce();
    expect(s.window().show).not.toHaveBeenCalled();
    expect(s.window().focus).not.toHaveBeenCalled();
    expect(s.read(s.event())).toMatchObject({ entryTab: "studio" });
    s.window().events.get("focus")!();
    expect(opened).toHaveBeenCalledOnce();
    s.window().events.get("focus")!();
    expect(opened).toHaveBeenCalledOnce();
    // In sight already: left as it is, never brought forward. Hidden: shown again, still without the keys.
    s.panel.showStudio(true);
    expect(s.window().showInactive).toHaveBeenCalledOnce();
    s.window().visible = false;
    s.panel.showStudio(true);
    expect(s.window().showInactive).toHaveBeenCalledTimes(2);
    expect(s.window().show).not.toHaveBeenCalled();
    expect(mock.focus).not.toHaveBeenCalled();
    // Opened as ever, it takes the keys.
    s.panel.show();
    expect(s.window().show).toHaveBeenCalledOnce();
    expect(s.window().focus).toHaveBeenCalledOnce();
  });

  it("opens one sandboxed window, brings the menu-bar app forward, and reuses it", () => {
    const s = setup();
    s.panel.show();
    s.panel.show();
    expect(mock.windows).toHaveLength(1);
    // Only a macOS accessory app has to take focus from the frontmost app.
    if (process.platform === "darwin") {
      expect(mock.focus).toHaveBeenCalledWith({ steal: true });
      expect(mock.focus).toHaveBeenCalledTimes(2);
    } else expect(mock.focus).not.toHaveBeenCalled();
    // A second request while the page still loads must not show a blank window,
    // nor may its first frame, painted before the page has its view.
    expect(s.window().show).not.toHaveBeenCalled();
    s.window().events.get("ready-to-show")!();
    expect(s.window().show).not.toHaveBeenCalled();
    ready(s.window());
    ready(s.window());
    expect(s.window().show).toHaveBeenCalledTimes(1);
    expect(s.window().focus).toHaveBeenCalledTimes(1);
    s.panel.show();
    expect(s.window().show).toHaveBeenCalledTimes(2);
    expect(s.window().focus).toHaveBeenCalledTimes(2);
    expect(s.window().options.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    });
    // The panel needs a language before its first read can fail.
    expect(s.window().loadFile).toHaveBeenCalledWith(expect.stringContaining("settings.html"), { query: { lang: "en" } });
  });

  it("shows a page that never reports its content one second after its first frame", () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      s.panel.show();
      const window = s.window();
      vi.advanceTimersByTime(5000);
      expect(window.show).not.toHaveBeenCalled();
      window.events.get("ready-to-show")!();
      vi.advanceTimersByTime(999);
      expect(window.show).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(window.show).toHaveBeenCalledTimes(1);
      expect(window.focus).toHaveBeenCalledTimes(1);
      // Reported after the fallback: already shown, nothing more.
      ready(window);
      expect(window.show).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("a window closed before its fallback is never shown", () => {
    vi.useFakeTimers();
    try {
      const s = setup();
      s.panel.show();
      const window = s.window();
      window.events.get("ready-to-show")!();
      window.destroy();
      vi.advanceTimersByTime(1000);
      expect(window.show).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("reopens after the user closes it, and pushes changes only while open", () => {
    const s = setup();
    s.panel.refresh(); // closed: nothing to push, nothing to throw
    s.panel.show();
    s.panel.refresh();
    expect(s.window().webContents.send).toHaveBeenCalledWith("settings:changed", expect.objectContaining({ title: "RecordStuff" }));
    expect(s.window().setTitle).toHaveBeenCalledWith("RecordStuff");
    expect(s.window().destroy).not.toHaveBeenCalled();
    s.window().events.get("closed")!();
    s.panel.refresh();
    s.panel.show();
    expect(mock.windows).toHaveLength(2);
  });

  it("pushes a view only when it differs from what the page already holds", () => {
    const s = setup();
    s.panel.show();
    const send = s.window().webContents.send;
    s.panel.refresh();
    s.panel.refresh();
    expect(send).toHaveBeenCalledTimes(1);
    // A view the page received through an invoke counts too.
    s.live.language = "zh-TW";
    s.read(s.event());
    s.panel.refresh();
    expect(send).toHaveBeenCalledTimes(1);
    s.setState({ type: "recording", startedAt: "x" });
    s.panel.refresh();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith("settings:changed", expect.objectContaining({ language: "zh-TW", hint: expect.not.stringMatching(/^$/) }));
    // A new window starts over: its page has nothing yet.
    s.window().events.get("closed")!();
    s.panel.show();
    s.panel.refresh();
    expect(mock.windows[1].webContents.send).toHaveBeenCalledTimes(1);
  });

  it("destroys the window and logs when the page cannot load", async () => {
    const s = setup();
    mock.failNextLoad("nope");
    s.panel.show();
    await vi.waitFor(() => expect(s.log).toHaveBeenCalledWith(expect.stringContaining("load failed")));
    expect(s.window().destroy).toHaveBeenCalled();
  });

  it("plays a recording full screen in its own window only for its page, and ends it when hidden, minimised or closed (issue #88)", async () => {
    const windowFullScreen = { enter: vi.fn(() => true), leave: vi.fn(() => true), drawn: vi.fn(), end: vi.fn(() => true),
      left: vi.fn(() => true), isActive: vi.fn(() => false), blurred: vi.fn(), focused: vi.fn(), dispose: vi.fn() };
    let quitting = false;
    const s = setup({ windowFullScreen, quitRequested: () => quitting });
    s.panel.show();
    const window = s.window();
    ready(window);
    const step = (event: unknown, value: unknown) => mock.handlers.get("settings:full-screen")!(event, value);
    await expect(step({ sender: {}, senderFrame: {} }, "enter")).rejects.toThrow("Invalid settings sender");
    await expect(step(s.event(), "sideways")).rejects.toThrow("Invalid full screen step");
    expect(await step(s.event(), "enter")).toBe(true);
    expect(windowFullScreen.enter).toHaveBeenCalledWith(window);
    expect(await step(s.event(), "drawn")).toBe(true);
    expect(windowFullScreen.drawn).toHaveBeenCalledWith(window);
    expect(await step(s.event(), "leave")).toBe(true);
    // Nothing new opens while a quit runs.
    quitting = true;
    expect(await step(s.event(), "enter")).toBe(false);
    quitting = false;
    // Another app in front and back: the full screen follows the focus (⌘Tab).
    window.events.get("blur")?.();
    expect(windowFullScreen.blurred).toHaveBeenCalledWith(window);
    window.events.get("focus")?.();
    expect(windowFullScreen.focused).toHaveBeenCalledWith(window);
    // The system took it out of full screen: the page is told.
    window.events.get("leave-full-screen")?.();
    expect(window.webContents.send).toHaveBeenCalledWith("settings:full-screen-ended");
    window.webContents.send.mockClear();
    // Minimised on macOS (⌘M, Minimize All): it ends, as with Hide; with none running, the page is told nothing.
    if (process.platform === "darwin") {
      window.events.get("minimize")!();
      expect(windowFullScreen.end).toHaveBeenCalledWith(window);
      expect(window.webContents.send).toHaveBeenCalledWith("settings:full-screen-ended");
      window.webContents.send.mockClear();
      windowFullScreen.end.mockReturnValueOnce(false);
      window.events.get("minimize")!();
      expect(window.webContents.send).not.toHaveBeenCalledWith("settings:full-screen-ended");
    } else expect(window.events.has("minimize")).toBe(false);
    windowFullScreen.end.mockClear();
    window.webContents.send.mockClear();
    window.hide = vi.fn();
    await s.panel.hide();
    expect(windowFullScreen.end).toHaveBeenCalledWith(window);
    expect(window.webContents.send).toHaveBeenCalledWith("settings:full-screen-ended");
    // Hidden, no full screen starts.
    windowFullScreen.enter.mockClear();
    expect(await step(s.event(), "enter")).toBe(false);
    expect(windowFullScreen.enter).not.toHaveBeenCalled();
    windowFullScreen.end.mockClear();
    window.close();
    expect(windowFullScreen.end).toHaveBeenCalledWith(window);
    s.panel.destroy();
    expect(windowFullScreen.dispose).toHaveBeenCalled();
  });
  it("asks its page to leave a recording's full screen on View → Toggle Full Screen, and toggles any other window's own (review, 2026-12-08)", () => {
    let active = true;
    const windowFullScreen = { enter: vi.fn(() => false), leave: vi.fn(() => false), drawn: vi.fn(), end: vi.fn(() => false), left: vi.fn(() => false),
      isActive: vi.fn(() => active), blurred: vi.fn(), focused: vi.fn(), dispose: vi.fn() };
    const s = setup({ windowFullScreen });
    s.panel.show();
    const window = s.window();
    window.isFullScreenable = () => true;
    window.isSimpleFullScreen = () => false;
    s.panel.toggleFullScreen(window);
    expect(window.webContents.send).toHaveBeenCalledWith("settings:full-screen-exit");
    expect(window.setFullScreen).not.toHaveBeenCalled();
    active = false;
    s.panel.toggleFullScreen(window);
    expect(window.setFullScreen).toHaveBeenCalledWith(true);
  });
  it("leaves the edit view's simple full screen on View → Toggle Full Screen, as the menu role did (review, 2026-12-08)", () => {
    const s = setup();
    s.panel.show();
    const viewer = { isDestroyed: () => false, isSimpleFullScreen: () => true, setSimpleFullScreen: vi.fn(), isFullScreenable: () => false, setFullScreen: vi.fn() };
    s.panel.toggleFullScreen(viewer as never);
    if (process.platform === "darwin") expect(viewer.setSimpleFullScreen).toHaveBeenCalledWith(false);
    expect(viewer.setFullScreen).not.toHaveBeenCalled();
  });
  it("lets Escape through from the first frame of a new full screen, and keeps the quiet when one is refused (review, 2026-12-08)", async () => {
    let accept = true, seen: boolean | undefined;
    let active = false;
    const s0 = { escapeDropped: (): boolean => false };
    const windowFullScreen = { enter: vi.fn(() => { seen = s0.escapeDropped(); return accept; }), leave: vi.fn(() => true), drawn: vi.fn(),
      end: vi.fn(() => false), left: vi.fn(() => false), isActive: vi.fn(() => active), blurred: vi.fn(), focused: vi.fn(), dispose: vi.fn() };
    const s = setup({ windowFullScreen });
    s.panel.show();
    const window = s.window();
    const input = (window.webContents.on.mock.calls as Array<[string, (event: { preventDefault: () => void }, input: { type: string; key: string; isAutoRepeat: boolean }) => void]>)
      .find(([name]) => name === "before-input-event")![1];
    const escapeDropped = (): boolean => { const event = { preventDefault: vi.fn() }; input(event, { type: "keyDown", key: "Escape", isAutoRepeat: false }); return event.preventDefault.mock.calls.length > 0; };
    s0.escapeDropped = escapeDropped;
    const step = (value: string) => mock.handlers.get("settings:full-screen")!(s.event(), value);
    await step("leave");
    expect(escapeDropped()).toBe(true);
    // Accepted: Escape already reaches the page from the entry's first frame.
    expect(await step("enter")).toBe(true);
    expect(seen).toBe(false);
    expect(escapeDropped()).toBe(false);
    await step("leave");
    active = true;
    accept = false;
    expect(await step("enter")).toBe(false);
    expect(escapeDropped()).toBe(true);
  });
  it("saves a size still waiting before a recording goes full screen in the window (review, 2026-12-08)", async () => {
    vi.useFakeTimers();
    try {
      const save = vi.fn();
      const windowFullScreen = { enter: vi.fn(() => true), leave: vi.fn(() => false), drawn: vi.fn(), end: vi.fn(() => false), left: vi.fn(() => false),
        isActive: vi.fn(() => false), blurred: vi.fn(), focused: vi.fn(), dispose: vi.fn() };
      const s = setup({ windowFullScreen, geometry: { size: { width: 900, height: 600 }, save } });
      s.panel.show();
      const window = s.window();
      window.getSize = vi.fn(() => [1000, 700]);
      window.events.get("resize")?.();
      await mock.handlers.get("settings:full-screen")!(s.event(), "enter");
      expect(save).toHaveBeenCalledWith({ width: 1000, height: 700 });
    } finally { vi.useRealTimers(); }
  });
  it("does not save a size or place it had while a recording played full screen in it (issue #88)", () => {
    vi.useFakeTimers();
    try {
      const save = vi.fn(), savePosition = vi.fn();
      const windowFullScreen = { enter: vi.fn(() => false), leave: vi.fn(() => false), drawn: vi.fn(), end: vi.fn(() => false), left: vi.fn(() => false),
        isActive: vi.fn(() => true), blurred: vi.fn(), focused: vi.fn(), dispose: vi.fn() };
      const s = setup({ windowFullScreen, geometry: { size: { width: 900, height: 600 }, save, savePosition } });
      s.panel.show();
      const window = s.window();
      window.getSize = vi.fn(() => [1920, 1080]);
      window.getPosition = vi.fn(() => [0, 0]);
      window.events.get("resize")?.();
      window.events.get("move")?.();
      vi.advanceTimersByTime(1000);
      expect([save.mock.calls.length, savePosition.mock.calls.length]).toEqual([0, 0]);
    } finally { vi.useRealTimers(); }
  });
  it("removes its handlers on shutdown", () => {
    const s = setup();
    s.panel.show();
    s.panel.destroy();
    expect(mock.handlers.size).toBe(0);
    expect(s.window().destroy).toHaveBeenCalled();
  });
});

describe("settings window IPC", () => {
  it("trusts an action's own outcome when there is no committed value to compare", async () => {
    // Regression: the macOS notification pane is an action inside the switch's
    // own card, so its `checked` is always false; judging it that way reported
    // every success as "Could not apply this setting" while the pane did open.
    let opened = true;
    const s = setup({ act: vi.fn(async () => opened) });
    s.panel.show();
    await s.read(s.event());
    expect(await s.choose(s.event(), "notifications", "openSettings")).toMatchObject({ applied: true });
    opened = false;
    // A pane that did not open names the manual path, not a setting that could not be applied.
    expect(await s.choose(s.event(), "notifications", "openSettings")).toMatchObject({ applied: false,
      failure: "Could not open System Settings. Allow RecordStuff in System Settings → Notifications." });
  });

  it("reports the Output folder row's actions by their own outcome (plan 048 review)", async () => {
    // Change… and Show in Finder have no committed value: without an explicit outcome every success read as a failure.
    let outcome: boolean | undefined = true;
    const act = vi.fn(async (_action: unknown) => outcome);
    const s = setup({ act });
    s.panel.show();
    await s.read(s.event());
    expect(await s.choose(s.event(), "outputFolder", "change")).toMatchObject({ applied: true });
    expect(await s.choose(s.event(), "outputFolder", "reveal")).toMatchObject({ applied: true });
    expect(act.mock.calls.map(([action]) => action)).toEqual(["changeOutputDir", "openOutputDir"]);
    outcome = false;
    expect(await s.choose(s.event(), "outputFolder", "change")).toMatchObject({ applied: false });
    outcome = undefined;
    expect(await s.choose(s.event(), "outputFolder", "reveal")).toMatchObject({ applied: false });
  });

  it("still judges a real preference by what is committed, not by the handler", async () => {
    // A handler that claims nothing must not turn an unsaved choice into success.
    const s = setup({ act: vi.fn(async () => undefined) });
    s.panel.show();
    await s.read(s.event());
    expect(await s.choose(s.event(), "notifications", "off")).toMatchObject({ applied: false });
  });

  it("reports a completed update command as applied without a checked preference", async () => {
    const s = setup({ act: vi.fn(async () => true) });
    s.panel.show();
    expect(await s.choose(s.event(), "updates", "check")).toMatchObject({ applied: true });
    expect(s.act).toHaveBeenCalledWith("checkUpdates");
  });

  it("says an update link that could not open is a link failure", async () => {
    const s = setup({ act: vi.fn(async () => false) });
    s.live.updates = { state: { kind: "available", version: "9.9.9" }, enabled: true };
    s.panel.show();
    expect(await s.choose(s.event(), "updates", "open")).toMatchObject({ applied: false, failure: "Could not open the link. Try again." });
    expect(s.act).toHaveBeenCalledWith("openUpdate");
  });
  it("says a registration retry that is still refused did not help", async () => {
    const s = setup({ act: vi.fn(async () => false) });
    s.live.settingsShortcut = { kind: "failed", accelerator: "Alt+CommandOrControl+,", reason: "in use" };
    s.panel.show();
    expect(await s.choose(s.event(), "hotkey", "retryRegistration")).toMatchObject({
      applied: false, failure: "The shortcut is still unavailable; another app may be using it." });
    expect(s.act).toHaveBeenCalledWith("retryShortcuts");
  });
  it("answers only its own window's main frame", async () => {
    const s = setup();
    s.panel.show();
    expect(s.read(s.event())).toMatchObject({ title: "RecordStuff" });
    expect(() => s.read({ sender: {}, senderFrame: {} })).toThrow("Invalid settings sender");
    expect(() => s.read({ sender: s.window().webContents, senderFrame: {} })).toThrow("Invalid settings sender");
    // `ipcMain.handle` turns a thrown error into a rejected invoke for the panel.
    expect(() => s.choose({ sender: {}, senderFrame: {} }, "language", "zh-TW")).toThrow("Invalid settings sender");
    expect(s.act).not.toHaveBeenCalled();
  });

  it("applies an offered choice and reports the committed result", async () => {
    const s = setup();
    s.panel.show();
    const result = await s.choose(s.event(), "language", "zh-TW");
    expect(s.act).toHaveBeenCalledWith({ setLanguage: "zh-TW" });
    expect(result).toMatchObject({ applied: true });
    expect(result.view.language).toBe("zh-TW");
  });

  it("refuses arbitrary ids and locked groups without calling the handler", async () => {
    const s = setup();
    s.panel.show();
    for (const [group, choice] of [["quit", "now"], ["language", "fr"], [7, "zh-TW"]] as Array<[unknown, unknown]>) {
      expect(await s.choose(s.event(), group, choice)).toMatchObject({ applied: false });
    }
    s.setState({ type: "recording", startedAt: "2026-09-20T00:00:00Z" });
    expect(await s.choose(s.event(), "frameRate", "60")).toMatchObject({ applied: false });
    expect(s.act).not.toHaveBeenCalled();
    expect(s.log).toHaveBeenCalledWith(expect.stringContaining("refused"));
  });

  it("reports a save that did not commit, without closing the window", async () => {
    const s = setup({ act: vi.fn(async () => undefined) });
    s.panel.show();
    const result = await s.choose(s.event(), "language", "zh-TW");
    expect(result.applied).toBe(false);
    expect(result.view.language).toBe("en");
    expect(s.window().destroy).not.toHaveBeenCalled();
  });

  it("serializes saves in request order instead of failing the second one", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const act = vi.fn(async (action: AppAction) => {
      const id = JSON.stringify(action);
      order.push(`start ${id}`);
      if (order.length === 1) await gate;
      order.push(`end ${id}`);
    });
    const s = setup({ act });
    s.panel.show();
    const first = s.choose(s.event(), "language", "zh-TW");
    const second = s.choose(s.event(), "videoQuality", "high");
    await vi.waitFor(() => expect(act).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual([
      'start {"setLanguage":"zh-TW"}',
      'end {"setLanguage":"zh-TW"}',
      'start {"setQuality":{"videoQuality":"high"}}',
      'end {"setQuality":{"videoQuality":"high"}}',
    ]);
  });

  it("a failed save does not wedge the queue", async () => {
    const act = vi.fn(async (action: AppAction) => {
      if (typeof action !== "string" && "setLanguage" in action) throw new Error("disk full");
    });
    const s = setup({ act });
    s.panel.show();
    await expect(s.choose(s.event(), "language", "zh-TW")).rejects.toThrow("disk full");
    expect(await s.choose(s.event(), "videoQuality", "high")).toMatchObject({ applied: false });
    expect(act).toHaveBeenCalledTimes(2);
  });
});


it("authorizes capture and restores ownership on cancel, blur, close, timeout and recording lock", () => {
  vi.useFakeTimers();
  try {
    const s = setup();
    s.panel.show();
    const arm = (value: boolean) => mock.handlers.get("settings:capture")!(s.event(), value);
    expect(() => mock.handlers.get("settings:capture")!({ sender: {}, senderFrame: {} }, true)).toThrow();
    for (const end of [() => arm(false), () => s.window().events.get("blur")(), () => vi.advanceTimersByTime(15_000), () => { s.setState({ type: "starting" }); s.panel.refresh(); }]) {
      s.setState({ type: "idle" });
      expect(arm(true).groups.find((g: any) => g.id === "hotkey").capturing).toBe(true);
      end();
      expect(s.capture).toHaveBeenLastCalledWith(false);
    }
    expect(arm(true).groups.find((g: any) => g.id === "hotkey").capturing).toBe(false);
    s.setState({ type: "idle" });
    arm(true);
    s.panel.destroy();
    expect(s.capture).toHaveBeenLastCalledWith(false);
  } finally { vi.useRealTimers(); }
});

it("arms no capture and starts no drag once a quit has begun, before the tray says so too", async () => {
  let quitRequested = false;
  const drag = vi.fn(async () => true);
  const s = setup({ quitRequested: () => quitRequested, drag });
  s.live.library = { dir: "/d", loading: false, failed: false, files: [{ id: "abc", path: "/d/a.mp4", name: "a.mp4", size: 1, recordedAt: 0, version: "1" }] };
  s.panel.show();
  const arm = (value: boolean) => mock.handlers.get("settings:capture")!(s.event(), value);
  const capturing = (view: any): boolean => view.groups.find((g: any) => g.id === "hotkey").capturing;
  // In the 300 ms before `quitting` is set, and once it is.
  for (const begin of [() => { quitRequested = true; }, () => { s.live.quitting = true; }]) {
    begin();
    expect(capturing(arm(true))).toBe(false);
    expect((await s.choose(s.event(), "recordingFile:abc", "drag")).applied).toBe(false);
    quitRequested = false; delete s.live.quitting;
  }
  expect([s.capture.mock.calls.length, drag.mock.calls.length]).toEqual([0, 0]);
  // A declined quit leaves both working again.
  expect(capturing(arm(true))).toBe(true);
  expect((await s.choose(s.event(), "recordingFile:abc", "drag")).applied).toBe(true);
  arm(false);
});

it("ends capture even when saving throws and explains rejected candidates", async () => {
  const s = setup({ act: async () => { throw new Error("disk full"); } });
  s.panel.show();
  mock.handlers.get("settings:capture")!(s.event(), true);
  await expect(s.choose(s.event(), "hotkey", "Control+F12")).rejects.toThrow("disk full");
  expect(s.capture).toHaveBeenLastCalledWith(false);
  const result = await s.choose(s.event(), "hotkey", "Shift+R");
  expect(result).toMatchObject({ applied: false, failure: "A shortcut needs Command or Control.", refused: true });
});

it("distinguishes an expired editor from cancellation and a submitted save", async () => {
  vi.useFakeTimers();
  try {
    const s = setup();
    s.panel.show();
    const arm = (armed: boolean) => mock.handlers.get("settings:capture")!(s.event(), armed);
    const group = () => {
      const contents = mock.windows.at(-1)!.webContents;
      return mock.handlers.get("settings:read")!({ sender: contents, senderFrame: contents.mainFrame }).groups.find((g: any) => g.kind === "shortcut");
    };
    arm(true);
    vi.advanceTimersByTime(15_000);
    expect(group()).toMatchObject({ capturing: false, captureTimedOut: true });
    arm(true);
    expect(group().captureTimedOut).toBeUndefined();
    arm(false);
    expect(group().captureTimedOut).toBeUndefined();
    arm(true);
    vi.advanceTimersByTime(15_000);
    s.window().destroy();
    s.panel.show();
    expect(group().captureTimedOut).toBeUndefined();
    s.panel.destroy();
    mock.windows.length = 0;

    let finish!: () => void;
    const pending = setup({ act: () => new Promise<void>(resolve => { finish = resolve; }) });
    pending.panel.show();
    mock.handlers.get("settings:capture")!(pending.event(), true);
    const save = pending.choose(pending.event(), "hotkey", "Control+K");
    await Promise.resolve();
    vi.advanceTimersByTime(15_000);
    const savingGroup = mock.handlers.get("settings:read")!(pending.event()).groups.find((g: any) => g.kind === "shortcut");
    expect(savingGroup.capturing).toBe(false);
    expect(savingGroup.captureTimedOut).toBeUndefined();
    finish();
    await save;
    pending.panel.destroy();
  } finally { vi.useRealTimers(); }
});

it("keeps capture through a confirmed commit, then ends only that capture", async () => {
  let finish!: () => void;
  const act = vi.fn(async () => new Promise<void>(resolve => { finish = resolve; }));
  const s = setup({ act });
  s.panel.show();
  mock.handlers.get("settings:capture")!(s.event(), true);
  const save = s.choose(s.event(), "hotkey", "Control+K");
  await vi.waitFor(() => expect(act).toHaveBeenCalledTimes(1));
  expect(s.capture.mock.calls).toEqual([[true]]);
  finish();
  await save;
  expect(s.capture.mock.calls).toEqual([[true], [false]]);
});

it("restores a minimized panel, reuses it and creates one replacement after close", () => {
  const s = setup(); s.panel.show();
  const first = s.window(); ready(first); first.focus.mockClear();
  first.isMinimized.mockReturnValue(true);
  s.panel.show(); s.panel.show();
  expect(mock.windows).toHaveLength(1);
  expect(first.restore).toHaveBeenCalledTimes(2);
  expect(first.focus).toHaveBeenCalledTimes(2);
  first.destroy(); s.panel.show();
  expect(mock.windows).toHaveLength(2);
});
it("rejects the reserved Settings combination with localized feedback and ends capture", async () => {
  const s = setup(); s.panel.show(); s.live.language = "zh-TW";
  mock.handlers.get("settings:capture")!(s.event(), true);
  const result = await s.choose(s.event(), "hotkey", "Alt+CommandOrControl+,");
  expect(result.applied).toBe(false);
  expect(result).toMatchObject({ failure: "這個組合鍵保留用來開啟 RecordStuff。", refused: true });
  // Said once, in the card's error; the note still describes the registration.
  expect(result.view.groups.find((g: any) => g.id === "hotkey").note).toBeUndefined();
  expect(s.act).not.toHaveBeenCalled();
  expect(s.capture).toHaveBeenLastCalledWith(false);
});
it("restores capture ownership after renderer failure", () => {
  const s = setup(); s.panel.show();
  mock.handlers.get("settings:capture")!(s.event(), true);
  crash(s.window()); expect(s.capture).toHaveBeenLastCalledWith(false);
});


it("reauthorizes fixed footer ids during recording and returns link opening failures", async () => {
  const act = vi.fn(async () => false);
  const s = setup({ act, state: () => ({ type: "starting" }) });
  s.panel.show();
  const result = await s.choose(s.event(), "about", "website");
  expect(result.applied).toBe(false);
  expect(result).toHaveProperty("failure", "Could not open the link. Try again.");
  expect(act).toHaveBeenCalledWith("openWebsite");
  await s.choose(s.event(), "about", "https://evil.example");
  expect(act).toHaveBeenCalledTimes(1);
  s.panel.destroy();
});


it("does not report temporary shortcut suspension as an OS conflict while capturing", () => {
  const s = setup(); s.panel.show();
  s.live.hotkey = { ...s.live.hotkey, registered: false };
  const result = mock.handlers.get("settings:capture")!(s.event(), true);
  expect(result.groups.find((g: any) => g.id === "hotkey")).toMatchObject({ capturing: true });
  expect(result.groups.find((g: any) => g.id === "hotkey").diagnostics).toBeUndefined();
  // A retry would end the capture it is shown beside.
  expect(result.groups.find((g: any) => g.id === "hotkey").actions).toBeUndefined();
  s.panel.destroy();
});


it("reports save refusal rather than static screen help when recording starts", async () => {
  const s = setup({ state: () => ({ type: "starting" }) }); s.panel.show();
  const result = await s.choose(s.event(), "screen", "primary");
  expect(result).toHaveProperty("failure", "Could not apply this setting. Your current settings are shown.");
  expect(result.applied).toBe(false);
  expect(s.act).not.toHaveBeenCalled(); s.panel.destroy();
});


it("says where to allow Open at login when the system keeps it off, not that a save failed (2026-12-07)", async () => {
  const s = setup(); s.panel.show();
  s.live.openAtLogin = "approval";
  expect(await s.choose(s.event(), "openAtLogin", "on")).toMatchObject({ applied: false,
    failure: "RecordStuff needs approval to open at login. Allow it in System Settings → General → Login Items." });
  // A registration the system refused outright left nothing to allow.
  s.live.openAtLogin = "off";
  expect(await s.choose(s.event(), "openAtLogin", "on")).toMatchObject({ applied: false,
    failure: "RecordStuff could not be set to open at login. Try again." });
  s.panel.destroy();
});

it("says why a camera or microphone switch macOS refuses went back off, not that a save failed (2026-10-26)", async () => {
  const s = setup(); s.panel.show();
  s.live.camera = { enabled: false, available: true, access: "denied", layout: DEFAULT_CAMERA_LAYOUT };
  s.live.microphone = { enabled: false, access: "denied" };
  const camera = await s.choose(s.event(), "camera", "on");
  expect(camera).toMatchObject({ applied: false,
    failure: "RecordStuff cannot use the camera. Allow it in System Settings → Privacy & Security → Camera." });
  const microphone = await s.choose(s.event(), "microphone", "on");
  expect(microphone).toMatchObject({ applied: false,
    failure: "RecordStuff cannot use the microphone. Allow it in System Settings → Privacy & Security → Microphone." });
  s.panel.destroy();
});


describe("settings window size", () => {
  it("uses a compact default and fits saved dimensions to the display", () => {
    const fresh = setup(); fresh.panel.show();
    expect(fresh.window().options).toMatchObject({ width: 960, height: 640 });
    fresh.panel.destroy(); mock.windows.length = 0;
    const saved = setup({ geometry: { size: { width: 2000, height: 1500 }, save: vi.fn() } });
    saved.panel.show();
    expect(saved.window().options).toMatchObject({ width: 1440, height: 900 });
    saved.panel.destroy();
  });
  it("opens where it was last, on the display it lay on, and centred when that display has gone (2026-10-26)", async () => {
    const { screen } = await import("electron");
    const portrait = { x: -1080, y: -400, width: 1080, height: 1895 };
    const matching = vi.spyOn(screen, "getDisplayMatching").mockReturnValue({ bounds: portrait, workArea: portrait } as never);
    vi.useFakeTimers();
    try {
      const geometry = { size: { width: 1060, height: 1400 }, save: vi.fn(), position: { x: -1070, y: -117 } as { x: number; y: number } | undefined,
        savePosition: vi.fn((place: { x: number; y: number }) => { geometry.position = place; }) };
      const s = setup({ geometry }); s.panel.show();
      const last = () => mock.windows.at(-1)!;
      // On the portrait display, at its place and size, not centred on the display under the pointer.
      expect(s.window().options).toMatchObject({ x: -1070, y: -117, width: 1060, height: 1400 });
      // A move is saved once it settles, and the place again as the window closes.
      s.window().getPosition.mockReturnValue([-1000, -100]); s.window().events.get("move")!();
      expect(geometry.savePosition).not.toHaveBeenCalled();
      vi.advanceTimersByTime(250);
      expect(geometry.savePosition).toHaveBeenCalledExactlyOnceWith({ x: -1000, y: -100 });
      s.window().getPosition.mockReturnValue([-990, -90]);
      s.window().close();
      expect(geometry.savePosition).toHaveBeenLastCalledWith({ x: -990, y: -90 });
      // A zoomed window's place is not saved.
      s.panel.show(); last().isMaximized.mockReturnValue(true); last().getPosition.mockReturnValue([0, 0]);
      last().close();
      expect(geometry.position).toEqual({ x: -990, y: -90 });
      // The display gone: the window opens centred on the display under the pointer, as a new window does.
      matching.mockReturnValue({ bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 0, width: 1440, height: 900 } } as never);
      s.panel.show();
      expect(last().options).toMatchObject({ x: 190, y: 0, width: 1060, height: 900 });
      s.panel.destroy();
    } finally { vi.useRealTimers(); matching.mockRestore(); }
  });
  it("debounces resize writes and flushes the final size before closing/reopening", () => {
    vi.useFakeTimers();
    try {
      // Like SettingsWindowState, a save is remembered in memory before its write finishes.
      const geometry = { size: { width: 600, height: 700 }, save: vi.fn((size: { width: number; height: number }) => { geometry.size = size; }) };
      const s = setup({ geometry }); s.panel.show();
      s.window().getSize.mockReturnValue([620, 710]); s.window().events.get("resize")!();
      s.window().getSize.mockReturnValue([640, 730]); s.window().events.get("resize")!();
      expect(geometry.save).not.toHaveBeenCalled();
      vi.advanceTimersByTime(250);
      expect(geometry.save).toHaveBeenCalledExactlyOnceWith({ width: 640, height: 730 });
      s.window().getSize.mockReturnValue([660, 750]); s.window().events.get("resize")!();
      s.window().events.get("closed")!();
      expect(geometry.save).toHaveBeenLastCalledWith({ width: 660, height: 750 });
      s.panel.show(); expect(mock.windows[1].options).toMatchObject({ width: 660, height: 750 });
      s.panel.destroy(); vi.runAllTimers(); expect(geometry.save).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
  it("flushes pending size on shutdown and ignores minimize dimensions", () => {
    const geometry = { size: { width: 600, height: 700 }, save: vi.fn() };
    const s = setup({ geometry }); s.panel.show();
    s.window().isMinimized.mockReturnValue(true);
    s.window().getSize.mockReturnValue([0, 0]); s.window().events.get("resize")!();
    s.window().isMinimized.mockReturnValue(false);
    s.window().getSize.mockReturnValue([700, 800]); s.window().events.get("resize")!();
    s.panel.destroy();
    expect(geometry.save).toHaveBeenCalledExactlyOnceWith({ width: 700, height: 800 });
  });
  it("keeps the size from before zoom or full screen, dropping the sizes their animations pass through (2026-10-08)", () => {
    const geometry = { size: { width: 600, height: 700 }, save: vi.fn() };
    const s = setup({ geometry }); s.panel.show();
    const window = s.window();
    // An animation's frame, then the zoomed frame: neither is saved.
    window.getSize.mockReturnValue([900, 800]); window.events.get("resize")!();
    window.isMaximized.mockReturnValue(true);
    window.getSize.mockReturnValue([1440, 900]); window.events.get("resize")!();
    window.isMaximized.mockReturnValue(false);
    window.fullScreen = true;
    window.getSize.mockReturnValue([1512, 982]); window.events.get("resize")!();
    window.events.get("closed")!();
    expect(geometry.save).not.toHaveBeenCalled();
    // Back to a plain window, its size is saved again.
    s.panel.show();
    mock.windows[1].getSize.mockReturnValue([700, 800]); mock.windows[1].events.get("resize")!();
    s.panel.destroy();
    expect(geometry.save).toHaveBeenCalledExactlyOnceWith({ width: 700, height: 800 });
  });
});

it("a new window shows the first page of failures again, however far the last one paged", async () => {
  const s = setup();
  s.live.recordingResults = Array.from({ length: 120 }, (_, index) => ({
    id: `f${index}`, code: "disk_full" as const, detail: "", occurredAt: "2026-09-24T12:00:00Z", outcome: "empty" as const, acknowledged: false,
  }));
  s.panel.show();
  expect(s.read(s.event()).recordingResults).toHaveLength(50);
  expect((await s.choose(s.event(), "history", "more")).view.recordingResults).toHaveLength(100);
  s.window().events.get("closed")!();
  s.panel.show();
  expect(s.read(from(mock.windows[1]))).toMatchObject({ recordingResultsRemaining: 70 });
  expect(s.read(from(mock.windows[1])).recordingResults).toHaveLength(50);
  s.panel.destroy();
});

it("explicit result entry focuses via a stable token without acknowledging the result", () => {
  const s = setup();
  s.live.recordingResults = [{ id: "f", code: "disk_full", detail: "", occurredAt: "2026-09-24T12:00:00Z", outcome: "empty", acknowledged: false }];
  s.panel.showRecordingResult();
  expect(s.read(s.event())).toMatchObject({ resultFocus: 1, recordingResults: [{ acknowledged: false }] });
  s.panel.refresh();
  expect(s.read(s.event()).resultFocus).toBe(1);
  s.panel.showRecordingResult();
  expect(s.read(s.event()).resultFocus).toBe(2);
  expect(s.read(s.event()).entryTab).toBeUndefined();
  expect(s.act).not.toHaveBeenCalled();
  s.panel.destroy();
});

it("the shortcut entry names the General tab with a new token, and an ordinary open names none", () => {
  const s = setup();
  s.panel.showShortcut();
  expect(s.read(s.event())).toMatchObject({ resultFocus: 1, entryTab: "general" });
  s.panel.showRecordingResult();
  expect(s.read(s.event()).resultFocus).toBe(2);
  expect(s.read(s.event()).entryTab).toBeUndefined();
  s.panel.showRecording();
  expect(s.read(s.event())).toMatchObject({ resultFocus: 3, entryTab: "recording" });
  // Help → Keyboard Shortcuts (plan 073).
  s.panel.showShortcutList();
  expect(s.read(s.event())).toMatchObject({ resultFocus: 4, entryTab: "shortcuts" });
  s.panel.show();
  expect(s.read(s.event())).toMatchObject({ resultFocus: 0 });
  expect(s.read(s.event()).entryTab).toBeUndefined();
  s.panel.destroy();
});

it("a saved recording's entry names Recordings and that recording with a new token, and an ordinary open names neither", () => {
  const s = setup();
  s.panel.showLibrary("abc123");
  expect(s.read(s.event())).toMatchObject({ resultFocus: 1, entryTab: "library", libraryFocus: "abc123" });
  s.panel.showLibrary();
  expect(s.read(s.event())).toMatchObject({ resultFocus: 2, entryTab: "library" });
  expect(s.read(s.event())).not.toHaveProperty("libraryFocus");
  s.panel.show();
  expect(s.read(s.event())).not.toHaveProperty("libraryFocus");
  expect(s.read(s.event()).entryTab).toBeUndefined();
  s.panel.destroy();
});

it("routes the exact offered recording result through act and returns its applied result", async () => {
  const act = vi.fn(async (_action: AppAction) => false);
  const ctx = setup({ act });
  ctx.live.recordingResults = [{ id: "failure-a", occurredAt: "2026-09-24T12:00:00Z", code: "disk_full", detail: "", outcome: "empty", acknowledged: false }];
  ctx.panel.show();
  await Promise.resolve();
  expect((await ctx.choose(ctx.event(), "recordingResult:old", "acknowledge")).applied).toBe(false);
  expect(act).not.toHaveBeenCalled();
  expect((await ctx.choose(ctx.event(), "recordingResult:failure-a", "acknowledge")).applied).toBe(false);
  expect(act).toHaveBeenCalledExactlyOnceWith({ recordingResult: { id: "failure-a", action: "acknowledge" } });
  act.mockResolvedValueOnce(true);
  expect((await ctx.choose(ctx.event(), "recordingResult:failure-a", "acknowledge")).applied).toBe(true);
  ctx.panel.destroy();
});

it("runs a result action beside preference saves and shortcut capture instead of queueing behind them", async () => {
  let releasePreference!: () => void, releaseResult!: (applied: boolean) => void;
  const act = vi.fn((action: AppAction) => typeof action !== "string" && "recordingResult" in action
    ? new Promise<boolean>(resolve => { releaseResult = resolve; })
    : new Promise<void>(resolve => { releasePreference = resolve; }));
  const s = setup({ act });
  s.live.recordingResults = [{ id: "f", occurredAt: "2026-09-24T12:00:00Z", code: "disk_full", detail: "", outcome: "empty", acknowledged: false }];
  s.panel.show();
  const preference = s.choose(s.event(), "language", "zh-TW");
  const result = s.choose(s.event(), "recordingResult:f", "acknowledge");
  await vi.waitFor(() => expect(act).toHaveBeenCalledTimes(2));
  expect(mock.handlers.get("settings:capture")!(s.event(), true)).toBeTruthy();
  releaseResult(false);
  expect(await result).toMatchObject({ applied: false, failure: expect.any(String) });
  // A slow durable save neither ends capture nor waits for the preference queue.
  expect(s.capture).toHaveBeenCalledExactlyOnceWith(true);
  const another = s.choose(s.event(), "recordingResult:f", "acknowledge");
  await vi.waitFor(() => expect(act).toHaveBeenCalledTimes(3));
  releaseResult(true);
  expect(await another).toMatchObject({ applied: true });
  releasePreference();
  await preference;
  s.panel.destroy();
});

/**
 * The panel wired to the production shortcut owner, a fake OS registry and a
 * settings store whose writes stay pending until the test settles them.
 */
function wired() {
  const registered = new Map<string, () => void>();
  const globalShortcut = {
    register: vi.fn((accelerator: string, callback: () => void) => {
      if (registered.has(accelerator)) return false;
      registered.set(accelerator, callback);
      return true;
    }),
    unregister: vi.fn((accelerator: string) => { registered.delete(accelerator); }),
  };
  let saved: HotkeySettings = { ...DEFAULT_HOTKEY };
  let state: RecordingState = { type: "idle" };
  const writes: Array<{ setting: HotkeySettings; succeed: () => void; fail: () => void }> = [];
  const store = {
    get hotkey() { return saved; },
    setHotkey: (setting: HotkeySettings) => new Promise<void>((resolve, reject) => writes.push({
      setting, succeed: () => { saved = { ...setting }; resolve(); }, fail: () => reject(new Error("controlled write failure")),
    })),
  };
  const writeFailed = vi.fn();
  let panel!: SettingsWindow;
  const refresh = (): void => panel.refresh();
  const setState = (next: RecordingState): void => { state = next; panel.refresh(); shortcuts.flush(); };
  const toggle = vi.fn(() => setState(state.type === "idle" ? { type: "recording", startedAt: "2026-09-25T00:00:00Z" } : { type: "idle" }));
  const shortcuts = new AppShortcuts({
    globalShortcut, platform: "darwin", toggle, store, settled: () => preferencesUnlocked(state), log: () => undefined,
    openSettings: () => panel.show(), notifyRegistrationFailed: vi.fn(), notifyWriteFailed: writeFailed, refresh,
  });
  panel = new SettingsWindow({
    state: () => state,
    context: () => ({ ...context, hotkey: { ...saved, registered: shortcuts.registered } }),
    capture: armed => shortcuts.capture(armed),
    // The same routing as main's handleAction for this action.
    act: async action => { if (typeof action !== "string" && "setHotkey" in action) await shortcuts.set(action.setHotkey); },
    log: () => undefined,
  });
  shortcuts.start();
  const latest = () => mock.windows.at(-1);
  return {
    panel, writes, writeFailed, toggle, setState,
    saved: () => saved,
    live: () => [...registered.keys()].sort(),
    press: (accelerator: string) => registered.get(accelerator)?.(),
    latest,
    arm: (armed = true, window = latest()) => mock.handlers.get("settings:capture")!(from(window), armed),
    choose: (group: string, choice: string, window = latest()) =>
      mock.handlers.get("settings:choose")!(from(window), group, choice) as Promise<{ view: any; applied: boolean }>,
    shown: (window = latest()) => {
      const group = mock.handlers.get("settings:read")!(from(window)).groups.find((g: any) => g.id === "hotkey");
      return { value: group.choices.find((c: any) => c.checked)?.id, capturing: group.capturing, unavailable: Boolean(group.diagnostics?.length) };
    },
  };
}
const OLD = [DEFAULT_HOTKEY.accelerator, SETTINGS_SHORTCUT].sort();
const NEW = ["Control+K", SETTINGS_SHORTCUT].sort();

describe("capture lease and the confirmed save it started", () => {
  const releases: Array<[string, (w: ReturnType<typeof wired>) => void]> = [
    ["cancel", w => w.arm(false)],
    ["blur", w => w.latest().events.get("blur")()],
    ["timeout", () => vi.advanceTimersByTime(15_000)],
    ["close", w => w.latest().destroy()],
    ["renderer failure", w => crash(w.latest())],
    ["shutdown", w => w.panel.destroy()],
  ];
  for (const [name, release] of releases) for (const outcome of ["success", "failure"] as const) {
    it(`${name} during a stalled ${outcome} restores the committed keys at once; the save decides afterwards`, async () => {
      vi.useFakeTimers();
      try {
        const w = wired();
        w.panel.show();
        expect(w.live()).toEqual(OLD);
        w.arm();
        expect(w.live()).toEqual([]);
        const save = w.choose("hotkey", "Control+K");
        await vi.waitFor(() => expect(w.writes).toHaveLength(1));
        release(w);
        // Suspension ends now, not when the stalled write returns.
        expect(w.live()).toEqual(OLD);
        vi.advanceTimersByTime(20_000);
        expect(w.live()).toEqual(OLD);
        expect(w.saved()).toEqual(DEFAULT_HOTKEY);
        if (outcome === "success") w.writes[0]!.succeed(); else w.writes[0]!.fail();
        await save;
        expect(w.live()).toEqual(outcome === "success" ? NEW : OLD);
        expect(w.saved()).toEqual(outcome === "success" ? { enabled: true, accelerator: "Control+K" } : DEFAULT_HOTKEY);
        expect(w.writeFailed).toHaveBeenCalledTimes(outcome === "success" ? 0 : 1);
        if (name !== "shutdown") {
          w.panel.show();
          expect(w.shown()).toEqual({ value: outcome === "success" ? "Control+K" : DEFAULT_HOTKEY.accelerator, capturing: false, unavailable: false });
        }
      } finally { vi.useRealTimers(); }
    });
  }

  it("a recording started with the restored key keeps it as the stop key until it settles", async () => {
    const w = wired();
    w.panel.show(); w.arm();
    const save = w.choose("hotkey", "Control+K");
    await vi.waitFor(() => expect(w.writes).toHaveLength(1));
    w.latest().destroy();
    w.press(DEFAULT_HOTKEY.accelerator);
    expect(w.toggle).toHaveBeenCalledTimes(1);
    w.writes[0]!.succeed();
    await save;
    expect(w.saved().accelerator).toBe("Control+K");
    // Saved, not yet live: the recording can still be stopped with its own key.
    expect(w.live()).toEqual(OLD);
    w.panel.show();
    expect(w.shown()).toMatchObject({ value: "Control+K", unavailable: true });
    w.press(DEFAULT_HOTKEY.accelerator);
    expect(w.toggle).toHaveBeenCalledTimes(2);
    expect(w.live()).toEqual(NEW);
    expect(w.shown()).toEqual({ value: "Control+K", capturing: false, unavailable: false });
  });

  it("an old save finishing while a reopened window captures neither ends nor pre-empts that capture", async () => {
    const w = wired();
    w.panel.show(); w.arm();
    const save = w.choose("hotkey", "Control+K");
    await vi.waitFor(() => expect(w.writes).toHaveLength(1));
    const first = w.latest();
    first.destroy();
    w.panel.show();
    expect(w.latest()).not.toBe(first);
    expect(w.shown().value).toBe(DEFAULT_HOTKEY.accelerator);
    w.arm();
    expect(w.live()).toEqual([]);
    w.writes[0]!.succeed();
    await save;
    // The new window sees the committed value while its capture still holds both keys.
    expect(w.shown()).toEqual({ value: "Control+K", capturing: true, unavailable: false });
    expect(w.live()).toEqual([]);
    // The old window can no longer reach this capture.
    expect(() => w.arm(false, first)).toThrow("Invalid settings sender");
    expect(w.live()).toEqual([]);
    w.arm(false);
    expect(w.live()).toEqual(NEW);
  });

  it("a crash abandons an unconfirmed draft: nothing is saved and the committed keys return", () => {
    const w = wired();
    w.panel.show(); w.arm();
    crash(w.latest());
    expect(w.writes).toHaveLength(0);
    expect(w.live()).toEqual(OLD);
    w.panel.show();
    expect(w.shown()).toEqual({ value: DEFAULT_HOTKEY.accelerator, capturing: false, unavailable: false });
  });
});

describe("crashed and replaced settings windows", () => {
  it("disposes a crashed window so the next show creates and loads a usable one, without reloading on its own", () => {
    const s = setup();
    for (let round = 1; round <= 3; round++) {
      s.panel.show();
      const window = mock.windows.at(-1);
      expect(mock.windows).toHaveLength(round);
      expect(window.loadFile).toHaveBeenCalledTimes(1);
      crash(window);
      expect(window.destroy).toHaveBeenCalledTimes(1);
      expect(() => s.read(from(window))).toThrow("Invalid settings sender");
      // Nothing is recreated until the user asks again.
      expect(mock.windows).toHaveLength(round);
    }
    s.panel.show();
    expect(mock.windows).toHaveLength(4);
    expect(s.read(from(mock.windows[3]))).toMatchObject({ title: "RecordStuff" });
    expect(s.log).toHaveBeenCalledWith(expect.stringContaining("renderer gone (crashed)"));
  });

  it("late events from an old window cannot clear its replacement or release the replacement's capture", () => {
    const s = setup();
    s.panel.show();
    const old = mock.windows[0];
    crash(old);
    s.panel.show();
    const replacement = mock.windows[1];
    mock.handlers.get("settings:capture")!(from(replacement), true);
    old.events.get("blur")();
    old.events.get("closed")();
    crash(old);
    expect(s.capture.mock.calls).toEqual([[true]]);
    expect(s.read(from(replacement)).groups.find((g: any) => g.id === "hotkey").capturing).toBe(true);
    // The old window's late first paint or content marks nothing: the replacement still waits for its own.
    old.events.get("ready-to-show")();
    expect(() => ready(old)).toThrow("Invalid settings sender");
    s.panel.show();
    expect(replacement.focus).not.toHaveBeenCalled();
    ready(replacement);
    s.panel.show();
    expect(mock.windows).toHaveLength(2);
    expect(replacement.focus).toHaveBeenCalled();
  });

  it("a failed load is disposed and the next show loads a working window", async () => {
    const s = setup();
    mock.failNextLoad("nope");
    s.panel.show();
    await vi.waitFor(() => expect(mock.windows[0].destroy).toHaveBeenCalled());
    mock.resetLoad();
    s.panel.show();
    expect(mock.windows).toHaveLength(2);
    expect(mock.windows[1].loadFile).toHaveBeenCalledTimes(1);
    expect(s.read(from(mock.windows[1]))).toMatchObject({ title: "RecordStuff" });
  });
});

describe("the status card's action", () => {
  it("runs the fix the card offers, through the tray's own action, and keeps the window", async () => {
    const s = setup();
    s.panel.show();
    expect(await s.choose(s.event(), "status", "start")).toMatchObject({ applied: false });
    s.setState({ type: "needsPermission", needsRelaunch: false });
    expect(await s.choose(s.event(), "status", "permission")).toMatchObject({ applied: true });
    expect(s.act).toHaveBeenCalledWith("openPermissionSettings");
    expect(s.act).toHaveBeenCalledTimes(1);
    expect(s.window().close).not.toHaveBeenCalled();
  });
});

it("says Show log failed in its own words, not as a link that would not open", async () => {
  const s = setup({ act: vi.fn(async () => false) });
  s.panel.show();
  expect(await s.choose(s.event(), "log", "show")).toMatchObject({ applied: false, failure: "Could not complete this action. Try again." });
  expect(await s.choose(s.event(), "about", "website")).toMatchObject({ applied: false, failure: "Could not open the link. Try again." });
  // Show in Finder whose problem only waits for a notice after the recording says so now (the opener answered false).
  expect(await s.choose(s.event(), "outputFolder", "reveal")).toMatchObject({ applied: false, failure: "Could not open the output folder" });
  s.panel.destroy();
});

describe("the one Settings window description, shared with the Settings fixture", () => {
  const base = { preloadPath: "/out/preload/settings.js", title: "RecordStuff", size: { width: 960, height: 640 }, workArea: { x: 100, y: 25, width: 1440, height: 875 } };
  it("insets the window controls in the page on macOS and keeps the native frame elsewhere", () => {
    const mac = settingsWindowOptions({ ...base, platform: "darwin" });
    // Zoom and full screen are the system's own (2026-10-08).
    expect(mac).not.toHaveProperty("maximizable");
    expect(mac).not.toHaveProperty("fullscreenable");
    // A recording played full screen moves it over the menu bar's strip too (issue #88).
    expect(mac).toMatchObject({ titleBarStyle: "hiddenInset", trafficLightPosition: TRAFFIC_LIGHT_POSITION, show: false, enableLargerThanScreen: true,
      webPreferences: { preload: "/out/preload/settings.js", sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } });
    const windows = settingsWindowOptions({ ...base, platform: "win32" });
    expect(windows).not.toHaveProperty("titleBarStyle");
    expect(windows).not.toHaveProperty("enableLargerThanScreen");
    expect(windows).not.toHaveProperty("trafficLightPosition");
    // The controls' zone covers them with air to spare (three 16 pt buttons 7 pt apart, as macOS 26 draws them).
    expect(TRAFFIC_LIGHT_POSITION.x + 3 * 16 + 2 * 7).toBeLessThan(TRAFFIC_LIGHT_ZONE.width);
  });
  it("fits the size to the work area, centres it there, and lowers the minimum to fit a small screen", () => {
    expect(settingsWindowOptions({ ...base, platform: "darwin" })).toMatchObject({ width: 960, height: 640, x: 340, y: 143, minWidth: 380, minHeight: 360 });
    expect(settingsWindowOptions({ ...base, platform: "darwin", size: { width: 2000, height: 2000 }, workArea: { x: 0, y: 0, width: 360, height: 300 } }))
      .toMatchObject({ width: 360, height: 300, x: 0, y: 0, minWidth: 360, minHeight: 300 });
  });
});

describe("the page's zoom (2026-10-05)", () => {
  it("steps between 80% and 150%, and reads ⌘= ⌘+ ⌘- ⌘0 on macOS and Ctrl elsewhere", () => {
    expect([nextZoom(1, "in"), nextZoom(1.5, "in"), nextZoom(1, "out"), nextZoom(0.8, "out"), nextZoom(1.25, "reset"), nextZoom(1.17, "out")])
      .toEqual([1.1, 1.5, 0.9, 0.8, 1, 1.1]);
    const key = (key: string, extra: Partial<{ meta: boolean; control: boolean; alt: boolean; type: string }> = {}) =>
      ({ type: "keyDown", key, meta: false, control: false, alt: false, ...extra });
    expect(["=", "+", "-", "_", "0", "9"].map(k => zoomRequest(key(k, { meta: true }), "darwin"))).toEqual(["in", "in", "out", "out", "reset", undefined]);
    expect(zoomRequest(key("=", { control: true }), "darwin")).toBeUndefined();
    expect(zoomRequest(key("=", { meta: true, alt: true }), "darwin")).toBeUndefined();
    expect(zoomRequest(key("=", { meta: true, type: "keyUp" }), "darwin")).toBeUndefined();
    expect(zoomRequest(key("-", { control: true }), "win32")).toBe("out");
  });
  it("zooms on the keys the Keyboard Shortcuts tab lists (plan 073)", () => {
    const listed = { zoomIn: "in", zoomOut: "out", zoomReset: "reset" } as const;
    for (const platform of ["darwin", "win32"] as const) {
      for (const row of shortcutCatalog(platform).filter((entry) => entry.id in listed)) {
        const [modifier, name] = row.keys[0]!.split("+") as [string, string];
        expect(modifier, row.id).toBe("CommandOrControl");
        const key = name === "Plus" ? "+" : name;
        const input = { type: "keyDown", key, meta: platform === "darwin", control: platform !== "darwin", alt: false };
        expect(zoomRequest(input, platform), `${platform} ${row.id}`).toBe(listed[row.id as keyof typeof listed]);
      }
    }
  });
  it("zooms its own page alone, from the saved factor, and remembers each step", () => {
    const saveZoom = vi.fn();
    const s = setup({ geometry: { size: { width: 960, height: 640 }, save: vi.fn(), zoom: 1.25, saveZoom } });
    s.panel.show();
    const contents = s.window().webContents;
    expect(contents.setZoomMode).toHaveBeenCalledWith("isolated");
    expect(contents.setZoomFactor).toHaveBeenLastCalledWith(1.25);
    const input = contents.on.mock.calls.find((call: any[]) => call[0] === "before-input-event")[1];
    const event = { preventDefault: vi.fn() };
    input(event, { type: "keyDown", key: "=", meta: process.platform === "darwin", control: process.platform !== "darwin", alt: false });
    expect(event.preventDefault).toHaveBeenCalled();
    expect(saveZoom).toHaveBeenLastCalledWith(1.5);
    expect(contents.setZoomFactor).toHaveBeenLastCalledWith(1.5);
    expect(contents.send).toHaveBeenLastCalledWith("settings:zoom-changed", { factor: 1.5, canZoomIn: false, canZoomOut: true });
  });
  it("leaves the zoom keys to the page while the shortcut editor records them", () => {
    const s = setup();
    s.panel.show();
    const contents = s.window().webContents;
    const input = contents.on.mock.calls.find((call: any[]) => call[0] === "before-input-event")[1];
    const press = (key: string) => {
      const event = { preventDefault: vi.fn() };
      input(event, { type: "keyDown", key, meta: process.platform === "darwin", control: process.platform !== "darwin", alt: false });
      return event.preventDefault.mock.calls.length > 0;
    };
    const arm = (armed: boolean) => mock.handlers.get("settings:capture")!(s.event(), armed);
    arm(true);
    expect(["=", "+", "-", "_", "0"].map(press)).toEqual([false, false, false, false, false]);
    expect(contents.setZoomFactor).toHaveBeenLastCalledWith(1);
    arm(false);
    expect(press("=")).toBe(true);
    expect(contents.setZoomFactor).toHaveBeenLastCalledWith(1.1);
  });
  it("authorizes toast actions, rejects arbitrary requests, and shares their factor with keyboard zoom", () => {
    const s = setup();
    s.panel.show();
    const zoom = mock.handlers.get("settings:zoom")!;
    expect(() => zoom({ ...s.event(), senderFrame: {} }, "in")).toThrow("Invalid settings sender");
    expect(() => zoom(s.event(), 2)).toThrow("Invalid zoom request");
    zoom(s.event(), "out");
    expect(s.window().webContents.setZoomFactor).toHaveBeenLastCalledWith(0.9);
    s.panel.zoom("out");
    expect(s.window().webContents.send).toHaveBeenLastCalledWith("settings:zoom-changed", { factor: 0.8, canZoomIn: true, canZoomOut: false });
    zoom(s.event(), "reset");
    expect(s.window().webContents.setZoomFactor).toHaveBeenLastCalledWith(1);
  });
});

describe("a recording's new name (2026-10-05)", () => {
  const library = { dir: "/tmp/recordings", loading: false, failed: false,
    files: [{ id: "a", path: "/tmp/recordings/a.mp4", name: "a.mp4", size: 1, recordedAt: 0, version: "v" }] };
  it("renames only a listed recording through the library, and answers with its new id or why not", async () => {
    const rename = vi.fn(async (_id: string, name: string) => name === "Taken" ? { problem: "exists" as const } : { id: "b" });
    const s = setup({ rename });
    s.live.library = library;
    s.panel.show();
    await expect(s.choose(s.event(), "recordingFile:a", { action: "rename", name: "Demo" })).resolves.toMatchObject({ applied: true, renamed: "b" });
    expect(rename).toHaveBeenCalledWith("a", "Demo");
    await expect(s.choose(s.event(), "recordingFile:a", { action: "rename", name: "Taken" }))
      .resolves.toMatchObject({ applied: false, failure: "A file with this name is already in the folder." });
    await expect(s.choose(s.event(), "recordingFile:/etc/passwd", { action: "rename", name: "x" }))
      .resolves.toMatchObject({ applied: false, failure: "This recording is no longer in the folder." });
    expect(rename).toHaveBeenCalledTimes(2);
  });
  it("moves only a listed recording, and says why a move did not happen (plan 071)", async () => {
    const move = vi.fn(async (_id: string, folder: string | null) => folder === "Gone" ? { problem: "folderMissing" as const }
      : folder === "Full" ? { problem: "exists" as const } : { id: "c" });
    const s = setup({ move });
    s.live.library = library;
    s.panel.show();
    await expect(s.choose(s.event(), "recordingFile:a", { action: "move", folder: "Demos" })).resolves.toMatchObject({ applied: true, renamed: "c" });
    await expect(s.choose(s.event(), "recordingFile:a", { action: "move", folder: null })).resolves.toMatchObject({ applied: true });
    expect(move.mock.calls).toEqual([["a", "Demos"], ["a", null]]);
    await expect(s.choose(s.event(), "recordingFile:a", { action: "move", folder: "Gone" }))
      .resolves.toMatchObject({ applied: false, failure: "This category no longer exists." });
    await expect(s.choose(s.event(), "recordingFile:a", { action: "move", folder: "Full" }))
      .resolves.toMatchObject({ applied: false, failure: "A recording with this name is already in that category." });
    await expect(s.choose(s.event(), "recordingFile:zz", { action: "move", folder: "Demos" }))
      .resolves.toMatchObject({ applied: false, failure: "This recording is no longer in the folder." });
    // A folder that is not a string, or a path smuggled as a move, never reaches the library.
    await expect(s.choose(s.event(), "recordingFile:a", { action: "move", folder: 3 })).resolves.toMatchObject({ applied: false });
    expect(move).toHaveBeenCalledTimes(4);
  });
  it("routes the folder actions to the library, refusing malformed ones and any during a quit (plan 071)", async () => {
    let quitting = false;
    const folders = {
      create: vi.fn(async (name: string) => name === "Foo.app" ? { problem: "extension" as const } : { folder: name }),
      rename: vi.fn(async (_folder: string, name: string) => ({ folder: name })),
      remove: vi.fn(async (folder: string) => folder === "Kept" ? { problem: "notEmpty" as const } : true as const),
      show: vi.fn(async (folder: string | null | undefined) => folder === "Gone" ? { problem: "missing" as const } : true as const),
      favorite: vi.fn(async (_folder: string, _favorite: boolean) => true as const),
    };
    const s = setup({ folders, quitRequested: () => quitting });
    s.live.library = library;
    s.panel.show();
    await expect(s.choose(s.event(), "libraryFolder", { action: "createFolder", name: "Demos" })).resolves.toMatchObject({ applied: true, folder: "Demos" });
    await expect(s.choose(s.event(), "libraryFolder", { action: "createFolder", name: "Foo.app" }))
      .resolves.toMatchObject({ applied: false, failure: "A category name cannot end in an extension such as .app." });
    await expect(s.choose(s.event(), "libraryFolder", { action: "renameFolder", folder: "Demos", name: "Talks" })).resolves.toMatchObject({ applied: true, folder: "Talks" });
    await expect(s.choose(s.event(), "libraryFolder", { action: "removeFolder", folder: "Talks" })).resolves.toMatchObject({ applied: true });
    await expect(s.choose(s.event(), "libraryFolder", { action: "removeFolder", folder: "Kept" }))
      .resolves.toMatchObject({ applied: false, failure: "Only an empty category can be deleted." });
    await expect(s.choose(s.event(), "libraryFolder", { action: "renameFolder", folder: "Demos" })).resolves.toMatchObject({ applied: false });
    // The category shown and the favorites are remembered through the library's own checks (2026-10-09).
    await expect(s.choose(s.event(), "libraryFolder", { action: "showFolder", folder: "Talks" })).resolves.toMatchObject({ applied: true });
    await expect(s.choose(s.event(), "libraryFolder", { action: "showFolder", folder: null })).resolves.toMatchObject({ applied: true });
    await expect(s.choose(s.event(), "libraryFolder", { action: "showAll" })).resolves.toMatchObject({ applied: true });
    await expect(s.choose(s.event(), "libraryFolder", { action: "showFolder", folder: "Gone" }))
      .resolves.toMatchObject({ applied: false, failure: "This category no longer exists." });
    await expect(s.choose(s.event(), "libraryFolder", { action: "favorite", folder: "Talks", favorite: true })).resolves.toMatchObject({ applied: true });
    await expect(s.choose(s.event(), "libraryFolder", { action: "favorite", folder: "Talks", favorite: "yes" })).resolves.toMatchObject({ applied: false });
    expect([folders.show.mock.calls, folders.favorite.mock.calls]).toEqual([[["Talks"], [null], [undefined], ["Gone"]], [["Talks", true]]]);
    await expect(s.choose(s.event(), "libraryFolder", "createFolder")).resolves.toMatchObject({ applied: false });
    quitting = true;
    await expect(s.choose(s.event(), "libraryFolder", { action: "createFolder", name: "Late" })).resolves.toMatchObject({ applied: false });
    expect([folders.create.mock.calls, folders.rename.mock.calls, folders.remove.mock.calls]).toEqual([[["Demos"], ["Foo.app"]], [["Demos", "Talks"]], [["Talks"], ["Kept"]]]);
  });
  it("routes the layout and Undo to the app's handler, and refuses Undo with nothing waiting", async () => {
    const act = vi.fn(async (action: AppAction) => action === "undoTrash" ? true : undefined);
    const s = setup({ act });
    s.live.library = { ...library, trashed: { name: "a.mp4" } };
    s.panel.show();
    await expect(s.choose(s.event(), "library", "undoTrash")).resolves.toMatchObject({ applied: true });
    expect(act).toHaveBeenCalledWith("undoTrash");
    s.live.library = library;
    await expect(s.choose(s.event(), "library", "undoTrash")).resolves.toMatchObject({ applied: false });
    act.mockImplementationOnce(async () => { s.live.libraryLayout = "list"; });
    await expect(s.choose(s.event(), "library", "list")).resolves.toMatchObject({ applied: true });
    expect(act).toHaveBeenLastCalledWith({ setLibraryLayout: "list" });
  });
  it("says why a typed file name pattern was refused", async () => {
    const s = setup();
    s.panel.show();
    await expect(s.choose(s.event(), "fileName", "Meeting {date}"))
      .resolves.toMatchObject({ applied: false, refused: true, failure: "Include {time} or {second} so each recording gets its own name." });
  });
});

describe("what a rename says when the edit could not follow (plan 100)", () => {
  const mac = process.platform === "darwin";
  it("says what was full, which folder or which code, that nothing changed, and offers the way out", () => {
    const full = moveFailureText({ problem: "editDiskFull", failure: new MoveFailure("editDiskFull", "/data/edits", "ENOSPC", 5 * 1024 * 1024) }, "en");
    expect(full.failure).toBe("Not renamed: the disk that holds RecordStuff's edits is full (5 MB free). Free some space, then try again. The recording and its edit are unchanged.");
    if (mac) expect(full.failureHelp).toEqual({ action: "storageSettings", label: "Open Storage settings" });
    const denied = moveFailureText({ problem: "editNoPermission", failure: new MoveFailure("editNoPermission", "/data/edits", "EACCES") }, "zh-TW");
    expect(denied.failure).toContain("（/data/edits）");
    expect(denied.failureHelp?.action).toBe("revealData");
    const odd = moveFailureText({ problem: "editFailed", failure: new MoveFailure("editFailed", "/data/edits", "EIO") }, "en");
    expect(odd).toEqual({ failure: "Not renamed: the edit could not be saved for the new name (error EIO). The recording and its edit are unchanged; the log has the details.",
      failureHelp: { action: "revealLog", label: "Show log" } });
    expect(moveFailureText({ problem: "editReadOnly" }, "en").failureHelp?.action).toBe("revealData");
    // An edit that cannot be read says so in plain words and how to rename anyway; no code, no way out to open.
    const unreadable = moveFailureText({ problem: "editUnreadable", failure: new MoveFailure("editUnreadable", "/data/edits", "EBADMSG") }, "zh-TW");
    expect(unreadable.failure).toBe("未重新命名：這段錄影的剪輯無法讀取（可能是較新版本的 RecordStuff 存的，或檔案在剪輯後被改過），所以無法跟著新名稱移動。錄影和剪輯都沒有變動。如果仍要改名，請從錄影的選單開啟編輯畫面，捨棄這份剪輯。");
    expect(unreadable.failureHelp).toBeUndefined();
    // A name's own problem is said as before, with no way out to offer.
    expect(moveFailureText({ problem: "exists" }, "en")).toEqual({ failure: "A file with this name is already in the folder." });
  });
});
