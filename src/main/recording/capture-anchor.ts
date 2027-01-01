import { BaseWindow } from "electron";

/**
 * macOS lists RecordStuff among the apps a recording can leave out only while it owns a window (plan 078 step 2): with
 * no countdown and nothing open it owned none, and its windows opened later were recorded. A hidden 1-pixel BaseWindow,
 * made once and never shown, is that window; it has no page and so no renderer process.
 */
export function captureAnchor(): () => void {
  let anchor: BaseWindow | undefined;
  return () => {
    if (anchor && !anchor.isDestroyed()) return;
    anchor = new BaseWindow({ show: false, width: 1, height: 1, frame: false, focusable: false, hasShadow: false, skipTaskbar: true });
  };
}
