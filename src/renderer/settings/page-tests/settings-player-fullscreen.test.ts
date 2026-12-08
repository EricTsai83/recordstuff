// @vitest-environment happy-dom
import { beforeAll, expect, it, vi } from "vitest";
import type { FullScreenStep, LibraryItemView, SettingsView } from "../../../shared/settings-panel";

const item: LibraryItemView = { id: "a", day: "Today", title: "a", time: "2:02 PM", name: "a.mp4", duration: "1:23", size: "180 MB",
  thumbnail: "recordstuff-media://thumb/a?v=1", video: "recordstuff-media://video/a?v=1" };
const view: SettingsView = { language: "en", title: "RecordStuff", hint: "", failure: "", tabs: [{ id: "library", label: "Recordings" }], groups: [],
  library: { folder: "~/Movies/RecordStuff", summary: "1 recording", items: [item] } };

/** Each step main is asked for, answered by the test. */
const steps: Array<{ step: FullScreenStep; answer: (value: boolean) => void }> = [];
const fullScreen = vi.fn((step: FullScreenStep) => new Promise<boolean>(answer => { steps.push({ step, answer }); }));
let ended: () => void = () => {};
let menuExit: () => void = () => {};
const pause = vi.fn();

beforeAll(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  HTMLMediaElement.prototype.play = async function (this: HTMLMediaElement) { this.dispatchEvent(new Event("play", { bubbles: true })); };
  HTMLMediaElement.prototype.pause = pause;
  window.settings = { read: async () => view, capture: async () => view, choose: vi.fn(), ready: async () => {}, onChanged: () => () => {},
    onHidden: () => () => {}, fullScreen, onFullScreenEnded: (callback) => { ended = callback; return () => {}; }, onFullScreenExit: (callback) => { menuExit = callback; return () => {}; } };
  await import("../settings");
  await vi.waitFor(() => expect(document.querySelectorAll(".clip")).toHaveLength(1));
});

const player = (): HTMLElement => document.querySelector<HTMLElement>(".player")!;
const last = (): { step: FullScreenStep; answer: (value: boolean) => void } => steps[steps.length - 1]!;
const press = (key: string): void => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); };
/** The window takes its new size, as it does once main has made it full screen or windowed. */
const resized = (width: number, height: number): void => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
  window.dispatchEvent(new Event("resize"));
};

it("plays the same video full screen and back, never pausing or loading it again (issue #88)", async () => {
  document.getElementById("clip-a-open")!.click();
  const video = document.querySelector<HTMLVideoElement>(".player video")!;
  const source = video.getAttribute("src");
  pause.mockClear();

  document.getElementById("player-fullscreen")!.click();
  await vi.waitFor(() => expect(last().step).toBe("enter"));
  // The page lays out full screen before main makes the window so, so its first frame at the new size is the right one.
  expect(player().hasAttribute("data-full-screen")).toBe(true);
  last().answer(true);
  await vi.waitFor(() => expect(player().hasAttribute("data-full-screen")).toBe(true));
  expect(document.documentElement.dataset.fullScreen).toBe("player");
  expect(document.getElementById("player-fullscreen")!.getAttribute("aria-label")).toBe("Exit full screen");
  expect(document.getElementById("player-close")).toBeNull();
  resized(1920, 1080);
  await vi.waitFor(() => expect(last().step).toBe("drawn"));

  // Escape leaves full screen; the player stays open.
  press("Escape");
  await vi.waitFor(() => expect(last().step).toBe("leave"));
  expect(player().hasAttribute("data-full-screen")).toBe(true);
  last().answer(true);
  await vi.waitFor(() => expect(player().hasAttribute("data-full-screen")).toBe(false));
  expect(document.documentElement.dataset.fullScreen).toBeUndefined();
  resized(1024, 768);
  await vi.waitFor(() => expect(last().step).toBe("drawn"));
  expect(player().hasAttribute("data-open")).toBe(true);
  expect(document.getElementById("player-close")).not.toBeNull();

  expect(pause).not.toHaveBeenCalled();
  expect(video.getAttribute("src")).toBe(source);
  expect(document.querySelector(".player video")).toBe(video);
});

it("stays windowed when main refuses, and lays out windowed when main ends full screen itself", async () => {
  await new Promise(resolve => setTimeout(resolve, 1100));
  steps.length = 0;
  document.getElementById("player-fullscreen")!.click();
  await vi.waitFor(() => expect(last().step).toBe("enter"));
  last().answer(false);
  await vi.waitFor(() => expect(player().hasAttribute("data-full-screen")).toBe(false));
  expect(steps.map(entry => entry.step)).toEqual(["enter"]);

  document.getElementById("player-fullscreen")!.click();
  await vi.waitFor(() => expect(steps).toHaveLength(2));
  last().answer(true);
  await vi.waitFor(() => expect(player().hasAttribute("data-full-screen")).toBe(true));
  ended();
  await vi.waitFor(() => expect(player().hasAttribute("data-full-screen")).toBe(false));
  expect(document.documentElement.dataset.fullScreen).toBeUndefined();
});

/** Waits out the second after a full screen's end in which Escape closes nothing. */
const settled = (): Promise<unknown> => new Promise(resolve => setTimeout(resolve, 1100));
const isFull = (): boolean => player().hasAttribute("data-full-screen");
/** Main answers each step at once, and the window takes its new size. */
async function answerAll(): Promise<void> {
  for (const entry of steps.splice(0)) entry.answer(true);
  await new Promise(resolve => setTimeout(resolve, 0));
}

it("goes in once for a held F, and ⌘W leaves full screen without closing the window (review, 2026-12-08)", async () => {
  await settled();
  steps.length = 0;
  const video = document.querySelector<HTMLVideoElement>(".player video")!;
  video.focus();
  video.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true, cancelable: true }));
  for (let i = 0; i < 5; i++) video.dispatchEvent(new KeyboardEvent("keydown", { key: "f", repeat: true, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(steps.map(entry => entry.step)).toEqual(["enter"]));
  await answerAll();
  await vi.waitFor(() => expect(isFull()).toBe(true));
  for (let i = 0; i < 5; i++) video.dispatchEvent(new KeyboardEvent("keydown", { key: "f", repeat: true, bubbles: true, cancelable: true }));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(isFull()).toBe(true);
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "w", metaKey: true, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(steps.map(entry => entry.step)).toContain("leave"));
  await answerAll();
  await vi.waitFor(() => expect(isFull()).toBe(false));
  expect(close).not.toHaveBeenCalled();
  expect(player().hasAttribute("data-open")).toBe(true);
  // The held chord's repeats, after it has left, close nothing either.
  for (let i = 0; i < 3; i++) document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "w", metaKey: true, repeat: true, bubbles: true, cancelable: true }));
  expect(close).not.toHaveBeenCalled();
  close.mockRestore();
});

it("F pressed again before the last step's drawn waits for it, then goes in once (review, 2026-12-08)", async () => {
  await settled();
  steps.length = 0;
  document.getElementById("player-fullscreen")!.click();
  await vi.waitFor(() => expect(last().step).toBe("enter"));
  await answerAll();
  resized(1920, 1080);
  await vi.waitFor(() => expect(steps.map(entry => entry.step)).toEqual(["drawn"]));
  steps.length = 0;
  // View → Toggle Full Screen leaves as Escape would.
  menuExit();
  await vi.waitFor(() => expect(last().step).toBe("leave"));
  await answerAll();
  await vi.waitFor(() => expect(isFull()).toBe(false));
  // The leave's drawn is still owed: two quick presses now.
  document.getElementById("player-fullscreen")!.click();
  document.getElementById("player-fullscreen")!.click();
  resized(1024, 768);
  await vi.waitFor(() => expect(steps.map(entry => entry.step)).toEqual(["drawn", "enter"]));
  // Out again, for the cases after this one.
  await answerAll();
  await vi.waitFor(() => expect(isFull()).toBe(true));
  resized(1920, 1080);
  await vi.waitFor(() => expect(steps.map(entry => entry.step)).toEqual(["drawn"]));
  steps.length = 0;
  menuExit();
  await vi.waitFor(() => expect(last().step).toBe("leave"));
  await answerAll();
  resized(1024, 768);
  await vi.waitFor(() => expect(steps.map(entry => entry.step)).toEqual(["drawn"]));
});

it("Escape on the way in goes straight back once main answers, laid out windowed once the window is", async () => {
  await settled();
  steps.length = 0;
  document.getElementById("player-fullscreen")!.click();
  await vi.waitFor(() => expect(last().step).toBe("enter"));
  press("Escape");
  const layouts: boolean[] = [];
  const watch = new MutationObserver(() => layouts.push(isFull()));
  watch.observe(player(), { attributes: true, attributeFilter: ["data-full-screen"] });
  last().answer(true);
  await vi.waitFor(() => expect(last().step).toBe("leave"));
  last().answer(true);
  resized(1024, 700);
  await vi.waitFor(() => expect(last().step).toBe("drawn"));
  watch.disconnect();
  // Full screen until the window was back, then windowed, once.
  expect(layouts).toEqual([false]);
  expect(player().hasAttribute("data-open")).toBe(true);
  // The entry's own drawn was never sent: only the leave's.
  expect(steps.map(entry => entry.step)).toEqual(["enter", "leave", "drawn"]);
});

it("a player closed while full screen closes once the window is back (review, 2026-12-08)", async () => {
  await settled();
  steps.length = 0;
  const { closePlayer } = await import("../settings-controller");
  document.getElementById("player-fullscreen")!.click();
  await vi.waitFor(() => expect(last().step).toBe("enter"));
  await answerAll();
  await vi.waitFor(() => expect(isFull()).toBe(true));
  closePlayer();
  await vi.waitFor(() => expect(last().step).toBe("leave"));
  // Still open, still full screen, until main has the window back.
  expect([player().hasAttribute("data-open"), isFull()]).toEqual([true, true]);
  last().answer(true);
  await vi.waitFor(() => expect(document.querySelector(".player[data-open]")).toBeNull());
  expect(document.documentElement.dataset.fullScreen).toBeUndefined();
});

it("leaving waits for the window's own size, not a stale frame passing through (review, 2026-12-08)", async () => {
  await settled();
  steps.length = 0;
  resized(1024, 768);
  document.getElementById("clip-a-open")!.click();
  await vi.waitFor(() => expect(document.querySelector(".player[data-open]")).not.toBeNull());
  document.getElementById("player-fullscreen")!.click();
  await vi.waitFor(() => expect(last().step).toBe("enter"));
  await answerAll();
  resized(1920, 1080);
  await vi.waitFor(() => expect(steps.map(entry => entry.step)).toEqual(["drawn"]));
  steps.length = 0;
  menuExit();
  await vi.waitFor(() => expect(last().step).toBe("leave"));
  await answerAll();
  // A size passing through before the window is back where it was.
  resized(800, 600);
  await new Promise(resolve => setTimeout(resolve, 120));
  expect(steps).toEqual([]);
  resized(1024, 768);
  await vi.waitFor(() => expect(steps.map(entry => entry.step)).toEqual(["drawn"]));
});
