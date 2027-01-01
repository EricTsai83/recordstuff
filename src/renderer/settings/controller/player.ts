/** The embedded player: which recording plays, its error, and its full screen in this window (full-screen.ts). */
import type { LibraryItemView } from "../../../shared/settings-panel";
import { announce, clearFeedback, draw, focus, text } from "./core";
import { afterFullScreen, toggleFullScreen, type FullScreenPicture } from "./full-screen";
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
  // Full screen, or on its way in or out: the window comes back first, and the player closes there.
  if (afterFullScreen(PICTURE, () => closePlayer(restore))) return;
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
/** The window was hidden: playback pauses. */
export function playerHidden(): void {
  playerVideo?.pause();
}
/** The player as full-screen.ts shows it. */
const PICTURE: FullScreenPicture = { name: "player", recording: () => playingItem?.id, video: () => playerVideo };
/** Full screen, or back out of it: the button, F, a double-click and the page's own full-screen request. */
export function playFullScreen(): Promise<void> {
  return toggleFullScreen(PICTURE);
}
