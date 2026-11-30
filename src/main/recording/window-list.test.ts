import { describe, expect, it } from "vitest";
import { windowInfos } from "./window-list";
import type { ListedWindow } from "../../shared/protocol";

const listed = (id: number, pid: number, order: number): ListedWindow => ({
  id, pid, order, appId: "com.google.Chrome", appName: "Google Chrome", appPath: "/Applications/Google Chrome.app",
  title: `window ${id}`, x: -1080, y: 30, width: 800, height: 600,
});

describe("windowInfos (plan 103, step 3)", () => {
  it("keeps the engine's front-to-back order, leaves RecordStuff's own windows out and numbers the rest from 0", () => {
    const windows = windowInfos([listed(3, 500, 2), listed(1, 500, 0), listed(2, 42, 1)], { ownPids: new Set([42]) });
    expect(windows.map((window) => [window.id, window.order])).toEqual([[1, 0], [3, 1]]);
    expect(windows[0]).toEqual({
      id: 1, pid: 500, title: "window 1", order: 0,
      app: { id: "com.google.Chrome", name: "Google Chrome", path: "/Applications/Google Chrome.app" },
      frame: { x: -1080, y: 30, width: 800, height: 600 },
    });
  });

  it("converts the frame where the engine gives physical pixels (Windows)", () => {
    const halve = (rect: { x: number; y: number; width: number; height: number }) => ({ x: rect.x / 2, y: rect.y / 2, width: rect.width / 2, height: rect.height / 2 });
    expect(windowInfos([listed(1, 500, 0)], { ownPids: new Set(), toDip: halve })[0]!.frame).toEqual({ x: -540, y: 15, width: 400, height: 300 });
  });
});
