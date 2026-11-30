import type { WindowInfo } from "../../shared/display";
import type { ListedWindow } from "../../shared/protocol";

type Rect = { x: number; y: number; width: number; height: number };

export interface WindowListOptions {
  /** RecordStuff's own processes: their windows are never offered, as they are never recorded (075's D14). */
  ownPids: ReadonlySet<number>;
  /**
   * The engine's frame in Electron's screen coordinates: on Windows its physical pixels through
   * `screen.screenToDipRect(null, rect)`; on macOS the engine's points already are, so absent leaves them.
   */
  toDip?: (rect: Rect) => Rect;
}

/**
 * The windows the picker and the source resolver work with (plan 103, step 3): the engine's list front to back,
 * without RecordStuff's own windows, in Electron's screen coordinates, numbered again from 0 for the frontmost.
 */
export function windowInfos(listed: readonly ListedWindow[], options: WindowListOptions): WindowInfo[] {
  return [...listed]
    .sort((a, b) => a.order - b.order)
    .filter((window) => !options.ownPids.has(window.pid))
    .map((window, order) => {
      const frame = { x: window.x, y: window.y, width: window.width, height: window.height };
      return {
        id: window.id, pid: window.pid, title: window.title, order,
        app: { id: window.appId, name: window.appName, path: window.appPath },
        frame: options.toDip ? options.toDip(frame) : frame,
      };
    });
}
