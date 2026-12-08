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
  const id = playingItem?.id;
  // Closed while full screen (its recording gone from the list): the window comes back first.
  if (playerFullScreen === "on") void leaveFullScreen();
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
 * A recording played full screen (issue #88, the maintainer's choice of 2026-12-08): this window becomes full screen
 * behind a black curtain, the player's dialog lays out as the picture alone, and the curtain fades away, the same
 * video playing on throughout: nothing loads again, the picture never stops. Leaving runs the same way back.
 * `entering` lays out windowed until main has covered the display; `leaving` stays full screen until it has again.
 */
export type PlayerFullScreen = "off" | "entering" | "on" | "leaving";
export let playerFullScreen: PlayerFullScreen = "off";
/** Read again after an await, where another step may have moved it. */
const currentFullScreen = (): PlayerFullScreen => playerFullScreen;
/** Laid out full screen: the picture alone, the controls large. */
export const fullScreenLayout = (): boolean => playerFullScreen === "on" || playerFullScreen === "leaving";
function setPlayerFullScreen(next: PlayerFullScreen): void {
  playerFullScreen = next;
  fullScreenPending = next !== "off";
  if (fullScreenLayout()) document.documentElement.dataset.fullScreen = "player";
  else delete document.documentElement.dataset.fullScreen;
  draw();
}
/**
 * Once the viewport has its new size and the page has drawn at it: main then uncovers the display. A window already
 * at that size (one full screen before) has no resize to wait for; main uncovers anyway after its own limit.
 */
async function drawnAtNewSize(before: { width: number; height: number }): Promise<void> {
  if (window.innerWidth === before.width && window.innerHeight === before.height)
    await new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(timer); window.removeEventListener("resize", done); resolve(); };
      const timer = setTimeout(done, 300);
      window.addEventListener("resize", done);
    });
  for (let i = 0; i < 2; i++) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}
const viewport = (): { width: number; height: number } => ({ width: window.innerWidth, height: window.innerHeight });
/** Full screen, or back out of it: the button, F, a double-click and the page's own full-screen request. */
export function playFullScreen(): Promise<void> {
  return playerFullScreen === "on" ? leaveFullScreen() : enterFullScreen();
}
async function enterFullScreen(): Promise<void> {
  const step = window.settings.fullScreen;
  if (!playingItem || !playerVideo || playerFullScreen !== "off" || !step) return;
  const item = playingItem, before = viewport();
  setPlayerFullScreen("entering");
  const entered = await step("enter").catch(() => false);
  if (currentFullScreen() !== "entering") return;
  if (!entered || playingItem?.id !== item.id) {
    if (entered) void step("leave").catch(() => false);
    setPlayerFullScreen("off");
    return;
  }
  setPlayerFullScreen("on");
  playerVideo?.focus({ preventScroll: true });
  await drawnAtNewSize(before);
  void step("drawn").catch(() => false);
}
export async function leaveFullScreen(): Promise<void> {
  const step = window.settings.fullScreen;
  if (playerFullScreen !== "on" || !step) return;
  const before = viewport();
  setPlayerFullScreen("leaving");
  const left = await step("leave").catch(() => false);
  if (currentFullScreen() !== "leaving") return;
  markEscapeClosed();
  setPlayerFullScreen("off");
  playerVideo?.focus({ preventScroll: true });
  if (!left) return;
  await drawnAtNewSize(before);
  void step("drawn").catch(() => false);
}
/** Main ended full screen itself (the window hidden or closed, or the system took it out): the page lays out windowed. */
export function fullScreenEnded(): void {
  if (playerFullScreen !== "off") setPlayerFullScreen("off");
}
