/**
 * The shortcut's popup when nothing is chosen (issue #53, the maintainer's choices of 2026-12-05): the sources as a
 * native menu at the top centre of the display under the pointer. Electron opens a menu only over a window, so a 1×1
 * transparent window anchors it there for as long as it is open. RecordStuff is activated first, so the arrow keys,
 * Return and Esc reach the menu; dismissed without a choice (Esc, a click elsewhere), focus goes back to the previous
 * app by hiding RecordStuff, but only when no RecordStuff window was in sight before, so an open Settings or Studio
 * window never disappears with it (the review's round 4).
 */
import { BrowserWindow, app, screen, type Menu } from "electron";

/** Where the menu's top left sits, from the work area's top centre: about its width to the left, a quarter down. */
const MENU_HALF_WIDTH = 120;
const DOWN_FRACTION = 0.22;

export function popUpCentered(build: (chosen: () => void) => Menu, log: (message: string) => void): void {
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
  menu.popup({ window: anchor, x: -MENU_HALF_WIDTH, y: 0, callback: () => {
    if (!anchor.isDestroyed()) anchor.destroy();
    // An item's click arrives just after the menu closes.
    setTimeout(() => {
      log(`sources popup: closed ${chose ? "with a source chosen" : "without a choice"}`);
      if (!chose && !inSight && process.platform === "darwin") app.hide();
    }, 100);
  } });
}
