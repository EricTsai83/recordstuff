/**
 * The countdown digit (plan 040, docs/system-design/desktop.md#countdown-overlay):
 * a transparent, click-through, non-activating window at the top-right of
 * the recorded display that draws only the digit, sized for that display
 * (plan 045). It is created during preparation and destroyed when the
 * countdown ends, is cancelled or fails, so none remains between recordings.
 * It never activates RecordStuff or takes keyboard focus from the frontmost
 * app, and no content protection is applied: the overlay is gone before
 * capture begins.
 *
 * Main owns every value and every timing decision; the page only renders
 * what it is sent and cannot reply. Whether it also plays a tick with each
 * digit (plan 046) is fixed when the page loads, by a query parameter.
 */
import { BrowserWindow, type BrowserWindowConstructorOptions } from "electron";
import { COUNTDOWN_NOTICE_QUERY, COUNTDOWN_SOUND_QUERY, COUNTDOWN_TIMING, COUNTDOWN_VALUE_CHANNEL, overlayBounds, windowOverlayBounds, type CountdownValue, type Rectangle } from "../../shared/countdown";
import type { CountdownPresentation, CountdownPresenter } from "./recorder-contract";

export interface OverlayDisplay {
  id: string;
  /** The whole display, in points: it sizes the digit and is logged so acceptance can find it in the recorded frames. */
  bounds: Rectangle;
  workArea: Rectangle;
}

export interface CountdownOverlayOptions {
  preloadPath: string;
  htmlPath: string;
  /** The dev server's page URL; when absent, `htmlPath` is loaded. */
  devUrl?: string | undefined;
  /** The display DisplayMedia resolved for this session, when known. */
  display: () => OverlayDisplay | undefined;
  primaryDisplay: () => OverlayDisplay;
  /** The display most of `area` is on (Electron's `getDisplayMatching`), for a window's recording (plan 103, D6). */
  displayAt?: (area: Rectangle) => OverlayDisplay;
  platform: NodeJS.Platform;
  log: (message: string) => void;
}

/** Fixed, shadowless, frameless and unfocusable; macOS gets a non-activating panel. */
export function overlayWindowOptions(bounds: Rectangle, preloadPath: string, platform: NodeJS.Platform): BrowserWindowConstructorOptions {
  return {
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    roundedCorners: false,
    // NSWindowStyleMaskNonactivatingPanel: floats over full-screen apps without activating the app.
    ...(platform === "darwin" ? { type: "panel" } : {}),
    webPreferences: {
      preload: preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: false,
      // The tick plays without a user gesture; set explicitly rather than relying on Electron's default.
      autoplayPolicy: "no-user-gesture-required",
    },
  };
}

/** What the page learns when it loads: the tick (plan 046) and the line under the digit (plan 097). */
function pageQuery(presentation: CountdownPresentation): Record<string, string> {
  return { ...(presentation.sound ? { [COUNTDOWN_SOUND_QUERY]: "1" } : {}), ...(presentation.notice ? { [COUNTDOWN_NOTICE_QUERY]: presentation.notice } : {}) };
}

/** The development page URL with the same query `loadFile` passes. */
function withQuery(devUrl: string, query: Record<string, string>): string {
  const url = new URL(devUrl);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return url.href;
}

export class CountdownOverlay implements CountdownPresenter {
  private window: BrowserWindow | undefined;
  /** Whether the current window's page was loaded with the tick on, and with which line under the digit. */
  private sound = false;
  private notice: string | undefined;
  private loaded = false;
  /** The latest value, sent once the page has loaded. */
  private value: CountdownValue | undefined;
  private visible = false;
  private fading: { timer: ReturnType<typeof setTimeout>; done: () => void } | undefined;

  constructor(private readonly options: CountdownOverlayOptions) {}

  prepare(presentation: CountdownPresentation): void {
    if (this.window && !this.window.isDestroyed()) {
      if (this.sound === presentation.sound && this.notice === presentation.notice) return;
      // The page learns the flag and the line only when it loads, so different ones need a new page.
      this.close();
    }
    const primary = this.options.primaryDisplay();
    const window = new BrowserWindow(overlayWindowOptions(overlayBounds(primary.bounds, primary.workArea, presentation.notice !== undefined), this.options.preloadPath, this.options.platform));
    this.window = window;
    this.sound = presentation.sound;
    this.notice = presentation.notice;
    this.loaded = false;
    this.value = undefined;
    this.visible = false;
    window.setAlwaysOnTop(true, "screen-saver");
    // Transforming the process would flash windows: it is an accessory app, or a regular one while Settings is open.
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.setIgnoreMouseEvents(true);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    // A window the overlay already closed or replaced is no failure: destroying it ends its page and rejects its load
    // (an attempt that ends while preparing closes the overlay before its page loads), so only the current one is told.
    window.webContents.on("render-process-gone", (_event, details) => {
      if (this.window !== window) return;
      this.options.log(`countdown overlay: render process gone (${details.reason}); the tray still shows the countdown`);
      this.close();
    });
    window.webContents.once("did-finish-load", () => {
      if (this.window !== window || window.isDestroyed()) return;
      this.loaded = true;
      if (this.value !== undefined) this.send(this.value);
      if (this.visible) window.showInactive();
    });
    window.on("closed", () => {
      if (this.window === window) this.forget();
    });
    const query = pageQuery(presentation);
    const load = this.options.devUrl
      ? window.loadURL(withQuery(this.options.devUrl, query))
      : window.loadFile(this.options.htmlPath, Object.keys(query).length ? { query } : {});
    void load.catch((cause: unknown) => {
      if (this.window !== window) return;
      this.options.log(`countdown overlay: page failed to load: ${String(cause)}`);
      this.close();
    });
  }

  show(remaining: number, presentation: CountdownPresentation): void {
    this.prepare(presentation);
    const window = this.window;
    if (!window) return;
    // A window's recording (plan 103, D6): the digit at the window's top-right, sized for the display it is on.
    const recorded = presentation.window;
    const resolved = recorded && this.options.displayAt ? this.options.displayAt(recorded) : this.options.display();
    const display = resolved ?? this.options.primaryDisplay();
    if (!resolved) this.options.log(`countdown overlay: the recorded display is unknown; using the primary display ${display.id}`);
    // Sized for this display before the first value, so the digit never draws at the primary display's size.
    const notice = presentation.notice !== undefined;
    const bounds = recorded && this.options.displayAt ? windowOverlayBounds(recorded, display.bounds, display.workArea, notice)
      : overlayBounds(display.bounds, display.workArea, notice);
    window.setBounds(bounds);
    const whole = display.bounds;
    const at = recorded ? ` at window ${recorded.x},${recorded.y} ${recorded.width}x${recorded.height}` : "";
    this.options.log(`countdown overlay: display ${display.id} at ${bounds.x},${bounds.y} ${bounds.width}x${bounds.height} in display bounds ${whole.x},${whole.y} ${whole.width}x${whole.height}${at}`);
    this.visible = true;
    this.send(remaining);
    if (this.loaded) window.showInactive();
  }

  update(remaining: number): void {
    this.send(remaining);
  }

  /** Fades out, then destroys the window once the last faded frame has reached the screen. */
  dismiss(): Promise<void> {
    const window = this.window;
    if (!window || window.isDestroyed()) return Promise.resolve();
    if (!this.loaded || !this.visible) {
      this.close();
      return Promise.resolve();
    }
    this.send(null);
    return new Promise((resolve) => {
      this.endFade();
      const timer = setTimeout(() => {
        if (this.window === window) this.close();
        else this.endFade();
      }, COUNTDOWN_TIMING.fadeOutMs + COUNTDOWN_TIMING.settleMs);
      this.fading = { timer, done: resolve };
    });
  }

  /** Destroys the window at once; a pending dismissal resolves, since the digit is gone either way. */
  close(): void {
    this.endFade();
    const window = this.window;
    this.forget();
    if (window && !window.isDestroyed()) window.destroy();
  }

  private endFade(): void {
    const fading = this.fading;
    this.fading = undefined;
    if (!fading) return;
    clearTimeout(fading.timer);
    fading.done();
  }

  private forget(): void {
    this.window = undefined;
    this.sound = false;
    this.notice = undefined;
    this.loaded = false;
    this.value = undefined;
    this.visible = false;
  }

  private send(value: CountdownValue): void {
    this.value = value;
    const window = this.window;
    if (!window || window.isDestroyed() || !this.loaded) return;
    window.webContents.send(COUNTDOWN_VALUE_CHANNEL, value);
  }
}
