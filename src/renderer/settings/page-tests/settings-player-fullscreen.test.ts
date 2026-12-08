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
const pause = vi.fn();

beforeAll(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  HTMLMediaElement.prototype.play = async function (this: HTMLMediaElement) { this.dispatchEvent(new Event("play", { bubbles: true })); };
  HTMLMediaElement.prototype.pause = pause;
  window.settings = { read: async () => view, capture: async () => view, choose: vi.fn(), ready: async () => {}, onChanged: () => () => {},
    onHidden: () => () => {}, fullScreen, onFullScreenEnded: (callback) => { ended = callback; return () => {}; } };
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
  // Until main has covered the display and made the window full screen, the page stays as it was.
  expect(player().hasAttribute("data-full-screen")).toBe(false);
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
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(player().hasAttribute("data-full-screen")).toBe(false);
  expect(steps.map(entry => entry.step)).toEqual(["enter"]);

  document.getElementById("player-fullscreen")!.click();
  await vi.waitFor(() => expect(steps).toHaveLength(2));
  last().answer(true);
  await vi.waitFor(() => expect(player().hasAttribute("data-full-screen")).toBe(true));
  ended();
  await vi.waitFor(() => expect(player().hasAttribute("data-full-screen")).toBe(false));
  expect(document.documentElement.dataset.fullScreen).toBeUndefined();
});
