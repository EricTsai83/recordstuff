import { describe, expect, it } from "vitest";
import { isBrowser, isPickerView, pickerWords, windowAt, windowsOn } from "./picker";
import type { WindowInfo } from "./display";

const info = (id: number, x: number, y: number, order: number): WindowInfo => ({
  id, pid: 1, title: "t", order, app: { id: "com.apple.Notes", name: "Notes", path: "" }, frame: { x, y, width: 400, height: 300 },
});

describe("picker hit-testing (plan 103, step 3)", () => {
  it("keeps the windows reaching into a display, in its coordinates, front to back", () => {
    const display = { x: -1080, y: 0, width: 1080, height: 1920 };
    expect(windowsOn([info(2, -500, 100, 1), info(1, 100, 100, 0), info(3, -1300, 50, 2)], display).map((w) => [w.id, w.x, w.y])).toEqual([[2, 580, 100], [3, -220, 50]]);
  });

  it("finds the frontmost window under the pointer, and none over the desktop", () => {
    const windows = windowsOn([info(1, 0, 0, 0), info(2, 200, 100, 1)], { x: 0, y: 0, width: 1920, height: 1080 });
    expect(windowAt(windows, { x: 250, y: 150 })?.id).toBe(1);
    expect(windowAt(windows, { x: 500, y: 350 })?.id).toBe(2);
    expect(windowAt(windows, { x: 1500, y: 900 })).toBeUndefined();
    expect(windowAt(windows, { x: 400, y: 10 })?.id, "the right edge belongs to the next window").toBeUndefined();
  });

  it("knows a browser by its bundle ID or executable, on either platform", () => {
    for (const id of ["com.google.Chrome", "com.apple.Safari", "org.mozilla.firefox", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\x\\msedge.exe"])
      expect(isBrowser(id), id).toBe(true);
    for (const id of ["com.apple.Notes", "C:\\Windows\\notepad.exe"]) expect(isBrowser(id), id).toBe(false);
  });

  it("accepts only a well-formed view", () => {
    const words = { click: "c", browserHint: "b", untitled: "u", escape: "e", keyboard: "k" };
    expect(isPickerView({ windows: [{ id: 1, app: "Notes", title: "", browser: false, x: 0, y: 0, width: 10, height: 10 }], words })).toBe(true);
    expect(isPickerView({ windows: [{ id: 1, app: "Notes", title: "", browser: false, x: Number.NaN, y: 0, width: 10, height: 10 }], words })).toBe(false);
    expect(isPickerView({ windows: [], words: { click: "c" } })).toBe(false);
    // The notice is optional, and a string when given (issue #53).
    expect(isPickerView({ windows: [], words: { ...words, notice: "n" } })).toBe(true);
    expect(isPickerView({ windows: [], words: { ...words, notice: 1 } })).toBe(false);
  });

  it("says its words in the app's language", () => {
    expect(pickerWords("en")).toEqual({ click: "Click to record", escape: "Esc to cancel", untitled: "Untitled window", browserHint: "To record one tab, drag it out into its own window",
      keyboard: "Using the keyboard? Press Esc, then choose a window in Recording Studio → Recording source." });
    expect(pickerWords("en", "“Notes” is minimized.").notice).toBe("“Notes” is minimized.");
    expect(pickerWords("zh-TW").click).toBe("點一下開始錄影");
    expect(isPickerView({ windows: [], words: pickerWords("zh-TW") })).toBe(true);
  });
});
