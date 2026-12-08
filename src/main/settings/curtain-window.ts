/** The black window that covers a display while a window goes full screen or comes back beneath it (window-full-screen.ts). */
import { BrowserWindow } from "electron";
import { curtainWindowOptions, type Curtain } from "./window-full-screen";

/**
 * Made hidden and transparent. Above the menu bar, the Dock and the taskbar, and on a Space already full screen. It takes
 * no focus, but it does take clicks: a click on the black reaches no other app, which would come to the front over the
 * window going full screen (review, 2026-12-08).
 */
export function makeCurtainWindow(platform: NodeJS.Platform): Curtain {
  const curtain = new BrowserWindow(curtainWindowOptions(platform));
  curtain.setAlwaysOnTop(true, "screen-saver");
  if (platform === "darwin") curtain.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  curtain.setOpacity(0);
  return curtain;
}
