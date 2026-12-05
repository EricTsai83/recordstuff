import { describe, expect, it, vi } from "vitest";
import { WindowPicker, type OverlayEvents, type WindowPickerDeps } from "./window-picker";
import type { WindowInfo } from "../../shared/display";

const window = (id: number, x: number, order: number, appId = "com.apple.Notes"): WindowInfo => ({
  id, pid: 500, title: `window ${id}`, order, app: { id: appId, name: "Notes", path: "/System/Applications/Notes.app" },
  frame: { x, y: 100, width: 800, height: 600 },
});
const displays = [{ id: "1", bounds: { x: 0, y: 0, width: 1920, height: 1080 } }, { id: "2", bounds: { x: -1080, y: 0, width: 1080, height: 1920 } }];
const words = { click: "Click to record", browserHint: "Drag the tab out", untitled: "Untitled", escape: "Esc to cancel", keyboard: "Using the keyboard?" };

function setup(listed: readonly WindowInfo[] | Error = [window(1, 100, 0), window(2, -900, 1, "com.google.Chrome")]) {
  let answer!: { resolve: (windows: readonly WindowInfo[]) => void; reject: (cause: Error) => void };
  let allowed = true;
  const closes: number[] = [];
  let events: OverlayEvents | undefined;
  const opened: Parameters<WindowPickerDeps["openOverlays"]>[0][] = [];
  const logs: string[] = [];
  const deps: WindowPickerDeps = {
    listWindows: vi.fn(() => new Promise<readonly WindowInfo[]>((resolve, reject) => { answer = { resolve, reject }; })),
    allowed: () => allowed,
    displays: () => displays,
    openOverlays: vi.fn((views, given) => { opened.push(views); events = given; const n = opened.length; return { close: () => { closes.push(n); } }; }),
    words: () => words,
    choose: vi.fn(async () => undefined),
    log: (line) => logs.push(line),
  };
  const picker = new WindowPicker(deps);
  const list = async (): Promise<void> => {
    if (listed instanceof Error) answer.reject(listed); else answer.resolve(listed);
    await Promise.resolve(); await Promise.resolve();
  };
  return { picker, deps, list, opened, closes, logs, events: () => events!, setAllowed: (value: boolean) => { allowed = value; }, answer: () => answer };
}

describe("WindowPicker (plan 103, step 3; the statechart of 2026-12-01)", () => {
  it("lists the windows, shows each display the windows on it in its own coordinates, and remembers and returns the one clicked", async () => {
    const t = setup();
    const result = t.picker.pick();
    expect(t.picker.active).toBe(true);
    await t.list();
    const [primary, side] = t.opened[0]!;
    expect(primary!.view.windows.map((w) => w.id)).toEqual([1]);
    expect(side!.view).toMatchObject({ windows: [{ id: 2, x: 180, browser: true }], words });
    t.events().picked(2);
    await expect(result).resolves.toMatchObject({ kind: "picked", window: { id: 2 } });
    expect(t.deps.choose).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }));
    expect(t.closes, "the overlays close once picked").toEqual([1]);
    expect(t.picker.active).toBe(false);
  });

  it.each([["escape", "esc"], ["focusLeft", "focus left"]] as const)("cancels on %s, closing the overlays and remembering nothing", async (event, reason) => {
    const t = setup();
    const result = t.picker.pick();
    await t.list();
    t.events()[event]();
    await expect(result).resolves.toEqual({ kind: "cancelled", reason });
    expect(t.closes).toEqual([1]);
    expect(t.deps.choose).not.toHaveBeenCalled();
  });

  it.each([["displaysChanged", "displays changed"], ["recordingStarted", "recording started"], ["shortcutPressed", "shortcut"]] as const)("cancels on %s, while listing or with the overlays shown", async (call, reason) => {
    const listing = setup();
    const early = listing.picker.pick();
    listing.picker[call]();
    await expect(early).resolves.toEqual({ kind: "cancelled", reason });
    await listing.list();
    expect(listing.opened, "a listing answered after its picking ended shows nothing").toEqual([]);

    const shown = setup();
    const late = shown.picker.pick();
    await shown.list();
    shown.picker[call]();
    await expect(late).resolves.toEqual({ kind: "cancelled", reason });
    expect(shown.closes).toEqual([1]);
  });

  it("never picks while a session runs, and gives way when one started while listing", async () => {
    const busy = setup();
    busy.setAllowed(false);
    await expect(busy.picker.pick()).resolves.toEqual({ kind: "cancelled", reason: "busy" });
    expect(busy.deps.listWindows).not.toHaveBeenCalled();

    const raced = setup();
    const result = raced.picker.pick();
    raced.setAllowed(false);
    await raced.list();
    await expect(result).resolves.toEqual({ kind: "cancelled", reason: "recording started" });
    expect(raced.opened).toEqual([]);
  });

  it("ends with a reason when the windows cannot be listed or there are none", async () => {
    const failed = setup(new Error("engine gone"));
    const result = failed.picker.pick();
    await failed.list();
    await expect(result).resolves.toEqual({ kind: "cancelled", reason: "list failed" });
    expect(failed.logs).toContain("picker: the windows could not be listed: engine gone");

    const empty = setup([]);
    const none = empty.picker.pick();
    await empty.list();
    await expect(none).resolves.toEqual({ kind: "cancelled", reason: "no windows" });
  });

  it("gives a second request the same picking, and ignores a click on a window it did not list or after it ended", async () => {
    const t = setup();
    const first = t.picker.pick();
    expect(t.picker.pick()).toBe(first);
    await t.list();
    t.events().picked(99);
    expect(t.picker.active, "an unknown window is no pick").toBe(true);
    const events = t.events();
    events.escape();
    await expect(first).resolves.toEqual({ kind: "cancelled", reason: "esc" });
    events.picked(1);
    expect(t.deps.choose).not.toHaveBeenCalled();
  });

  it("still returns the window picked when remembering it fails, and says so", async () => {
    const t = setup();
    vi.mocked(t.deps.choose).mockRejectedValueOnce(new Error("disk full"));
    const result = t.picker.pick();
    await t.list();
    t.events().picked(1);
    await expect(result).resolves.toMatchObject({ kind: "picked", window: { id: 1 } });
    expect(t.logs).toContain("picker: the window picked could not be remembered: disk full");
  });
});
