import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import {
  backingWindowOptions,
  FULL_SCREEN_LEVEL,
  FULL_SCREEN_RELATIVE_LEVEL,
  FULL_SCREEN_TIMING,
  WindowFullScreen,
  type Backing,
} from "./window-full-screen";

/** The window above the backing, which is above the menu bar's items (desktop round, 2026-12-08). */
const LIFTED = `${FULL_SCREEN_LEVEL}+${FULL_SCREEN_RELATIVE_LEVEL}`;

class FakeBacking implements Backing {
  shown = false;
  destroyed = false;
  bounds: unknown;
  setBounds(bounds: unknown): void { this.bounds = bounds; }
  showInactive(): void { this.shown = true; }
  hide(): void { this.shown = false; }
  isDestroyed(): boolean { return this.destroyed; }
  destroy(): void { this.destroyed = true; }
}

const DISPLAY = { x: 0, y: 0, width: 1920, height: 1080 };
const ALL_ALLOWED = { fullScreenable: true, movable: true, resizable: true, maximizable: true, minimizable: true };
const NOTHING_ALLOWED = { fullScreenable: false, movable: false, resizable: false, maximizable: false, minimizable: false };

function fakeWindow(full = false) {
  const state = { simple: false, full, buttons: true, focused: 0, pageFocused: 0, isFocused: true, destroyed: false, fullScreenable: true,
    movable: true, resizable: true, maximizable: true, minimizable: true, buttonAt: { x: 16, y: 16 } as { x: number; y: number } | null,
    level: undefined as string | undefined, bounds: { x: 100, y: 80, width: 900, height: 600 } };
  const window = {
    state,
    isDestroyed: () => state.destroyed,
    isFullScreen: () => state.full,
    setFullScreen: (value: boolean) => { state.full = value; },
    isSimpleFullScreen: () => state.simple,
    setSimpleFullScreen: (value: boolean) => { state.simple = value; },
    isFullScreenable: () => state.fullScreenable,
    setFullScreenable: (value: boolean) => { state.fullScreenable = value; },
    getWindowButtonPosition: () => state.buttonAt,
    // AppKit lays the buttons out again when the style changes; only the window's own position puts them back.
    setWindowButtonVisibility: (value: boolean) => { state.buttons = value; if (value) state.buttonAt = { x: 7, y: 6 }; },
    setWindowButtonPosition: (at: { x: number; y: number } | null) => { state.buttonAt = at; },
    isMovable: () => state.movable,
    setMovable: (value: boolean) => { state.movable = value; },
    isResizable: () => state.resizable,
    setResizable: (value: boolean) => { state.resizable = value; },
    isMaximizable: () => state.maximizable,
    setMaximizable: (value: boolean) => { state.maximizable = value; },
    isMinimizable: () => state.minimizable,
    setMinimizable: (value: boolean) => { state.minimizable = value; },
    setAlwaysOnTop: (value: boolean, level?: string, relative?: number) => { state.level = value ? `${level}+${relative ?? 0}` : undefined; },
    focus: () => { state.focused++; },
    isFocused: () => state.isFocused,
    getBounds: () => state.bounds,
    setBounds: (bounds: typeof state.bounds) => { state.bounds = bounds; },
    webContents: { focus: () => { state.pageFocused++; } },
  };
  return window as typeof window & BrowserWindow;
}

let backing: FakeBacking | undefined;
let log: ReturnType<typeof vi.fn<(message: string) => void>>;
const make = (platform: NodeJS.Platform) => new WindowFullScreen({
  platform, makeBacking: () => (backing = new FakeBacking()), display: () => DISPLAY, log,
});

beforeEach(() => { vi.useFakeTimers(); backing = undefined; log = vi.fn<(message: string) => void>(); });
afterEach(() => { vi.useRealTimers(); });

it("moves the window over the whole display at once on macOS, with no simple full screen, and back where it was (issue #88)", () => {
  const full = make("darwin"), window = fakeWindow();
  expect(full.enter(window)).toBe(true);
  // At once: no curtain, no animation; above the menu bar and the Dock. Meanwhile it cannot be moved, resized, zoomed,
  // minimised or put in the system's own full screen (⌃⌘F), as in macOS's simple full screen (review, 2026-12-08).
  expect(window.state).toMatchObject({ simple: false, full: false, bounds: DISPLAY, level: LIFTED, buttons: false, ...NOTHING_ALLOWED });
  expect(full.isActive(window)).toBe(true);
  // The backing lies beneath only once the page has drawn full screen.
  expect(backing).toBeUndefined();
  full.drawn(window);
  expect(backing).toMatchObject({ shown: true, bounds: DISPLAY });
  expect(window.state.pageFocused).toBe(1);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("video fullscreen: entered: drawn"));

  expect(full.leave(window)).toBe(true);
  expect(window.state).toMatchObject({ bounds: { x: 100, y: 80, width: 900, height: 600 }, level: undefined, buttons: true, ...ALL_ALLOWED,
    buttonAt: { x: 16, y: 16 } });
  expect(backing?.shown).toBe(false);
  expect(full.isActive(window)).toBe(true);
  full.drawn(window);
  expect(full.isActive(window)).toBe(false);
  // The page takes the keys; the window is not brought forward, it is in front already.
  expect(window.state).toMatchObject({ focused: 0, pageFocused: 2 });
});

it("gives back only what the window allowed before: one that could not be resized stays so (review, 2026-12-08)", () => {
  const full = make("darwin"), window = fakeWindow();
  window.state.resizable = false;
  window.state.minimizable = false;
  full.enter(window);
  expect(window.state).toMatchObject(NOTHING_ALLOWED);
  full.leave(window);
  expect(window.state).toMatchObject({ ...ALL_ALLOWED, resizable: false, minimizable: false, buttons: true });
});

it("gives the page the keys on the way in, and lays the backing, only while its window is the focused one", () => {
  const full = make("darwin"), window = fakeWindow();
  full.enter(window);
  window.state.isFocused = false;
  full.drawn(window);
  expect(window.state).toMatchObject({ pageFocused: 0, focused: 0 });
  expect(backing).toBeUndefined();
});

it("stays at the normal level when another app came in front before the entry arrived, and rises with the focus (review, 2026-12-08)", () => {
  const full = make("darwin"), window = fakeWindow();
  window.state.isFocused = false;
  full.enter(window);
  expect(window.state).toMatchObject({ bounds: DISPLAY, level: undefined });
  full.drawn(window);
  expect(backing).toBeUndefined();
  window.state.isFocused = true;
  full.focused(window);
  expect([window.state.level, backing?.shown]).toEqual([LIFTED, true]);
});

it("leaves the app in front where it is when another one came forward on the way out (review, 2026-12-08)", () => {
  const full = make("darwin"), window = fakeWindow();
  full.enter(window);
  full.drawn(window);
  full.leave(window);
  window.state.isFocused = false;
  full.drawn(window);
  expect(window.state).toMatchObject({ focused: 0, pageFocused: 1 });
});

it("steps down for another app in front (⌘Tab) and back up with the focus, the backing with it", () => {
  const full = make("darwin"), window = fakeWindow();
  full.enter(window);
  // On the way in, before the page has drawn: only the level follows the focus.
  full.blurred(window);
  expect(window.state.level).toBeUndefined();
  full.focused(window);
  expect(window.state.level).toBe(LIFTED);
  expect(backing).toBeUndefined();
  full.drawn(window);
  full.blurred(window);
  expect([window.state.level, backing?.shown]).toEqual([undefined, false]);
  full.focused(window);
  expect([window.state.level, backing?.shown]).toEqual([LIFTED, true]);
  // Windowed again, the focus changes nothing.
  full.leave(window);
  full.drawn(window);
  full.focused(window);
  expect([window.state.level, backing?.shown]).toEqual([undefined, false]);
});

it("uses the window's own full screen elsewhere, the same way and with no backing", () => {
  const full = make("win32"), window = fakeWindow();
  expect(full.enter(window)).toBe(true);
  expect(window.state).toMatchObject({ full: true, level: undefined, bounds: { x: 100, y: 80, width: 900, height: 600 } });
  full.drawn(window);
  full.blurred(window);
  full.focused(window);
  expect(backing).toBeUndefined();
  expect(window.state.level).toBeUndefined();
  full.leave(window);
  expect(window.state.full).toBe(false);
});

it("leaves a window already in macOS's own full screen as it was: only its page changes", () => {
  const full = make("darwin"), window = fakeWindow(true);
  full.enter(window);
  full.drawn(window);
  full.blurred(window);
  full.focused(window);
  expect(window.state).toMatchObject({ full: true, bounds: { x: 100, y: 80, width: 900, height: 600 }, level: undefined, buttons: true });
  expect(backing).toBeUndefined();
  expect(log).toHaveBeenCalledWith(expect.stringContaining("(the window was full screen already)"));
  full.leave(window);
  expect(window.state.full).toBe(true);
});

it("takes the page as drawn when it never says so", () => {
  const full = make("darwin"), window = fakeWindow();
  full.enter(window);
  vi.advanceTimersByTime(FULL_SCREEN_TIMING.drawnTimeoutMs);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("did not say it had drawn"));
  expect(backing?.shown).toBe(true);
  // Full screen now, so it can be left.
  expect(full.leave(window)).toBe(true);
});

it("refuses a second entry and a leave that was never entered", () => {
  const full = make("darwin"), window = fakeWindow();
  expect(full.leave(window)).toBe(false);
  expect(full.enter(window)).toBe(true);
  expect(full.enter(window)).toBe(false);
});

it("leaves while still entering, when the player closed meanwhile", () => {
  const full = make("darwin"), window = fakeWindow();
  full.enter(window);
  expect(full.leave(window)).toBe(true);
  expect(window.state.bounds).toEqual({ x: 100, y: 80, width: 900, height: 600 });
  full.drawn(window);
  expect(full.isActive(window)).toBe(false);
  expect(backing).toBeUndefined();
});

it("ends at once when the window is hidden or closes, and a late drawn changes nothing", () => {
  const full = make("darwin"), window = fakeWindow();
  full.enter(window);
  full.drawn(window);
  const first = backing;
  expect(full.end(window)).toBe(true);
  expect(window.state).toMatchObject({ level: undefined, buttons: true, bounds: { x: 100, y: 80, width: 900, height: 600 }, ...ALL_ALLOWED });
  // Nothing is left for the backing to lie under: it goes, not just hides (review, 2026-12-08).
  expect(first?.destroyed).toBe(true);
  expect(full.isActive(window)).toBe(false);
  expect(full.end(window)).toBe(false);
  full.drawn(window);
  full.focused(window);
  expect([window.state.level, backing]).toEqual([undefined, first]);
  // The next entry makes a new one.
  full.enter(window);
  full.drawn(window);
  expect(backing).not.toBe(first);
  expect(backing?.shown).toBe(true);
});

it("ends when the system takes the window out of full screen, but not on its own way out", () => {
  const full = make("win32"), window = fakeWindow();
  full.enter(window);
  // Before the page has drawn, too (review, 2026-12-08).
  window.state.full = false;
  expect(full.left(window)).toBe(true);
  expect(full.isActive(window)).toBe(false);
  full.enter(window);
  full.drawn(window);
  full.leave(window);
  expect(full.left(window)).toBe(false);
  expect(full.isActive(window)).toBe(true);
});

it("ends when macOS's own full screen, which the window was in already, is left (review, 2026-12-08)", () => {
  const full = make("darwin"), window = fakeWindow(true);
  full.enter(window);
  full.drawn(window);
  window.state.full = false;
  expect(full.left(window)).toBe(true);
  expect(window.state).toMatchObject({ simple: false, full: false });
});

it("counts only the drawn it waits for: a late one, for a step since overtaken, changes nothing (review, 2026-12-08)", () => {
  const full = make("darwin"), window = fakeWindow();
  full.enter(window);
  // Left before the entry's drawn came: the entry's drawn, arriving now, is taken as the leave's.
  full.leave(window);
  full.drawn(window);
  expect(full.isActive(window)).toBe(false);
  // A second one, late, changes nothing; a new entry waits for its own.
  full.drawn(window);
  full.enter(window);
  expect(backing).toBeUndefined();
  full.drawn(window);
  expect(backing?.shown).toBe(true);
});

it("the backing goes with the Settings window", () => {
  const full = make("darwin"), window = fakeWindow();
  full.enter(window);
  full.drawn(window);
  full.dispose();
  expect(backing?.destroyed).toBe(true);
  expect(window.state.level).toBeUndefined();
});

it("makes the backing a square, unfocusable black window, so it fills the corners the full-screen window rounds off", () => {
  expect(backingWindowOptions()).toMatchObject({
    frame: false,
    roundedCorners: false,
    backgroundColor: "#000000",
    focusable: false,
    enableLargerThanScreen: true,
  });
});
