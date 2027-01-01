/**
 * Electron main for `pnpm acceptance:player` (2026-10-05; reduced by plan 066 to what needs the desktop). Plays a
 * checked-in decodable clip (tests/ui/media) from its card in the app's own Settings window and full screen in that
 * window itself, made full screen at once by the app's own controller (`WindowFullScreen`, issue #88), shown on the
 * display, with real input events sent to the page:
 *
 * - N-P01: full screen: the Settings window takes the display's bounds (macOS: lifted over the menu bar and the Dock,
 *   its black backing beneath), the player fills it and the same video plays on.
 * - N-P02: F leaves it: the window is back at the size and place it was moved to, focused, the player open, the video
 *   still playing.
 * - N-P03: a double-click on the picture plays full screen again, and Escape leaves it with the player open and
 *   the Settings window focused.
 * - N-P04: ⌘W (Ctrl+W) leaves full screen without closing the window.
 * - N-P05: closing the window while full screen leaves no backing behind.
 * - N-P06: the edit view's full screen, by the same steps (issue #88): its preview covers the display, the same video
 *   playing on and the timeline out of sight, and Escape puts the window and the edit view back.
 *
 * The player's controls, keys, drag, rest and wake and the stage, and what the edit view plays full screen, run in the
 * background suite (tests/ui/player.spec.ts, editor.spec.ts). Never a production entry; nothing here ships with the app. Compiled
 * by acceptance-player.mts before Electron loads it.
 */
import { app, BrowserWindow, ipcMain, protocol, screen } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { settingsView } from "../../src/main/settings/settings-model";
import { DEFAULT_QUALITY } from "../../src/shared/quality";
import { DEFAULT_HOTKEY } from "../../src/shared/hotkey";
import type { AppContext } from "../../src/main/app/ui-model";
import { MEDIA_SCHEME, MEDIA_SCHEME_PRIVILEGES, RecordingsLibrary } from "../../src/main/library/recordings-library";
import { settingsWindowOptions } from "../../src/main/settings/settings-window";
import { DEFAULT_SETTINGS_SIZE } from "../../src/main/settings/settings-window-state";
import { WindowFullScreen } from "../../src/main/settings/window-full-screen";
import { makeBackingWindow } from "../../src/main/settings/backing-window";
import type { Language } from "../../src/shared/i18n";
import type { EditorView } from "../../src/shared/editing";

const [outDir, root, clips] = (() => {
  const [output, repository, folder] = process.argv.slice(-3);
  if (!output || !repository || !folder) throw new Error("Expected output, repository and clip folder");
  return [output, repository, folder] as const;
})();
const out = path.join(root, "out");
app.setPath("userData", path.join(outDir, "user-data"));
protocol.registerSchemesAsPrivileged([{ scheme: MEDIA_SCHEME, privileges: { ...MEDIA_SCHEME_PRIVILEGES } }]);

interface PlayerCase { name: string; ok: boolean; detail: string }
const results: PlayerCase[] = [];
const writeResults = (): void => fs.writeFileSync(path.join(outDir, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
/** Each case is saved as it is recorded, so an early stop or an interruption keeps the evidence so far (review: early exits). */
const record = (name: string, ok: boolean, detail: unknown): void => {
  results.push({ name, ok, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
  console.log(`case ${results.length}: ${ok ? "PASS" : "FAIL"} — ${name}`);
  writeResults();
};
/** Every page's console errors, the full-screen windows' included (review: console errors). */
const errors: string[] = [];
app.on("web-contents-created", (_event, contents) => {
  contents.on("console-message", event => { if (event.level === "error") errors.push(`${contents.getURL().split("?")[0]!.split("/").pop()}: ${event.message}`); });
  // The clip's tone stays in this process: the round judges playback, not sound, and must not sound over the desk.
  contents.setAudioMuted(true);
});
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/**
 * Polls until `check` holds. A check that throws, such as one reading an element the page has not made yet, counts
 * as not yet: the case then passes or fails on its own record, never by stopping the round. Giving up says the last
 * error thrown, and whether the checks after it still answered no.
 */
const until = async (check: () => Promise<boolean> | boolean, timeout = 4000): Promise<boolean> => {
  const deadline = Date.now() + timeout;
  let failure: unknown;
  let answered = false;
  do {
    try { if (await check()) return true; answered = true; } catch (error) { failure = error; answered = false; }
    await settle(40);
  } while (Date.now() < deadline);
  if (failure !== undefined) {
    console.log(`until: gave up after ${timeout} ms; a check threw ${String(failure)}${answered ? ", and the later checks answered no" : ""}`);
  }
  return false;
};
const read = <T = unknown>(window: BrowserWindow, script: string): Promise<T> =>
  (window.webContents.executeJavaScript(script) as Promise<T>).catch((error: unknown) => {
    throw new Error(`${String(error)} in: ${script.trim().split("\n")[0]!.slice(0, 160)}`);
  });
interface Box { x: number; y: number; left: number; top: number; right: number; bottom: number; width: number; height: number }
const box = (window: BrowserWindow, selector: string): Promise<Box | null> => read(window, `(() => {
  const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
  return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null; })()`);
/** Real input, as the page receives a person's: a move to the point, then a press and release. */
const move = (window: BrowserWindow, x: number, y: number): void => window.webContents.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y) });
const click = (window: BrowserWindow, x: number, y: number, clickCount = 1): void => {
  move(window, x, y);
  for (const type of ["mouseDown", "mouseUp"] as const) window.webContents.sendInputEvent({ type, button: "left", clickCount, x: Math.round(x), y: Math.round(y) });
};
const press = (window: BrowserWindow, keyCode: string): void => {
  window.webContents.sendInputEvent({ type: "keyDown", keyCode });
  if (keyCode.length === 1) window.webContents.sendInputEvent({ type: "char", keyCode });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode });
};
interface Playback { time: number; paused: boolean; muted: boolean; volume: number; src: string; duration: number }
/**
 * A video not made yet (the click that opens the player is delivered after this poll) throws here, in the fixture,
 * so `until` counts it as not yet; thrown in the page it would also be logged there as an uncaught error.
 */
const playback = async (window: BrowserWindow, selector: string): Promise<Playback> => {
  const state = await read<Playback | null>(window, `(() => {
  const v = document.querySelector(${JSON.stringify(selector)});
  return v && { time: v.currentTime, paused: v.paused, muted: v.muted, volume: v.volume, src: v.getAttribute("src") ?? "", duration: v.duration }; })()`);
  if (!state) throw new Error(`no ${selector} yet`);
  return state;
};
async function run(): Promise<boolean> {
  const language: Language = "zh-TW";
  const library = new RecordingsLibrary({ dir: () => clips, changed: () => {}, thumbnail: async () => undefined,
    trash: async () => {}, open: async () => "", reveal: () => {}, log: message => console.log(message) });
  protocol.handle(MEDIA_SCHEME, request => library.handle(request));
  await library.refresh();
  await library.lengths;
  const context = (): AppContext => ({ platform: process.platform, language, outputDir: clips, homeDir: os.homedir(), version: "0.0.0",
    quality: DEFAULT_QUALITY, countdown: 3, countdownSound: true, hotkey: { ...DEFAULT_HOTKEY, registered: true }, notifications: true,
    updates: { enabled: false, state: { kind: "idle" } }, display: { kind: "primary" }, displays: [], library: library.state });
  /** The open edit as main would send it, never changed here: an 8 s recording with its second second removed. */
  let editor: EditorView | undefined;
  const view = () => ({ ...settingsView({ type: "idle" }, context()), ...(editor ? { editor } : {}) });
  // As SettingsWindow wires it: the page's three steps, from its own main frame only, to the app's own controller.
  const fullScreen = new WindowFullScreen({ platform: process.platform, makeBacking: makeBackingWindow,
    display: target => screen.getDisplayMatching(target.getBounds()).bounds, log: message => console.log(message) });
  let window!: BrowserWindow;
  ipcMain.handle("settings:read", () => view());
  ipcMain.handle("settings:ready", () => {});
  ipcMain.handle("settings:capture", () => view());
  ipcMain.handle("settings:choose", (_event, group: unknown, choice: unknown) => {
    const id = typeof group === "string" && group.startsWith("recordingEdit:") ? group.slice("recordingEdit:".length) : undefined;
    const action = (choice as { action?: unknown } | undefined)?.action;
    if (id === undefined || (action !== "open" && action !== "close")) return { view: view(), applied: false };
    editor = action === "close" ? undefined : { id, state: "ready", timescale: 90_000, duration: 720_000, seconds: 8, frameRate: 30, removed: [[90_000, 180_000]],
      skipped: [[90_000, 180_000]], revision: 1, notes: [], outputSeconds: 7, exportable: false, export: { phase: "idle" } };
    return { view: view(), applied: true };
  });
  ipcMain.handle("settings:full-screen", async (event, step: unknown) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error("Invalid settings sender");
    if (step === "drawn") { fullScreen.drawn(window); return true; }
    if (step === "leave") return fullScreen.leave(window);
    if (step === "enter") return fullScreen.enter(window);
    throw new Error("Invalid full screen step");
  });

  window = new BrowserWindow(settingsWindowOptions({ platform: process.platform, preloadPath: path.join(out, "preload/settings.js"),
    title: "RecordStuff", size: DEFAULT_SETTINGS_SIZE, workArea: screen.getPrimaryDisplay().workArea }));
  await window.loadFile(path.join(out, "renderer/settings.html"), { query: { lang: language } });
  if (process.platform === "darwin") app.focus({ steal: true });
  window.show(); window.focus();
  window.on("close", () => { fullScreen.end(window); });
  window.on("blur", () => fullScreen.blurred(window));
  window.on("focus", () => fullScreen.focused(window));
  await settle(600);
  const shot = async (target: BrowserWindow, file: string): Promise<void> => fs.writeFileSync(path.join(outDir, file), (await target.webContents.capturePage()).toPNG());
  // Moved and resized first, as a user's window would be: leaving must put it back there, not where it was made
  // (macOS's simple full screen can restore an older frame; review, 2026-12-08).
  const work = screen.getDisplayMatching(window.getBounds()).workArea;
  window.setBounds({ x: work.x + 48, y: work.y + 64, width: Math.min(900, work.width - 96), height: Math.min(620, work.height - 128) });
  await settle(400);
  const display = screen.getDisplayMatching(window.getBounds()).bounds, windowed = window.getBounds();
  const isFull = (): boolean => process.platform === "darwin"
    ? window.isAlwaysOnTop() && JSON.stringify(window.getBounds()) === JSON.stringify(display) : window.isFullScreen();
  /** The backing: every other window, shown. On macOS only while full screen, beneath the window; never elsewhere. */
  const backingShown = (): boolean => BrowserWindow.getAllWindows().some(other => other !== window && !other.isDestroyed() && other.isVisible());
  const backedAsIt = (): boolean => backingShown() === (process.platform === "darwin");
  const layout = (): Promise<{ full: boolean; open: boolean; same: boolean; playing: boolean; box: string; viewport: string }> => read(window, `(() => {
    const p = document.querySelector(".player"), v = p?.querySelector(".pc > video"), r = p?.getBoundingClientRect();
    return { full: Boolean(p?.hasAttribute("data-full-screen")), open: Boolean(p?.hasAttribute("data-open")), same: v === window.fullScreenVideo,
      playing: Boolean(v && !v.paused), box: r ? Math.round(r.width) + "x" + Math.round(r.height) : "", viewport: innerWidth + "x" + innerHeight }; })()`);

  const item = view().library?.items[0];
  if (!item) { record("N-P00 the Recordings tab lists the clip", false, { items: view().library?.items.length ?? 0 }); writeResults(); return false; }
  const card = await box(window, ".clip-open");
  click(window, card!.x, card!.y);
  await until(async () => { const p = await playback(window, ".player video"); return !p.paused && p.time > 0.3; }, 5000);
  await read(window, `(() => { const v = document.querySelector(".player .pc > video"); window.fullScreenVideo = v;
    window.fullScreenEvents = []; for (const kind of ["emptied", "loadstart"]) v.addEventListener(kind, () => window.fullScreenEvents.push(kind)); return true; })()`);
  // Full screen from its button, playing.
  const fullButton = await box(window, "#player-fullscreen");
  const pressedAt = Date.now();
  click(window, fullButton!.x, fullButton!.y);
  const entered = await until(async () => isFull() && (await layout()).full && backedAsIt(), 3000);
  const enteredMs = Date.now() - pressedAt;
  const inFull = await layout();
  record("N-P01 full screen: the Settings window covers the display at once (macOS: its backing beneath), the player fills it and the same video plays on",
    entered && JSON.stringify(window.getBounds()) === JSON.stringify(display) && inFull.same && inFull.playing && inFull.box === inFull.viewport,
    { enteredMs, bounds: window.getBounds(), display, backing: backingShown(), ...inFull, focused: window.isFocused() });
  move(window, display.width / 2, display.height - 40);
  await settle(250);
  await shot(window, "fullscreen-playing.png");
  press(window, "f");
  const left = await until(async () => !isFull() && !(await layout()).full && !backingShown(), 3000);
  const refocused = await until(() => window.isFocused(), 3000);
  const afterF = await layout();
  record("N-P02 F leaves full screen: the window is back at its size and place, focused, the player open, the same video still playing",
    left && refocused && afterF.open && afterF.same && afterF.playing && JSON.stringify(window.getBounds()) === JSON.stringify(windowed),
    { left, refocused, bounds: window.getBounds(), windowed, ...afterF });
  await settle(1100);
  const again = await box(window, ".player video");
  click(window, again!.x, again!.y, 1);
  window.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 2, x: Math.round(again!.x), y: Math.round(again!.y) });
  window.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 2, x: Math.round(again!.x), y: Math.round(again!.y) });
  const reopened = await until(async () => isFull() && (await layout()).full && backedAsIt(), 3000);
  press(window, "Escape");
  const escaped = await until(async () => !isFull() && !(await layout()).full && !backingShown(), 3000);
  const backFocused = await until(() => window.isFocused(), 3000);
  const afterEscape = await layout();
  record("N-P03 a double-click on the picture plays full screen again, and Escape leaves it with the player open and Settings focused",
    reopened && escaped && backFocused && afterEscape.open && afterEscape.same, { reopened, escaped, backFocused, ...afterEscape });
  await settle(1100);
  const fullAgain = await box(window, "#player-fullscreen");
  click(window, fullAgain!.x, fullAgain!.y);
  const third = await until(async () => isFull() && (await layout()).full && backedAsIt(), 3000);
  const modifier = process.platform === "darwin" ? "meta" : "control";
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers: [modifier] });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "W", modifiers: [modifier] });
  const closeChordLeft = await until(async () => !isFull() && !(await layout()).full && !backingShown(), 3000);
  const afterChord = await layout();
  record("N-P04 ⌘W (Ctrl+W) leaves full screen without closing the window",
    third && closeChordLeft && !window.isDestroyed() && afterChord.open, { third, closeChordLeft, destroyed: window.isDestroyed(), ...afterChord });
  const events = await read<string[]>(window, "window.fullScreenEvents");
  record("N-P01 the video was never emptied or loaded again in or out of full screen", events.length === 0, { events });
  // The edit view, from the card's menu: full screen by its button while it plays, and Escape back.
  await settle(1100);
  click(window, (await box(window, "#player-close"))!.x, (await box(window, "#player-close"))!.y);
  await until(() => read<boolean>(window, `!document.querySelector(".player[data-open]") && document.getAnimations().every(a => a.playState !== "running")`), 3000);
  // By the page's own click: the card's menu button shows only under the pointer, and a made Enter does not press it.
  await read(window, `(() => { document.querySelector(".clip-more").click(); return true; })()`);
  await until(() => read<boolean>(window, `Boolean(document.getElementById("clip-menu-edit"))`), 3000);
  await settle(300);
  const edit = await box(window, "#clip-menu-edit");
  if (!edit) throw new Error("The card's menu has no Edit item to press.");
  click(window, edit.x, edit.y);
  await until(() => read<boolean>(window, `document.querySelectorAll("#editor[data-open] .editor-part").length === 3 && document.querySelector("#editor .pc > video").readyState >= 2`), 5000);
  await settle(400);
  await read(window, `(() => { const v = document.querySelector("#editor .pc > video"); window.editVideo = v; window.editEvents = [];
    for (const kind of ["emptied", "loadstart", "pause"]) v.addEventListener(kind, () => window.editEvents.push(kind)); return v.play().then(() => true); })()`);
  const edited = (): Promise<{ full: boolean; open: boolean; same: boolean; playing: boolean; panel: boolean; box: string; viewport: string; events: string[] }> => read(window, `(() => {
    const e = document.getElementById("editor"), s = e.querySelector(".editor-stage").getBoundingClientRect(), v = e.querySelector(".pc > video");
    return { full: e.hasAttribute("data-full-screen"), open: e.hasAttribute("data-open"), same: v === window.editVideo, playing: !v.paused,
      panel: e.querySelector(".editor-panel").getBoundingClientRect().height > 0, box: Math.round(s.width) + "x" + Math.round(s.height), viewport: innerWidth + "x" + innerHeight, events: window.editEvents }; })()`);
  const editButton = await box(window, "#editor-fullscreen"), editWindowed = window.getBounds();
  click(window, editButton!.x, editButton!.y);
  const editEntered = await until(async () => isFull() && (await edited()).full && backedAsIt(), 3000);
  const editFull = await edited();
  move(window, display.width / 2, display.height - 40);
  await settle(250);
  await shot(window, "editor-fullscreen-playing.png");
  press(window, "Escape");
  const editLeft = await until(async () => !isFull() && !(await edited()).full && !backingShown(), 3000);
  const editFocused = await until(() => window.isFocused(), 3000);
  const editAfter = await edited();
  await shot(window, "editor-after-fullscreen.png");
  record("N-P06 the edit view's preview covers the display, the same video playing on and the timeline out of sight; Escape puts the window and the edit view back",
    editEntered && editFull.same && editFull.playing && !editFull.panel && editFull.box === editFull.viewport
      && editLeft && editFocused && editAfter.open && editAfter.panel && editAfter.same && editAfter.playing && editAfter.events.length === 0
      && JSON.stringify(window.getBounds()) === JSON.stringify(editWindowed),
    { editEntered, editFull, editLeft, editFocused, editAfter, bounds: window.getBounds(), editWindowed });
  record("N-P00 the pages ran without console errors", errors.length === 0, { errors });
  // Closed while full screen, its backing shown: the backing goes with it, not just hidden (review, 2026-12-08).
  await settle(1100);
  const lastButton = await box(window, "#editor-fullscreen");
  click(window, lastButton!.x, lastButton!.y);
  const fourth = await until(async () => isFull() && (await edited()).full && backedAsIt(), 3000);
  window.close();
  const closedClean = await until(() => window.isDestroyed() && BrowserWindow.getAllWindows().length === 0, 3000);
  record("N-P05 closing the window while full screen leaves no backing window behind", fourth && closedClean, { fourth, closedClean });
  fullScreen.dispose();
  writeResults();
  return results.every(result => result.ok);
}

app.on("window-all-closed", () => undefined);
app.whenReady()
  .then(run)
  .then(ok => app.exit(ok ? 0 : 1))
  .catch(error => {
    fs.writeFileSync(path.join(outDir, "error.txt"), String(error?.stack ?? error));
    writeResults();
    app.exit(2);
  });
