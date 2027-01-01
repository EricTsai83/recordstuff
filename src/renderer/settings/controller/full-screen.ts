/**
 * A recording played full screen in this window (issue #88, the maintainer's choice of 2026-12-08): the dialog showing
 * it lays out as the picture alone and this window becomes full screen at once, the same video playing on throughout:
 * nothing loads again, the picture never stops. Leaving runs the other way: the window first, then the layout. Either
 * way the page lays out for the size the window is about to take before it takes it, so its first frame at that size is
 * already the right one (recorded at 60 frames a second, 2026-12-08).
 *
 * The recordings player and the edit view (since 2027-01-01, in place of a window of its own that loaded the recording
 * again) go full screen with this one machine, as there is one window to make full screen: each describes itself as a
 * `FullScreenPicture`, and only the one that went in is laid out so.
 */
import { draw } from "./core";

/** A dialog that plays a recording and can show it full screen. */
export interface FullScreenPicture {
  /** Named on the root element, for the styles. */
  name: "player" | "editor";
  /** The recording it shows now; none while it is closed. */
  recording: () => string | undefined;
  video: () => HTMLVideoElement | null;
}

type Phase = "off" | "entering" | "on" | "leaving";
let phase: Phase = "off";
/** Read again after an await, where another step may have moved it. */
const currentPhase = (): Phase => phase;
/** The one full screen, or on its way in or out. */
let shown: FullScreenPicture | undefined;
/** Full screen, or on its way in or out. */
export let fullScreenPending = false;
/** Whether `name` is laid out full screen: the picture alone, the controls large. */
export const fullScreenLayout = (name: FullScreenPicture["name"]): boolean => shown?.name === name;

let escapeClosed = -Infinity;
/** An Escape pressed again just after one closed the player or left full screen belongs to that one. */
export const settlingEscape = (): boolean => {
  const elapsed = performance.now() - escapeClosed;
  return elapsed >= 0 && elapsed < 1000;
};
export function markEscapeClosed(): void {
  escapeClosed = performance.now();
}

function setPhase(next: Phase, picture?: FullScreenPicture): void {
  phase = next;
  shown = next === "off" ? undefined : (picture ?? shown);
  fullScreenPending = next !== "off";
  if (shown) document.documentElement.dataset.fullScreen = shown.name;
  else delete document.documentElement.dataset.fullScreen;
  draw();
}
type Size = { width: number; height: number };
/** In device pixels, so a zoom changed meanwhile (⌘+, ⌘-) leaves the window's own size recognisable (review, 2026-12-08). */
const viewport = (): Size => ({ width: Math.round(window.innerWidth * devicePixelRatio), height: Math.round(window.innerHeight * devicePixelRatio) });
/** Equal but for a device pixel or two of CSS-pixel rounding. */
const sameSize = (a: Size, b: Size): boolean => Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
/**
 * Once the viewport has its new size and the page has drawn at it: main then uncovers the display. `from` is the size
 * to leave behind; `to`, when known, the size to reach (back to the window it was), so a passing resize (macOS's own
 * restored frame before main puts the window back) does not count, and it is checked again after the frames drawn.
 * A window already at its new size (one full screen before) has no resize to wait for; it waits 300 ms at most.
 */
async function drawnAtNewSize(from: Size, to?: Size): Promise<void> {
  const arrived = (): boolean => {
    const now = viewport();
    return to ? sameSize(now, to) : !sameSize(now, from);
  };
  const deadline = performance.now() + 300;
  for (;;) {
    const left = deadline - performance.now();
    if (!arrived() && left > 0)
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); window.removeEventListener("resize", check); resolve(); };
        const check = (): void => { if (arrived()) done(); };
        const timer = setTimeout(done, left);
        window.addEventListener("resize", check);
      });
    for (let i = 0; i < 2; i++) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (arrived() || performance.now() >= deadline) return;
  }
}
/** The window's size before full screen: the size each way back must reach (review, 2026-12-08). */
let windowedSize: Size | undefined;
/** Each step in or out; a step's `drawn` is sent only while no later step has begun (review, 2026-12-08). */
let transition = 0;
/**
 * Escape or a close while full screen or on the way in: carried out once the window is back, straight back out when main
 * has only just answered. `then` is what waits for the window, such as the dialog's own closing.
 */
let pendingExit: { then: Array<() => void> } | undefined;
/**
 * A `drawn` main still waits for: a step started meanwhile would overtake it and leave the display black until main's
 * own limit, so a press for full screen then waits for it (review, 2026-12-08).
 */
let owed: Promise<void> | undefined;
async function sayDrawn(step: number, from: Size, to?: Size): Promise<void> {
  const sent = (async () => {
    await drawnAtNewSize(from, to);
    if (step === transition) void window.settings.fullScreen?.("drawn").catch(() => false);
  })();
  owed = sent;
  await sent;
  if (owed === sent) owed = undefined;
}
/** Windowed again: what waited for it goes on (its dialog closes), else its video keeps the keys. */
function settleWindowed(): void {
  const then = pendingExit?.then ?? [], picture = shown;
  pendingExit = undefined;
  setPhase("off");
  if (then.length) for (const next of then) next();
  else picture?.video()?.focus({ preventScroll: true });
}
/** Full screen, or back out of it: the button, F, a double-click and the page's own full-screen request. */
export function toggleFullScreen(picture: FullScreenPicture): Promise<void> {
  // Laid out full screen already on the way in: a press then goes back out, once main has answered.
  if (phase === "entering") { exitFullScreen(); return Promise.resolve(); }
  return phase === "on" ? leaveFullScreen() : enterFullScreen(picture);
}
/** Escape, ⌘W (Ctrl+W) or View → Toggle Full Screen while full screen: out of it, at once or once it is in; the dialog stays. */
export function exitFullScreen(): void {
  if (phase === "on") void leaveFullScreen();
  else if (phase === "entering") pendingExit ??= { then: [] };
}
/**
 * `next` once `picture` is windowed again, which it is made; false when it is not full screen, and nothing is done. A
 * dialog closes this way, so the page behind is never seen laid out at the screen's size (review, 2026-12-08).
 */
export function afterFullScreen(picture: FullScreenPicture, next: () => void): boolean {
  if (shown !== picture) return false;
  (pendingExit ??= { then: [] }).then.push(next);
  if (phase === "on") void leaveFullScreen();
  return true;
}
/** Takes an Escape a full-screen dialog is given, which leaves full screen and never closes it; false when it is windowed. */
export function escapeFullScreen(event: { key: string; repeat: boolean; preventDefault(): void }): boolean {
  if (event.key !== "Escape" || !fullScreenPending) return false;
  event.preventDefault();
  if (!event.repeat) exitFullScreen();
  return true;
}
let entryQueued = false;
async function enterFullScreen(picture: FullScreenPicture): Promise<void> {
  const step = window.settings.fullScreen;
  const recording = picture.recording();
  if (!recording || !picture.video() || phase !== "off" || !step) return;
  if (owed) {
    // Pressed again before the last step's `drawn` is sent: once it is, in we go, once.
    if (entryQueued) return;
    entryQueued = true;
    await owed;
    entryQueued = false;
    return enterFullScreen(picture);
  }
  const before = viewport(), mine = ++transition;
  windowedSize = before;
  pendingExit = undefined;
  // Escape answers at once in a new full screen, not a second after the last one ended.
  escapeClosed = -Infinity;
  setPhase("entering", picture);
  const entered = await step("enter").catch(() => false);
  if (mine !== transition || currentPhase() !== "entering") return;
  if (!entered) { settleWindowed(); return; }
  if (!pendingExit && picture.recording() === recording) {
    setPhase("on");
    picture.video()?.focus({ preventScroll: true });
    await sayDrawn(mine, before);
    return;
  }
  // Escape or a close came on the way in: straight back, to the size it left.
  const back = ++transition, full = viewport();
  const left = await step("leave").catch(() => false);
  if (back !== transition) return;
  markEscapeClosed();
  settleWindowed();
  if (left) await sayDrawn(back, full, before);
}
async function leaveFullScreen(): Promise<void> {
  const step = window.settings.fullScreen;
  if (phase !== "on" || !step) return;
  const before = viewport(), mine = ++transition;
  setPhase("leaving");
  const left = await step("leave").catch(() => false);
  if (mine !== transition || currentPhase() !== "leaving") return;
  markEscapeClosed();
  settleWindowed();
  if (left) await sayDrawn(mine, before, windowedSize);
}
/** Main ended full screen itself (the window hidden or closed, or the system took it out): the page lays out windowed. */
export function fullScreenEnded(): void {
  if (phase === "off") return;
  transition++;
  settleWindowed();
}
