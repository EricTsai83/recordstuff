/**
 * Brings a recorded window forward as its recording starts (plan 103, D6) and from the tray's line naming it (D10).
 *
 * - Windows: the session's process restores and raises the window itself, with no permission.
 * - macOS: the window's app is activated through Launch Services, which step 0 found works from a menu bar app with no
 *   new permission; that brings the app's own last-used window, usually but not always the recorded one, and a
 *   minimized one is not restored. While **Bring the recorded window to the front** is on and RecordStuff may use
 *   Accessibility (2026-12-02, the maintainer's choice after plan 103, as Cap's Focus mode), the session's process then
 *   makes the window its app's main window and raises it above the app's others. Without the permission only the app
 *   comes forward, as before.
 */
export interface BringForwardDeps {
  platform: NodeJS.Platform;
  /** Launch Services' open of an app bundle: an error message, or "" when it opened. */
  openPath(path: string): Promise<string>;
  /** Asks the session's process to raise the window; nothing when that process does not run the session. */
  raiseWindow(sessionId: string, windowId: number): void;
  /** The stored switch, read at each call. */
  raiseSetting(): boolean;
  /** Whether RecordStuff may use Accessibility, read at each call; never asks. */
  accessibilityAllowed(): boolean | undefined;
  log(line: string): void;
}

export interface ForwardWindow {
  id: number;
  app: { name: string; path: string };
}

export function createBringForward(deps: BringForwardDeps): (window: ForwardWindow, sessionId: string) => void {
  return (window, sessionId) => {
    if (deps.platform === "win32") { deps.raiseWindow(sessionId, window.id); return; }
    if (deps.platform !== "darwin") return;
    const raise = (): void => {
      if (!deps.raiseSetting()) return;
      if (deps.accessibilityAllowed()) deps.raiseWindow(sessionId, window.id);
      else deps.log("window: Accessibility is not allowed: only its app brought forward");
    };
    // Only an app bundle is opened (plan 103 step 6, interrogate): opening a bare executable runs a second copy in
    // Terminal. The window itself may still be raised.
    if (!/\.app\/?$/i.test(window.app.path)) {
      deps.log(`window: ${window.app.name} has no app bundle to bring forward`);
      raise();
      return;
    }
    // Raised once its app's activation is asked for, so the app's coming forward does not put its last-used window back
    // over the recorded one.
    void deps.openPath(window.app.path).then((error) => {
      deps.log(error ? `window: bringing ${window.app.name} forward failed: ${error}` : `window: brought ${window.app.name} forward`);
      raise();
    }, (cause: unknown) => {
      deps.log(`window: bringing ${window.app.name} forward failed: ${String(cause)}`);
      raise();
    });
  };
}
