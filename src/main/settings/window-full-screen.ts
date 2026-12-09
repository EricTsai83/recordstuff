/**
 * A recording played full screen in RecordStuff's own window, the same video element going on (issue #88). Until 3.4.0 a
 * separate window loaded the recording again and faded in at its first frame, so every entry waited for a page and a
 * file to load: about 200 ms on macOS with a page kept ready, and the 2 s timeout on Windows (3.4.0's log, 2026-12-07).
 *
 * The window changes size at once, with nothing covering it, the same way on every platform (the maintainer's choice of
 * 2026-12-08, after recordings of nine transitions): Windows' own full screen, and on macOS the window moved over the
 * whole display and lifted above the menu bar and the Dock. The page lays out as the picture alone and says it has drawn
 * (`drawn`). Recorded at 60 frames a second on macOS, the built app shows one frame on the way in with the window grown
 * before its page has redrawn, and one to three on the way out (17–50 ms), which the maintainer did not see by eye and
 * accepted (2026-12-08). Players such as mpv and IINA go full screen this way when not in macOS's own full screen.
 *
 * macOS's own full screen takes a Space and animates for 0.5–0.7 s, the picture lagging the frame (2026-10-05); its
 * simple full screen animates the frame for about 370 ms, blocking main, which a black curtain hid until 2026-12-08 at the
 * cost of about 0.65 s of black. Neither is used. A moved window keeps its rounded corners and edge, so once the page has
 * drawn a black backing window lies beneath it, above the menu bar; while another app is in front (⌘Tab) the window goes
 * back to the normal level and the backing hides, so that app is seen, and both return with the focus.
 *
 * While it is full screen on macOS the window takes no other full screen (View → Toggle Full Screen, ⌃⌘F), which would
 * stack a Space over it; the system taking it out of its own full screen (Windows, or macOS's native full screen it was
 * in already) ends this one too.
 */
import type { BrowserWindow, BrowserWindowConstructorOptions, Point, Rectangle } from "electron";

export const FULL_SCREEN_TIMING = {
  /** A page that does not say it has drawn is taken as drawn after this. */
  drawnTimeoutMs: 600,
} as const;

/** What the backing needs from Electron; a fake in the tests. */
export interface Backing {
  setBounds(bounds: Rectangle): void;
  showInactive(): void;
  hide(): void;
  isDestroyed(): boolean;
  destroy(): void;
}

export interface WindowFullScreenOptions {
  platform: NodeJS.Platform;
  /** The black window beneath the full-screen one on macOS; made when first needed, kept between entries, and destroyed whenever a full screen ends rather than being left (hide, minimise, close, quit, or the system leaving it). */
  makeBacking: () => Backing;
  /** The bounds of the display `window` is on. */
  display: (window: BrowserWindow) => Rectangle;
  log: (message: string) => void;
}

/** The backing's own window: black, frameless, square, taking no focus. */
export function backingWindowOptions(): BrowserWindowConstructorOptions {
  return {
    show: false,
    frame: false,
    // A frameless window on macOS has rounded corners of its own unless told otherwise; the backing is there to fill
    // the corners, so it must be square.
    roundedCorners: false,
    backgroundColor: "#000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    enableLargerThanScreen: true,
    title: "RecordStuff",
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  };
}

/**
 * The full-screen window's level on macOS while it is in front: one above the backing's, so above the menu bar and the
 * Dock too.
 */
export const FULL_SCREEN_LEVEL = "pop-up-menu";
export const FULL_SCREEN_RELATIVE_LEVEL = 1;
/**
 * The backing's level: above the menu bar, whose items sit at the `status` level and showed at the top corners when the
 * backing was there too (desktop round, 2026-12-08), and below the full-screen window.
 */
export const BACKING_LEVEL = "pop-up-menu";

type Phase = "windowed" | "entering" | "full" | "leaving";

export class WindowFullScreen {
  private phase: Phase = "windowed";
  private window: BrowserWindow | undefined;
  private backing: Backing | undefined;
  /** Set while main waits for the page's `drawn`: the only time one counts. */
  private drawnTimer: ReturnType<typeof setTimeout> | undefined;
  /** The window was in macOS's own full screen (the green button) already: only the page changes, the window stays. */
  private alreadyFull = false;
  /**
   * What the window allowed before (the system's own full screen, moving, resizing, zoom, minimising): all off while it
   * covers the display, as macOS's simple full screen did, and given back as it ends.
   */
  private allowed: { fullScreenable: boolean; movable: boolean; resizable: boolean; maximizable: boolean; minimizable: boolean } | undefined;
  /** Where the window's buttons sat (its own position, not AppKit's), put back as it leaves. */
  private buttonPosition: Point | null = null;
  /** Where the window was on macOS, put back as it leaves. */
  private bounds: Rectangle | undefined;
  /** When the step began, for the log. */
  private began = 0;

  constructor(private readonly options: WindowFullScreenOptions) {}

  private get mac(): boolean {
    return this.options.platform === "darwin";
  }

  /** Whether `window` is full screen, or on its way in or out: its size and place are not the ones to save. */
  isActive(window: BrowserWindow): boolean {
    return this.window === window && this.phase !== "windowed";
  }

  /**
   * Makes `window` full screen at once. True once the page may lay out as the picture alone; it then says `drawn`. False
   * when it is not windowed (a second press while one runs).
   */
  enter(window: BrowserWindow): boolean {
    if (this.phase !== "windowed" || window.isDestroyed()) return false;
    this.window = window;
    this.phase = "entering";
    this.began = performance.now();
    this.alreadyFull = window.isFullScreen();
    if (!this.alreadyFull) {
      if (this.mac) {
        this.bounds = window.getBounds();
        this.allowed = {
          fullScreenable: window.isFullScreenable(),
          movable: window.isMovable(),
          resizable: window.isResizable(),
          maximizable: window.isMaximizable(),
          minimizable: window.isMinimizable(),
        };
        this.buttonPosition = window.getWindowButtonPosition();
        window.setFullScreenable(false);
        window.setMovable(false);
        window.setResizable(false);
        window.setMaximizable(false);
        window.setMinimizable(false);
        window.setWindowButtonVisibility(false);
        // Above the menu bar only while it is the window in front: another app may have come forward before this
        // request arrived, and its blur came while there was nothing to lower. Focus raises it later.
        if (window.isFocused()) window.setAlwaysOnTop(true, FULL_SCREEN_LEVEL, FULL_SCREEN_RELATIVE_LEVEL);
        window.setBounds(this.options.display(window), false);
      } else window.setFullScreen(true);
    }
    this.awaitDrawn(window);
    return true;
  }

  /** Makes `window` windowed again at once; the page then says `drawn`. True when it was full screen, or entering it. */
  leave(window: BrowserWindow): boolean {
    if (this.window !== window || (this.phase !== "full" && this.phase !== "entering") || window.isDestroyed()) return false;
    this.phase = "leaving";
    this.began = performance.now();
    this.hideBacking();
    this.restore(window);
    this.awaitDrawn(window);
    return true;
  }

  /** The page has laid out and drawn at the window's new size. Only while main waits for it. */
  drawn(window: BrowserWindow): void {
    if (this.window !== window || this.drawnTimer === undefined || (this.phase !== "entering" && this.phase !== "leaving")) return;
    this.stopWaiting();
    const entering = this.phase === "entering";
    this.phase = entering ? "full" : "windowed";
    if (!entering) this.window = undefined;
    else if (window.isFocused()) this.showBacking(window);
    this.options.log(`video fullscreen: ${entering ? "entered" : "left"}: drawn ${Math.round(performance.now() - this.began)} ms${this.alreadyFull ? " (the window was full screen already)" : ""}`);
    // The page takes the keys while the window is the focused one (a change of the window's style may take them away,
    // desktop round, 2026-12-08); a window another app has come in front of keeps its place behind it.
    if (window.isFocused()) window.webContents.focus();
  }

  /** Another app came to the front: the window goes back to the normal level and the backing hides (macOS). */
  blurred(window: BrowserWindow): void {
    if (!this.lifted(window)) return;
    window.setAlwaysOnTop(false);
    this.hideBacking();
  }

  /** The window is in front again: above the menu bar, with the backing beneath it once the page has drawn (macOS). */
  focused(window: BrowserWindow): void {
    if (!this.lifted(window)) return;
    window.setAlwaysOnTop(true, FULL_SCREEN_LEVEL, FULL_SCREEN_RELATIVE_LEVEL);
    if (this.phase === "full") this.showBacking(window);
  }

  /** Ends it at once: the window is hidden, minimised (macOS), closes or a quit begins. Its page is told by the caller. True when there was one. */
  end(window?: BrowserWindow): boolean {
    const target = this.window;
    if (window && target && window !== target) return false;
    const active = target !== undefined && this.phase !== "windowed";
    this.stopWaiting();
    this.phase = "windowed";
    this.window = undefined;
    // Hidden, closed or quitting: nothing is left for the backing to lie under, so it goes; the next entry makes another.
    this.dropBacking();
    if (!active) return false;
    if (!target.isDestroyed()) this.restore(target);
    this.options.log("video fullscreen: ended by main");
    return true;
  }

  /**
   * The window left the system's full screen without being asked here: on Windows the system's own way out, on macOS the
   * native full screen it was in already. It ends, and the page is told by the caller. True when there was one.
   */
  left(window: BrowserWindow): boolean {
    if (this.window !== window || (this.phase !== "full" && this.phase !== "entering")) return false;
    return this.end(window);
  }

  /** The backing goes with the Settings window. */
  dispose(): void {
    this.end();
  }

  /** `window` is the one moved over the display on macOS, in or on its way in. */
  private lifted(window: BrowserWindow): boolean {
    return this.mac && this.window === window && !this.alreadyFull && (this.phase === "entering" || this.phase === "full") && !window.isDestroyed();
  }

  /** The window as it was: its size, place, level and controls, and the system's full screen back. */
  private restore(window: BrowserWindow): void {
    if (this.alreadyFull) return;
    if (this.mac) {
      window.setAlwaysOnTop(false);
      if (this.bounds) window.setBounds(this.bounds, false);
      this.bounds = undefined;
      const allowed = this.allowed;
      this.allowed = undefined;
      if (allowed) {
        window.setFullScreenable(allowed.fullScreenable);
        window.setMovable(allowed.movable);
        window.setResizable(allowed.resizable);
        window.setMaximizable(allowed.maximizable);
        window.setMinimizable(allowed.minimizable);
      }
      // Last: the style changes above lay the buttons out again at AppKit's place; showing them does not move them back,
      // so their own position is set again (review and desktop round, 2026-12-08: after Escape they sat at the corner).
      window.setWindowButtonVisibility(true);
      if (this.buttonPosition) window.setWindowButtonPosition(this.buttonPosition);
      this.buttonPosition = null;
    } else if (window.isFullScreen()) window.setFullScreen(false);
  }

  private showBacking(window: BrowserWindow): void {
    if (!this.mac || this.alreadyFull) return;
    let backing = this.backing;
    if (!backing || backing.isDestroyed()) backing = this.backing = this.options.makeBacking();
    backing.setBounds(this.options.display(window));
    backing.showInactive();
  }

  private hideBacking(): void {
    const backing = this.backing;
    if (backing && !backing.isDestroyed()) backing.hide();
  }

  private dropBacking(): void {
    const backing = this.backing;
    this.backing = undefined;
    if (backing && !backing.isDestroyed()) backing.destroy();
  }

  private awaitDrawn(window: BrowserWindow): void {
    this.stopWaiting();
    this.drawnTimer = setTimeout(() => {
      this.options.log(`video fullscreen: the page did not say it had drawn in ${FULL_SCREEN_TIMING.drawnTimeoutMs} ms`);
      this.drawn(window);
    }, FULL_SCREEN_TIMING.drawnTimeoutMs);
  }

  private stopWaiting(): void {
    clearTimeout(this.drawnTimer);
    this.drawnTimer = undefined;
  }
}
