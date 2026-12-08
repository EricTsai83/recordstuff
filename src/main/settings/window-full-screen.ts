/**
 * A recording played full screen in RecordStuff's own window, the same video element going on (issue #88, the
 * maintainer's choice of 2026-12-08). Until then a separate window loaded the recording again and faded in at its first
 * frame, so every entry waited for a page and a file to load: about 200 ms on macOS with a page kept ready, and the
 * 2 s timeout on Windows (3.4.0's log, 2026-12-07).
 *
 * Growing a window in sight shows its picture stretched or white until the page lays out again, and macOS's own full
 * screen adds its Space animation (2026-10-05). So a black curtain covers the display first (`COVER_MS`); the window
 * becomes full screen beneath it (macOS's simple kind: no Space, no animation, the menu bar and the Dock step aside;
 * Windows' own), the page lays out as the picture alone and says it has drawn (`drawn`), and the curtain fades away over
 * the playing video (`UNCOVER_MS`). Leaving runs the same way back. The prototype round of 2026-12-08 measured the cover
 * at about 110 ms and the whole entry at about 650 ms, with the picture's timecode never jumping.
 *
 * Under the curtain the window is covered, and macOS stops drawing a covered window (the prototype's leave waited for
 * a frame that never came), so its page is kept drawing while the curtain is up, and a page that does not say it has
 * drawn within `DRAWN_TIMEOUT_MS` is uncovered anyway. Only the `drawn` main waits for counts: one the page sends late,
 * for a step since overtaken, changes nothing (review, 2026-12-08).
 *
 * While it is full screen on macOS the window takes no other full screen (View → Toggle Full Screen, ⌃⌘F), which would
 * stack a Space over the simple kind; the system taking it out of its own full screen ends this one too.
 */
import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from "electron";

export const FULL_SCREEN_TIMING = {
  /** The curtain's fade in: quick, so the press is answered at once. */
  coverMs: 100,
  /** The curtain's fade away over the picture. */
  uncoverMs: 150,
  /** A page that does not say it has drawn is uncovered after this. */
  drawnTimeoutMs: 600,
} as const;

/** What the curtain needs from Electron; a fake in the tests. */
export interface Curtain {
  setBounds(bounds: Rectangle): void;
  setOpacity(opacity: number): void;
  getOpacity(): number;
  showInactive(): void;
  hide(): void;
  isDestroyed(): boolean;
  destroy(): void;
}

export interface WindowFullScreenOptions {
  platform: NodeJS.Platform;
  /** The black window that covers the display; made when first needed and kept while the Settings window lives. */
  makeCurtain: () => Curtain;
  /** The bounds of the display `window` is on. */
  display: (window: BrowserWindow) => Rectangle;
  log: (message: string) => void;
}

/** The curtain's own window: black, frameless, above everything (the menu bar and the taskbar too), taking no focus. */
export function curtainWindowOptions(platform: NodeJS.Platform): BrowserWindowConstructorOptions {
  return {
    show: false,
    frame: false,
    backgroundColor: "#000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    title: "RecordStuff",
    ...(platform === "darwin" ? { enableLargerThanScreen: true } : {}),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  };
}

type Phase = "windowed" | "entering" | "full" | "leaving";

export class WindowFullScreen {
  private phase: Phase = "windowed";
  private window: BrowserWindow | undefined;
  private curtain: Curtain | undefined;
  private fading: ReturnType<typeof setInterval> | undefined;
  /** A cover still fading in answers when it is cut short, so an entry or a leave never waits forever. */
  private covering: (() => void) | undefined;
  /** Set while main waits for the page's `drawn`: the only time one counts. */
  private drawnTimer: ReturnType<typeof setTimeout> | undefined;
  /** The window was in macOS's own full screen (the green button) already: only the page changes, the window stays. */
  private alreadyFull = false;
  /** Whether the window took the system's own full screen before this one: given back as it ends. */
  private fullScreenable = true;
  /**
   * Where the window was, put back as it leaves: macOS's simple full screen can restore an older frame (Electron 44 sets
   * its flag before deciding whether to save the current one) or a zoomed window's unzoomed one (review, 2026-12-08).
   */
  private bounds: Rectangle | undefined;
  /** When the step began, for the log. */
  private began = 0;

  constructor(private readonly options: WindowFullScreenOptions) {}

  /** Whether `window` is full screen, or on its way in or out: its size and place are not the ones to save. */
  isActive(window: BrowserWindow): boolean {
    return this.window === window && this.phase !== "windowed";
  }

  /**
   * Covers the display and makes `window` full screen beneath the curtain. Resolves true once the page may lay out as
   * the picture alone; it then says `drawn`. False when it is not windowed (a second press while one runs) or was ended
   * meanwhile.
   */
  async enter(window: BrowserWindow): Promise<boolean> {
    if (this.phase !== "windowed" || window.isDestroyed()) return false;
    this.window = window;
    this.phase = "entering";
    this.began = performance.now();
    this.alreadyFull = window.isFullScreen();
    window.webContents.setBackgroundThrottling(false);
    await this.cover(window);
    if (this.window !== window || this.phase !== "entering" || window.isDestroyed()) return false;
    if (!this.alreadyFull) {
      if (this.options.platform === "darwin") {
        this.bounds = window.getBounds();
        this.fullScreenable = window.isFullScreenable();
        window.setFullScreenable(false);
        window.setWindowButtonVisibility(false);
        window.setSimpleFullScreen(true);
      } else window.setFullScreen(true);
    }
    this.awaitDrawn(window);
    return true;
  }

  /**
   * Covers the display and makes `window` windowed again beneath the curtain; it then says `drawn`. True when it was full
   * screen, or entering it (its player closed meanwhile).
   */
  async leave(window: BrowserWindow): Promise<boolean> {
    if (this.window !== window || (this.phase !== "full" && this.phase !== "entering") || window.isDestroyed()) return false;
    this.stopWaiting();
    this.phase = "leaving";
    this.began = performance.now();
    window.webContents.setBackgroundThrottling(false);
    await this.cover(window);
    if (this.window !== window || this.phase !== "leaving" || window.isDestroyed()) return false;
    this.restore(window);
    this.awaitDrawn(window);
    return true;
  }

  /** The page has laid out and drawn at the window's new size: the curtain fades away. Only while main waits for it. */
  drawn(window: BrowserWindow): void {
    if (this.window !== window || this.drawnTimer === undefined || (this.phase !== "entering" && this.phase !== "leaving")) return;
    this.stopWaiting();
    const entering = this.phase === "entering";
    this.phase = entering ? "full" : "windowed";
    const covered = Math.round(performance.now() - this.began);
    // The window stays this one's until the curtain has gone: an end meanwhile still has it to throttle again.
    this.uncover(() => {
      if (!window.isDestroyed() && this.phase !== "entering" && this.phase !== "leaving") window.webContents.setBackgroundThrottling(true);
      if (this.phase === "windowed" && this.window === window) this.window = undefined;
      this.options.log(`video fullscreen: ${entering ? "entered" : "left"}: drawn ${covered} ms, uncovered ${Math.round(performance.now() - this.began)} ms${this.alreadyFull ? " (the window was full screen already)" : ""}`);
    });
    // macOS's simple full screen changes the window's style both ways, and its page stops being the first responder: the
    // window stays key, the menu's shortcuts work, but no key reaches the page (Escape, F, Space) until a click. The page
    // takes the keys again here, on the way in only when the window is still the focused one (desktop round, 2026-12-08).
    if (!entering) window.focus();
    if (!entering || window.isFocused()) window.webContents.focus();
  }

  /**
   * Ends it at once, with no fade: the window is hidden, closes or a quit begins. Its page is told by the caller. True
   * when there was one to end; a curtain still fading away after one goes too.
   */
  end(window?: BrowserWindow): boolean {
    const target = this.window;
    if (window && target && window !== target) return false;
    const active = target !== undefined && this.phase !== "windowed";
    this.stopWaiting();
    this.phase = "windowed";
    this.window = undefined;
    this.stopFade();
    this.hideCurtain();
    if (target && !target.isDestroyed()) target.webContents.setBackgroundThrottling(true);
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

  /** The curtain goes with the Settings window. */
  dispose(): void {
    this.end();
    if (this.curtain && !this.curtain.isDestroyed()) this.curtain.destroy();
    this.curtain = undefined;
  }

  /** The window as it was: out of the full screen it was put in, its controls and the system's full screen back. */
  private restore(window: BrowserWindow): void {
    if (this.alreadyFull) return;
    if (this.options.platform === "darwin") {
      if (window.isSimpleFullScreen()) window.setSimpleFullScreen(false);
      if (this.bounds) window.setBounds(this.bounds);
      this.bounds = undefined;
      window.setWindowButtonVisibility(true);
      window.setFullScreenable(this.fullScreenable);
    } else if (window.isFullScreen()) window.setFullScreen(false);
  }

  private awaitDrawn(window: BrowserWindow): void {
    this.stopWaiting();
    this.drawnTimer = setTimeout(() => {
      this.options.log(`video fullscreen: the page did not say it had drawn in ${FULL_SCREEN_TIMING.drawnTimeoutMs} ms; uncovering`);
      this.drawn(window);
    }, FULL_SCREEN_TIMING.drawnTimeoutMs);
  }

  private stopWaiting(): void {
    clearTimeout(this.drawnTimer);
    this.drawnTimer = undefined;
  }

  private cover(window: BrowserWindow): Promise<void> {
    // A fade away still running (a quick reversal) stops here, before it could uncover the change about to happen.
    this.stopFade();
    let curtain = this.curtain;
    if (!curtain || curtain.isDestroyed()) curtain = this.curtain = this.options.makeCurtain();
    curtain.setBounds(this.options.display(window));
    curtain.showInactive();
    if (curtain.getOpacity() >= 1) return Promise.resolve();
    return new Promise((resolve) => {
      this.fade(1, FULL_SCREEN_TIMING.coverMs, () => { this.covering = undefined; resolve(); });
      if (this.fading) this.covering = resolve;
    });
  }

  private uncover(done: () => void): void {
    this.fade(0, FULL_SCREEN_TIMING.uncoverMs, () => {
      this.hideCurtain();
      done();
    });
  }

  private hideCurtain(): void {
    const curtain = this.curtain;
    if (!curtain || curtain.isDestroyed()) return;
    curtain.hide();
    curtain.setOpacity(0);
  }

  private stopFade(): void {
    clearInterval(this.fading);
    this.fading = undefined;
    const covering = this.covering;
    this.covering = undefined;
    covering?.();
  }

  private fade(to: 0 | 1, ms: number, done: () => void): void {
    this.stopFade();
    const curtain = this.curtain;
    if (!curtain || curtain.isDestroyed()) { done(); return; }
    const from = curtain.getOpacity(), startedAt = Date.now();
    const step = (): boolean => {
      if (curtain.isDestroyed()) return true;
      const progress = Math.min(1, (Date.now() - startedAt) / ms);
      curtain.setOpacity(from + (to - from) * progress);
      return progress >= 1;
    };
    if (step()) { done(); return; }
    this.fading = setInterval(() => {
      if (!step()) return;
      clearInterval(this.fading);
      this.fading = undefined;
      done();
    }, 16);
  }
}
