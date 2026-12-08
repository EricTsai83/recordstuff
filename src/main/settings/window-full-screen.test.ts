import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import { FULL_SCREEN_TIMING, WindowFullScreen, type Curtain } from "./window-full-screen";

class FakeCurtain implements Curtain {
  opacity = 0;
  shown = false;
  destroyed = false;
  bounds: unknown;
  setBounds(bounds: unknown): void { this.bounds = bounds; }
  setOpacity(opacity: number): void { this.opacity = opacity; }
  getOpacity(): number { return this.opacity; }
  showInactive(): void { this.shown = true; }
  hide(): void { this.shown = false; }
  isDestroyed(): boolean { return this.destroyed; }
  destroy(): void { this.destroyed = true; }
}

function fakeWindow(full = false) {
  const state = { simple: false, full, buttons: true, throttled: true, focused: 0, pageFocused: 0, isFocused: true, destroyed: false, fullScreenable: true,
    bounds: { x: 100, y: 80, width: 900, height: 600 } };
  const window = {
    state,
    isDestroyed: () => state.destroyed,
    isFullScreen: () => state.full,
    setFullScreen: (value: boolean) => { state.full = value; },
    isSimpleFullScreen: () => state.simple,
    setSimpleFullScreen: (value: boolean) => { state.simple = value; },
    setWindowButtonVisibility: (value: boolean) => { state.buttons = value; },
    isFullScreenable: () => state.fullScreenable,
    setFullScreenable: (value: boolean) => { state.fullScreenable = value; },
    focus: () => { state.focused++; },
    isFocused: () => state.isFocused,
    getBounds: () => state.bounds,
    setBounds: (bounds: typeof state.bounds) => { state.bounds = bounds; },
    webContents: {
      setBackgroundThrottling: (value: boolean) => { state.throttled = value; },
      focus: () => { state.pageFocused++; },
    },
  };
  return window as typeof window & BrowserWindow;
}

let curtain: FakeCurtain;
let log: ReturnType<typeof vi.fn<(message: string) => void>>;
const make = (platform: NodeJS.Platform) => new WindowFullScreen({
  platform, makeCurtain: () => (curtain = new FakeCurtain()), display: () => ({ x: 0, y: 0, width: 1920, height: 1080 }), log,
});

beforeEach(() => { vi.useFakeTimers(); log = vi.fn<(message: string) => void>(); });
afterEach(() => { vi.useRealTimers(); });

/** Runs `promise` while the curtain's fade advances. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(FULL_SCREEN_TIMING.coverMs + 50);
  return promise;
}

it("covers the display before macOS's simple full screen, and uncovers once the page has drawn (issue #88)", async () => {
  const full = make("darwin"), window = fakeWindow();
  const entering = full.enter(window);
  // The window changes only once the curtain is up.
  expect(window.state.simple).toBe(false);
  expect(await settle(entering)).toBe(true);
  expect(curtain.opacity).toBe(1);
  expect(curtain.bounds).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  // The system's own full screen (⌃⌘F) is off meanwhile, so it cannot stack a Space over this one.
  expect(window.state).toMatchObject({ simple: true, buttons: false, throttled: false, fullScreenable: false });
  expect(full.isActive(window)).toBe(true);

  full.drawn(window);
  await vi.advanceTimersByTimeAsync(FULL_SCREEN_TIMING.uncoverMs + 50);
  expect(curtain).toMatchObject({ opacity: 0, shown: false });
  expect(window.state.throttled).toBe(true);
  expect(full.isActive(window)).toBe(true);
  // The simple full screen takes the page's first responder away; the page gets the keys back (desktop round, 2026-12-08).
  expect(window.state.pageFocused).toBe(1);

  expect(await settle(full.leave(window))).toBe(true);
  expect(window.state).toMatchObject({ simple: false, buttons: true, fullScreenable: true });
  // Still covered until the page has drawn windowed.
  expect(curtain.opacity).toBe(1);
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(FULL_SCREEN_TIMING.uncoverMs + 50);
  expect(curtain.shown).toBe(false);
  expect(full.isActive(window)).toBe(false);
  expect(window.state.focused).toBe(1);
  expect(window.state.pageFocused).toBe(2);
});

it("gives the page the keys on the way in only while its window is the focused one", async () => {
  const full = make("darwin"), window = fakeWindow();
  await settle(full.enter(window));
  window.state.isFocused = false;
  full.drawn(window);
  expect(window.state).toMatchObject({ pageFocused: 0, focused: 0 });
});

it("uses the window's own full screen elsewhere, and leaves a window already full screen as it was", async () => {
  const full = make("win32"), window = fakeWindow();
  await settle(full.enter(window));
  expect(window.state.full).toBe(true);
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(200);
  await settle(full.leave(window));
  expect(window.state.full).toBe(false);

  const already = fakeWindow(true), mac = make("darwin");
  await settle(mac.enter(already));
  expect(already.state).toMatchObject({ simple: false, full: true, buttons: true });
  mac.drawn(already);
  await vi.advanceTimersByTimeAsync(200);
  await settle(mac.leave(already));
  expect(already.state.full).toBe(true);
});

it("uncovers anyway when the page never says it has drawn", async () => {
  const full = make("darwin"), window = fakeWindow();
  await settle(full.enter(window));
  await vi.advanceTimersByTimeAsync(FULL_SCREEN_TIMING.drawnTimeoutMs + FULL_SCREEN_TIMING.uncoverMs + 50);
  expect(curtain.shown).toBe(false);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("did not say it had drawn"));
});

it("refuses a second entry and a leave that was never entered", async () => {
  const full = make("darwin"), window = fakeWindow();
  expect(await full.leave(window)).toBe(false);
  const first = full.enter(window);
  expect(await full.enter(window)).toBe(false);
  expect(await settle(first)).toBe(true);
});

it("leaves while still entering, when the player closed meanwhile", async () => {
  const full = make("darwin"), window = fakeWindow();
  await settle(full.enter(window));
  expect(await settle(full.leave(window))).toBe(true);
  expect(window.state.simple).toBe(false);
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(200);
  expect(full.isActive(window)).toBe(false);
});

it("ends at once, with no fade, when the window is hidden or closes", async () => {
  const full = make("darwin"), window = fakeWindow();
  await settle(full.enter(window));
  expect(full.end(window)).toBe(true);
  expect(window.state).toMatchObject({ simple: false, buttons: true, throttled: true });
  expect(curtain).toMatchObject({ shown: false, opacity: 0 });
  expect(full.isActive(window)).toBe(false);
  expect(full.end(window)).toBe(false);
  // A late `drawn` from the page changes nothing.
  full.drawn(window);
  expect(curtain.shown).toBe(false);
});

it("ends when the system takes the window out of full screen, but not on its own way out", async () => {
  const full = make("win32"), window = fakeWindow();
  await settle(full.enter(window));
  // Before the page has drawn, too (review, 2026-12-08).
  window.state.full = false;
  expect(full.left(window)).toBe(true);
  expect(full.isActive(window)).toBe(false);
  await settle(full.enter(window));
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(200);
  const leaving = full.leave(window);
  expect(full.left(window)).toBe(false);
  await settle(leaving);
  expect(full.isActive(window)).toBe(true);
});

it("ends when macOS's own full screen, which the window was in already, is left (review, 2026-12-08)", async () => {
  const full = make("darwin"), window = fakeWindow(true);
  await settle(full.enter(window));
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(200);
  window.state.full = false;
  expect(full.left(window)).toBe(true);
  expect(window.state).toMatchObject({ simple: false, full: false });
});

it("counts only the drawn it waits for: a late one, for a step since overtaken, never uncovers (review, 2026-12-08)", async () => {
  const full = make("darwin"), window = fakeWindow();
  await settle(full.enter(window));
  // Left before the entry's drawn came: the entry's drawn, arriving now, is the leave's to wait out.
  const leaving = full.leave(window);
  full.drawn(window);
  expect(curtain.opacity).toBe(1);
  await settle(leaving);
  // A drawn while the next entry still covers is not one main waits for either.
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(FULL_SCREEN_TIMING.uncoverMs + 50);
  expect(full.isActive(window)).toBe(false);
  const entering = full.enter(window);
  full.drawn(window);
  expect(await settle(entering)).toBe(true);
  expect([window.state.simple, curtain.opacity]).toEqual([true, 1]);
});

it("a quick reversal stops the fade away before the window changes, and an end during a fade away hides the curtain", async () => {
  const full = make("darwin"), window = fakeWindow();
  await settle(full.enter(window));
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(32);
  expect(curtain.opacity).toBeGreaterThan(0);
  const leaving = full.leave(window);
  await vi.advanceTimersByTimeAsync(FULL_SCREEN_TIMING.uncoverMs + FULL_SCREEN_TIMING.coverMs);
  expect(await leaving).toBe(true);
  expect([curtain.shown, curtain.opacity]).toEqual([true, 1]);
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(32);
  expect(curtain.shown).toBe(true);
  expect(full.end(window)).toBe(false);
  expect(curtain.shown).toBe(false);
  await vi.advanceTimersByTimeAsync(FULL_SCREEN_TIMING.uncoverMs);
  expect(curtain.shown).toBe(false);
});

it("answers an entry cut short while the curtain fades in, refusing it", async () => {
  const full = make("darwin"), window = fakeWindow();
  const entering = full.enter(window);
  expect(full.end(window)).toBe(true);
  expect(await entering).toBe(false);
  expect(window.state.simple).toBe(false);
  expect(curtain.shown).toBe(false);
});

it("puts the window back where it was on macOS, whatever frame the simple full screen restores (review, 2026-12-08)", async () => {
  const full = make("darwin"), window = fakeWindow();
  window.state.bounds = { x: 300, y: 200, width: 1000, height: 700 };
  window.setSimpleFullScreen = (value: boolean) => { window.state.simple = value; window.state.bounds = value ? { x: 0, y: 0, width: 1920, height: 1080 } : { x: 0, y: 0, width: 640, height: 480 }; };
  await settle(full.enter(window));
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(200);
  await settle(full.leave(window));
  expect(window.state.bounds).toEqual({ x: 300, y: 200, width: 1000, height: 700 });
});

it("an end during the fade away after leaving throttles the window's page again (review, 2026-12-08)", async () => {
  const full = make("darwin"), window = fakeWindow();
  await settle(full.enter(window));
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(200);
  await settle(full.leave(window));
  full.drawn(window);
  await vi.advanceTimersByTimeAsync(32);
  expect(window.state.throttled).toBe(false);
  expect(full.end(window)).toBe(false);
  expect([window.state.throttled, curtain.shown]).toEqual([true, false]);
});

it("the curtain goes with the Settings window", async () => {
  const full = make("darwin"), window = fakeWindow();
  await settle(full.enter(window));
  full.dispose();
  expect(curtain.destroyed).toBe(true);
  expect(window.state.simple).toBe(false);
});
