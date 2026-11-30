/**
 * The picker host (plan 103, step 3): the production `WindowPicker` with its production overlays, built preload and
 * page, in hidden offscreen windows behind the OS boundary (boundary.ts). The windows it lists are the test's: two on
 * the primary display, one of them a browser's. Whether the overlays draw over real apps, take focus from them and stay
 * out of a recording is a desktop round's (plan 103, step 8). Test-only; compiled by tests/ui/global-setup.ts.
 */
import path from "node:path";
import { createRequire } from "node:module";
import type * as ElectronModule from "electron";
import { createBoundary } from "./boundary";

const require = createRequire(__filename);
const electron = require("electron") as typeof ElectronModule;
const root = process.env.RECORDSTUFF_UI_ROOT!;
const data = process.env.RECORDSTUFF_UI_DATA!;
const { app } = electron;
const boundary = createBoundary(electron, { trashDir: path.join(data, "trash"), violationsFile: path.join(data, "violations.jsonl") });
const Module = require("node:module") as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const load = Module._load;
Module._load = function (request: string, ...rest: [unknown, boolean]) {
  return request === "electron" ? boundary.electron : load.call(this, request, ...rest);
};
app.setPath("userData", path.join(data, "profile"));
if (process.platform === "darwin") app.dock?.hide();
app.on("window-all-closed", () => undefined);

const logs: string[] = [];
const host: Record<string, unknown> = { kind: "view", boundary, logs, results: [] as unknown[], chosen: [] as unknown[] };
(globalThis as Record<string, unknown>).__recordstuff = host;

void app.whenReady().then(async () => {
  const { WindowPicker } = await import("../../../src/main/recording/window-picker");
  const { openPickerOverlays } = await import("../../../src/main/recording/picker-overlay");
  const { pickerWords } = await import("../../../src/shared/picker");
  const primary = electron.screen.getPrimaryDisplay();
  const { x, y } = primary.bounds;
  const windows = [
    { id: 101, pid: 7, order: 0, title: "Notes — Shopping", app: { id: "com.apple.Notes", name: "Notes", path: "/System/Applications/Notes.app" },
      frame: { x: x + 40, y: y + 160, width: 360, height: 240 } },
    { id: 202, pid: 8, order: 1, title: "Spec — Docs", app: { id: "com.google.Chrome", name: "Google Chrome", path: "/Applications/Google Chrome.app" },
      frame: { x: x + 300, y: y + 200, width: 420, height: 300 } },
    // Reaching past the display's right edge: its label must still fit on the display.
    { id: 303, pid: 9, order: 2, title: "A window whose long title would run off the right edge of the display", app: { id: "com.apple.TextEdit", name: "TextEdit", path: "/System/Applications/TextEdit.app" },
      frame: { x: x + primary.bounds.width - 120, y: y + 560, width: 400, height: 200 } },
  ];
  let language: "en" | "zh-TW" = "en";
  host.setLanguage = (next: "en" | "zh-TW"): void => { language = next; };
  host.picker = new WindowPicker({
    listWindows: async () => windows,
    allowed: () => true,
    displays: () => [{ id: String(primary.id), bounds: primary.bounds }],
    openOverlays: (views, events) => openPickerOverlays({
      preloadPath: path.join(root, "out/preload/picker.js"), htmlPath: path.join(root, "out/renderer/picker.html"),
      platform: process.platform, pointerDisplayId: () => String(primary.id), log: (message) => { logs.push(message); }, focusGraceMs: 50,
    }, views, events),
    words: () => pickerWords(language),
    choose: async (window) => { (host.chosen as unknown[]).push(window.id); },
    log: (message) => { logs.push(message); },
  });
  host.start = (): void => {
    void (host.picker as InstanceType<typeof WindowPicker>).pick().then((result) => { (host.results as unknown[]).push(result.kind === "picked" ? { picked: result.window.id } : result); });
  };
  host.overlays = (): ElectronModule.BrowserWindow[] => electron.BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed() && window.webContents.getURL().includes("picker.html"));
  host.ready = true;
});
