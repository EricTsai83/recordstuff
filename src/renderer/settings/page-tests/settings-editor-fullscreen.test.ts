// @vitest-environment happy-dom
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { click, menu } from "../../testing/test-interactions";
import type { FullScreenStep, LibraryItemView, SettingsView } from "../../../shared/settings-panel";
import type { EditorChoice, EditorView } from "../../../shared/editing";

/** The edit view's full screen (issue #88): its own preview fills the display, by the player's machine (full-screen.ts). */
const item: LibraryItemView = { id: "a", day: "Today", title: "Talk", name: "Talk.mp4", time: "2:02 PM", duration: "0:10", size: "18 MB",
  thumbnail: "recordstuff-media://thumb/a?v=1", video: "recordstuff-media://video/a?v=1" };
const ready = (overrides: Partial<EditorView> = {}): EditorView => ({
  id: "a", state: "ready", timescale: 90_000, duration: 900_000, seconds: 10, frameRate: 30, removed: [], skipped: [], revision: 0, notes: [],
  outputSeconds: 10, exportable: false, export: { phase: "idle" }, ...overrides,
});
let revision = 1;
let editor: EditorView | undefined;
/** What an edit opens with, and what a save waits for before main answers it. */
let opened: Partial<EditorView> = {};
let saving: Promise<void> | undefined;
const view = (): SettingsView => ({ language: "en", title: "RecordStuff", hint: "", failure: "", revision: ++revision,
  tabs: [{ id: "library", label: "Recordings" }], groups: [], library: { folder: "~/Movies", summary: "1 recording", items: [item] }, ...(editor ? { editor } : {}) });
const choices: EditorChoice[] = [];
const steps: FullScreenStep[] = [];
/** Main's answer to each step; the window takes its size with it. */
let answer: (step: FullScreenStep) => Promise<boolean> | boolean = () => true;
const pause = vi.fn();
const load = vi.fn();

const resized = (width: number, height: number): void => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
  window.dispatchEvent(new Event("resize"));
};
const dialog = (): HTMLElement => document.getElementById("editor")!;
const video = (): HTMLVideoElement => document.querySelector<HTMLVideoElement>("#editor .pc > video")!;
const isFull = (): boolean => dialog().hasAttribute("data-full-screen");
const press = (key: string, options: KeyboardEventInit = {}, target: Element = document.activeElement!): void => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
};
const settled = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 1100));
async function enter(): Promise<void> {
  steps.length = 0;
  click(document.getElementById("editor-fullscreen")!);
  await vi.waitFor(() => expect(steps).toEqual(["enter", "drawn"]));
  expect(isFull()).toBe(true);
}

beforeAll(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  HTMLMediaElement.prototype.pause = pause;
  HTMLMediaElement.prototype.load = load;
  const choose = vi.fn(async (group: string, choice: unknown): Promise<any> => {
    if (group === "recordingEdit:a") {
      const edit = choice as EditorChoice;
      choices.push(edit);
      if (edit.action === "open") editor = ready(opened);
      if (edit.action === "save") await saving;
      if (edit.action === "save") editor = ready({ removed: edit.removed, skipped: edit.removed, revision: edit.revision + 1 });
      if (edit.action === "close") editor = undefined;
    }
    return { view: view(), applied: true };
  });
  const fullScreen = vi.fn(async (step: FullScreenStep) => {
    steps.push(step);
    const done = await answer(step);
    if (done && step !== "drawn") setTimeout(() => (step === "enter" ? resized(1920, 1080) : resized(1024, 768)), 0);
    return done;
  });
  window.settings = { read: async () => view(), capture: async () => view(), choose, ready: async () => {}, onChanged: () => () => {}, fullScreen };
  await import("../settings");
  await vi.waitFor(() => expect(document.querySelectorAll(".clip")).toHaveLength(1));
});
beforeEach(async () => {
  answer = () => true;
  resized(1024, 768);
  if (!editor) {
    await menu(document.getElementById("clip-a-more")!);
    click(document.getElementById("clip-menu-edit")!);
  }
  await vi.waitFor(() => expect(document.querySelectorAll(".editor-part").length).toBeGreaterThan(0));
  await settled();
  choices.length = 0;
});

it("plays the same preview full screen and back, never pausing it or loading it again, with the player's controls and one way back", async () => {
  const before = video(), source = before.getAttribute("src");
  pause.mockClear(); load.mockClear();
  await enter();
  expect(document.documentElement.dataset.fullScreen).toBe("editor");
  // The recordings player is not open and is not laid out full screen with it.
  expect(document.querySelector(".player[data-full-screen]")).toBeNull();
  expect(document.getElementById("editor-fullscreen")!.getAttribute("aria-label")).toBe("Exit full screen");
  expect([document.getElementById("editor-enlarge"), document.getElementById("editor-close")]).toEqual([null, null]);
  expect(document.querySelector<HTMLElement>("#editor .pc-bottom")!.hidden).toBe(false);
  expect(document.querySelector("#editor .pc-title")!.textContent).toBe("Talk");
  expect(document.activeElement).toBe(video());
  steps.length = 0;
  click(document.getElementById("editor-fullscreen")!);
  await vi.waitFor(() => expect(steps).toEqual(["leave", "drawn"]));
  expect([isFull(), dialog().hasAttribute("data-open"), document.documentElement.dataset.fullScreen]).toEqual([false, true, undefined]);
  expect(document.getElementById("editor-close")).not.toBeNull();
  expect(video()).toBe(before);
  expect(video().getAttribute("src")).toBe(source);
  expect([pause.mock.calls.length, load.mock.calls.length]).toEqual([0, 0]);
});

it("only plays full screen: the edit's keys change nothing, and Escape leaves it with the selection kept", async () => {
  video().currentTime = 3;
  press("s", { code: "KeyS" }, document.querySelector(".editor-timeline")!);
  await vi.waitFor(() => expect(document.querySelectorAll(".editor-part")).toHaveLength(2));
  click(document.querySelectorAll<HTMLElement>(".editor-part")[1]!);
  const chosen = (): number => document.querySelectorAll('.editor-part[aria-pressed="true"]').length;
  await vi.waitFor(() => expect(chosen()).toBe(1));
  await enter();
  for (const target of [video(), document.querySelector(".editor-timeline")!]) {
    for (const key of ["s", "t", "c", "v", "Delete"]) press(key, { code: key.length === 1 ? `Key${key.toUpperCase()}` : key }, target);
    press("z", { code: "KeyZ", metaKey: true }, target);
  }
  expect([choices.length, document.querySelectorAll(".editor-part").length, dialog().hasAttribute("data-enlarged")]).toEqual([0, 2, false]);
  press("Escape", {}, video());
  await vi.waitFor(() => expect(isFull()).toBe(false));
  expect([chosen(), dialog().hasAttribute("data-open")]).toEqual([1, true]);
});

it("a held F from the timeline goes in once, and ⌘W comes back without closing the window", async () => {
  steps.length = 0;
  const timeline = document.querySelector(".editor-timeline")!;
  press("f", { code: "KeyF" }, timeline);
  for (let i = 0; i < 5; i++) press("f", { code: "KeyF", repeat: true }, timeline);
  await vi.waitFor(() => expect(steps).toEqual(["enter", "drawn"]));
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  press("w", { metaKey: true }, document.body);
  await vi.waitFor(() => expect(isFull()).toBe(false));
  expect([close.mock.calls.length, dialog().hasAttribute("data-open")]).toEqual([0, true]);
  close.mockRestore();
});

it("a picture skimmed to gives way to the playhead, which the pointer leaving the timeline later does not pull back", async () => {
  const model = await import("../settings-controller");
  video().currentTime = 2;
  model.toggleSkimming();
  model.skimTo(630_000);
  expect(video().currentTime).toBe(7);
  await enter();
  expect(video().currentTime).toBe(2);
  // It plays on; the timeline under the pointer, out of sight, hears it leave only now.
  video().currentTime = 5;
  model.endSkim();
  expect(video().currentTime).toBe(5);
  model.toggleSkimming();
  press("Escape", {}, video());
  await vi.waitFor(() => expect(isFull()).toBe(false));
});

it("stays windowed when main refuses", async () => {
  answer = () => false;
  steps.length = 0;
  click(document.getElementById("editor-fullscreen")!);
  await vi.waitFor(() => expect(steps).toEqual(["enter"]));
  await vi.waitFor(() => expect(isFull()).toBe(false));
  expect(dialog().hasAttribute("data-open")).toBe(true);
});

it("closed while full screen, it closes once the window is back, and says so to whoever waits", async () => {
  await enter();
  let back!: () => void;
  answer = (step) => step === "leave" ? new Promise<boolean>((resolve) => { back = () => resolve(true); }) : true;
  const { closeEditor } = await import("../settings-controller");
  let closed = false;
  const closing = closeEditor().then(() => { closed = true; });
  await vi.waitFor(() => expect(steps.at(-1)).toBe("leave"));
  expect([closed, isFull(), dialog().hasAttribute("data-open"), choices.length]).toEqual([false, true, true, 0]);
  back();
  await closing;
  await vi.waitFor(() => expect(choices.map((choice) => choice.action)).toEqual(["close"]));
  expect(document.documentElement.dataset.fullScreen).toBeUndefined();
  expect(document.querySelector("#editor[data-open]")).toBeNull();
});

it("does not go full screen while it waits for a change to save before it closes", async () => {
  let save!: () => void;
  saving = new Promise((resolve) => { save = resolve; });
  steps.length = 0;
  video().currentTime = 3;
  press("s", { code: "KeyS" }, document.querySelector(".editor-timeline")!);
  await vi.waitFor(() => expect(document.querySelectorAll(".editor-part")).toHaveLength(2));
  click(document.querySelectorAll<HTMLElement>(".editor-part")[1]!);
  press("Delete", { code: "Delete" }, document.querySelector(".editor-timeline")!);
  await vi.waitFor(() => expect(choices.map((choice) => choice.action)).toContain("save"));
  click(document.getElementById("editor-close")!);
  press("f", { code: "KeyF" }, document.querySelector(".editor-timeline")!);
  save();
  saving = undefined;
  await vi.waitFor(() => expect(document.querySelector("#editor[data-open]")).toBeNull());
  expect([steps, document.documentElement.dataset.fullScreen]).toEqual([[], undefined]);
});

it("closes Overall volume, which stays open over the edit view, as full screen begins, and the first Escape leaves it", async () => {
  const { closeEditor } = await import("../settings-controller");
  await closeEditor();
  const scene = { volumes: { system: 100, microphone: 80 } };
  opened = { editable: { sounds: ["system", "microphone"], scene, recorded: scene, preview: {} } };
  await menu(document.getElementById("clip-a-more")!);
  click(document.getElementById("clip-menu-edit")!);
  await vi.waitFor(() => expect(document.getElementById("editor-mix")).not.toBeNull());
  click(document.getElementById("editor-mix")!);
  await vi.waitFor(() => expect(document.querySelector("#editor-mix-popup[data-open]")).not.toBeNull());
  video().focus();
  steps.length = 0;
  press("f", { code: "KeyF" }, video());
  await vi.waitFor(() => expect(steps).toEqual(["enter", "drawn"]));
  await vi.waitFor(() => expect(document.querySelector("#editor-mix-popup[data-open]")).toBeNull());
  expect(document.activeElement).toBe(video());
  press("Escape", {}, video());
  await vi.waitFor(() => expect(isFull()).toBe(false));
  expect(dialog().hasAttribute("data-open")).toBe(true);
});
