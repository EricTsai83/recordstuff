/** The embedded player: which recording plays, its error, and its full screen in this window (issue #88). */
import type { LibraryItemView } from "../../../shared/settings-panel";
import { announce, clearFeedback, draw, focus, text } from "./core";
import { forgetMenu } from "./library";

export let playingItem: LibraryItemView | undefined;
export let playerError = "";
/**
 * The player's stage's width over its height, the recording's own (2026-10-26, the maintainer's choice: a fixed 16:9
 * stage left a portrait recording a third of its width). Taken from the card's picture as the player opens, so the
 * stage opens at its size, and from the video once its size is known when that differs.
 */
export let playerRatio = 16 / 9;
const MIN_RATIO = 9 / 21, MAX_RATIO = 21 / 9;
const fitRatio = (width: number, height: number): number | undefined =>
  width > 0 && height > 0 ? Math.min(MAX_RATIO, Math.max(MIN_RATIO, width / height)) : undefined;
export let playerVideo: HTMLVideoElement | null = null;
export let fullScreenPending = false;
let escapeClosed = -Infinity;
export const settlingEscape = (): boolean => {
  const elapsed = performance.now() - escapeClosed;
  return elapsed >= 0 && elapsed < 1000;
};
export function attachVideo(video: HTMLVideoElement | null): void {
  playerVideo = video;
}
/** Plays `item`, from `start` seconds when given (where its card's hover preview had reached). */
export function openPlayer(item: LibraryItemView, start?: number): void {
  forgetMenu();
  const picture = document.querySelector<HTMLImageElement>(`#clip-${CSS.escape(item.id)} img`);
  playerRatio = (picture && fitRatio(picture.naturalWidth, picture.naturalHeight)) ?? 16 / 9;
  playingItem = item;
  playerError = "";
  clearFeedback();
  draw();
  // The source was set by the render above; a position set before its metadata is where playback starts.
  if (start !== undefined && playerVideo) playerVideo.currentTime = start;
  playerVideo?.focus();
  void playerVideo?.play().catch(() => {});
}
export function closePlayer(restore = true): void {
  // Full screen, or on its way in or out: the window comes back first, and the player closes there, so the list is never
  // seen laid out at the screen's size (review, 2026-12-08).
  if (playerFullScreen !== "off") {
    pendingExit = { close: true, restore };
    if (playerFullScreen === "on") void leaveFullScreen();
    return;
  }
  const id = playingItem?.id;
  playerVideo?.pause();
  playerVideo?.removeAttribute("src");
  playerVideo?.load();
  playingItem = undefined;
  draw();
  if (restore && id) focus(`clip-${id}-open`);
}
/** The video's own size, once known: the stage follows it when the card's picture said otherwise. */
export function playerMetadata(video: HTMLVideoElement): void {
  const ratio = fitRatio(video.videoWidth, video.videoHeight);
  if (!playingItem || ratio === undefined || Math.abs(ratio - playerRatio) < 0.01) return;
  playerRatio = ratio;
  draw();
}
export function playerFailed(): void {
  if (!playingItem || !playerVideo?.getAttribute("src")) return;
  playerError = text(
    "This recording cannot be played here. Choose Open from its ⋯ menu to play it in another app.",
  );
  announce(playerError);
}
export function markEscapeClosed(): void {
  escapeClosed = performance.now();
}
/** The window was hidden: playback pauses. */
export function playerHidden(): void {
  playerVideo?.pause();
}
/**
 * A recording played full screen (issue #88, the maintainer's choice of 2026-12-08): the player's dialog lays out as the
 * picture alone and this window becomes full screen at once, the same video playing on throughout: nothing loads again,
 * the picture never stops. Leaving runs the other way: the window first, then the layout. Either way the page lays out
 * for the size the window is about to take before it takes it, so its first frame at that size is already the right
 * one (recorded at 60 frames a second, 2026-12-08).
 */
export type PlayerFullScreen = "off" | "entering" | "on" | "leaving";
export let playerFullScreen: PlayerFullScreen = "off";
/** Read again after an await, where another step may have moved it. */
const currentFullScreen = (): PlayerFullScreen => playerFullScreen;
/** Laid out full screen: the picture alone, the controls large. */
export const fullScreenLayout = (): boolean => playerFullScreen !== "off";
function setPlayerFullScreen(next: PlayerFullScreen): void {
  playerFullScreen = next;
  fullScreenPending = next !== "off";
  if (fullScreenLayout()) document.documentElement.dataset.fullScreen = "player";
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
/** Escape or a close while on the way in: carried out once main has answered, straight back out. */
let pendingExit: { close: boolean; restore: boolean } | undefined;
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
/** Windowed again: the player closes if a close waited for it, else its video keeps the keys. */
function settleWindowed(): void {
  const exit = pendingExit;
  pendingExit = undefined;
  setPlayerFullScreen("off");
  if (exit?.close) closePlayer(exit.restore);
  else playerVideo?.focus({ preventScroll: true });
}
/** Full screen, or back out of it: the button, F, a double-click and the page's own full-screen request. */
export function playFullScreen(): Promise<void> {
  // Laid out full screen already on the way in: a press then goes back out, once main has answered.
  if (playerFullScreen === "entering") { exitFullScreen(); return Promise.resolve(); }
  return playerFullScreen === "on" ? leaveFullScreen() : enterFullScreen();
}
/** Escape, ⌘W (Ctrl+W) or View → Toggle Full Screen while full screen: out of it, at once or once it is in; the player stays. */
export function exitFullScreen(): void {
  if (playerFullScreen === "on") void leaveFullScreen();
  else if (playerFullScreen === "entering") pendingExit ??= { close: false, restore: false };
}
let entryQueued = false;
async function enterFullScreen(): Promise<void> {
  const step = window.settings.fullScreen;
  if (!playingItem || !playerVideo || playerFullScreen !== "off" || !step) return;
  if (owed) {
    // Pressed again before the last step's `drawn` is sent: once it is, in we go, once.
    if (entryQueued) return;
    entryQueued = true;
    await owed;
    entryQueued = false;
    return enterFullScreen();
  }
  const item = playingItem, before = viewport(), mine = ++transition;
  windowedSize = before;
  pendingExit = undefined;
  // Escape answers at once in a new full screen, not a second after the last one ended.
  escapeClosed = -Infinity;
  setPlayerFullScreen("entering");
  const entered = await step("enter").catch(() => false);
  if (mine !== transition || currentFullScreen() !== "entering") return;
  if (!entered) { settleWindowed(); return; }
  if (!pendingExit && playingItem?.id === item.id) {
    setPlayerFullScreen("on");
    playerVideo?.focus({ preventScroll: true });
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
export async function leaveFullScreen(): Promise<void> {
  const step = window.settings.fullScreen;
  if (playerFullScreen !== "on" || !step) return;
  const before = viewport(), mine = ++transition;
  setPlayerFullScreen("leaving");
  const left = await step("leave").catch(() => false);
  if (mine !== transition || currentFullScreen() !== "leaving") return;
  markEscapeClosed();
  settleWindowed();
  if (left) await sayDrawn(mine, before, windowedSize);
}
/** Main ended full screen itself (the window hidden or closed, or the system took it out): the page lays out windowed. */
export function fullScreenEnded(): void {
  if (playerFullScreen === "off") return;
  transition++;
  settleWindowed();
}
