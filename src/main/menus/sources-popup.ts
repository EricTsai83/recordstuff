/**
 * The shortcut's popup when nothing is chosen (issue #53, the maintainer's choices of 2026-12-05): the sources as a
 * native menu at the top centre of the display under the pointer. Electron opens a menu only over a window, so a 1×1
 * transparent window anchors it there for as long as it is open. RecordStuff is activated first, so the arrow keys,
 * Return and Esc reach the menu; dismissed without a choice (Esc, a click elsewhere), focus goes back to the previous
 * app by hiding RecordStuff, but only when no RecordStuff window was in sight before, so an open Settings or Studio
 * window never disappears with it (the review's round 4).
 */
import { BrowserWindow, app, screen, type Menu } from "electron";

/** How far down the work area the menu's top sits. */
const DOWN_FRACTION = 0.22;

/**
 * About how wide a native menu draws its lines, in points: the widest line, with its margins. A menu reports no width
 * before it opens, so its left edge is placed from this to centre it. East Asian characters count double; a heading is
 * drawn in macOS's smaller section-header font (desktop rounds of 2026-12-05: placed from a fixed width, a long heading
 * pushed the menu right of centre; measured at the item font, the "no longer open" heading pushed it left).
 */
export function menuWidth(lines: readonly { label: string; header?: boolean | undefined }[]): number {
  const units = (label: string): number =>
    [...label].reduce((sum, char) => sum + (/[\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60]/u.test(char) ? 2 : 1), 0);
  return Math.max(160, ...lines.map((line) => Math.round(units(line.label) * (line.header ? 5.5 : 7)) + 48));
}

export function popUpCentered(build: (chosen: () => void) => Menu, lines: readonly { label: string; header?: boolean | undefined }[], log: (message: string) => void): void {
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const inSight = BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.isVisible());
  let chose = false;
  const menu = build(() => { chose = true; });
  const anchor = new BrowserWindow({
    x: Math.round(area.x + area.width / 2), y: Math.round(area.y + area.height * DOWN_FRACTION), width: 1, height: 1,
    frame: false, transparent: true, hasShadow: false, resizable: false, movable: false, minimizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, show: false, title: "",
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  if (process.platform === "darwin") app.focus({ steal: true });
  anchor.show();
  log("sources popup: opened at the top centre of the screen");
  menu.popup({ window: anchor, x: -Math.round(menuWidth(lines) / 2), y: 0, callback: () => {
    if (!anchor.isDestroyed()) anchor.destroy();
    // An item's click arrives just after the menu closes. Hidden only when nothing was chosen and none of RecordStuff's
    // windows is in sight by then, so a click that arrives late, whose picker or countdown is already up, is never
    // hidden with it (council round 1).
    setTimeout(() => {
      log(`sources popup: closed ${chose ? "with a source chosen" : "without a choice"}`);
      const shown = BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && window.isVisible());
      if (!chose && !inSight && !shown && process.platform === "darwin") app.hide();
    }, 150);
  } });
}
