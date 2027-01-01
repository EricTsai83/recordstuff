// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { flushSync } from "react-dom";
import { click, menu } from "../../testing/test-interactions";
import type { LibraryItemView, SettingsView } from "../../../shared/settings-panel";
import { normalizeRanges, type EditorChoice, type EditorView, type EditRange } from "../../../shared/editing";

/**
 * The part chosen on the timeline stays the one chosen (2027-01-01): through Undo, though main had moved the cut to the
 * recording's frames, and through a save under way. Another part was chosen in its place, and the next Delete took that.
 */
const item: LibraryItemView = { id: "a", day: "Today", title: "Talk", name: "Talk.mp4", time: "2:02 PM", duration: "0:10", size: "18 MB",
  thumbnail: "recordstuff-media://thumb/a?v=1", video: "recordstuff-media://video/a?v=1" };
const S = 90_000;
/** 30 frames a second but for a still screen just after 4 s, so 10 a second over its length: a cut at 4.1 s goes to 4.067 s. */
const frames = Array.from({ length: 301 }, (_, index) => index * (S / 30)).filter((at) => at <= 4.07 * S || at >= 4.2 * S);
const nearest = (at: number): number => frames.reduce((best, start) => (Math.abs(start - at) < Math.abs(best - at) ? start : best));
const CUT = nearest(4.1 * S);
const ready = (removed: EditRange[], revision: number): EditorView => ({ id: "a", state: "ready", timescale: S, duration: 10 * S, seconds: 10,
  frameRate: 10, removed, skipped: removed, revision, notes: [], outputSeconds: 10, exportable: true, export: { phase: "idle" } });

let editor: EditorView | undefined;
let revision = 1;
let saves = 0;
/** While set, a save waits for it. */
let hold: Promise<void> | undefined;
const view = (): SettingsView => ({ language: "en", title: "RecordStuff", hint: "", failure: "", revision: ++revision,
  tabs: [{ id: "library", label: "Recordings" }], groups: [],
  library: { folder: "~/Movies", summary: "1 recording", items: [item] }, ...(editor ? { editor } : {}) });

const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
const parts = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>(".editor-part")];
/** Each part drawn, the one chosen marked. */
const timeline = (): string[] => parts().map((part) => `${part.getAttribute("aria-pressed") === "true" ? "* " : ""}${part.getAttribute("aria-label")}`);
const key = async (value: string, init: KeyboardEventInit = {}): Promise<void> => {
  flushSync(() => { document.querySelector("#editor .editor-timeline")!.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, ...init })); });
  await turn();
};
const undo = (): Promise<void> => key("z", { metaKey: true });
const splitAt = async (seconds: number): Promise<void> => {
  document.querySelector<HTMLVideoElement>("#editor .pc video")!.currentTime = seconds;
  await key("s");
};
/** A drag across the timeline, ten seconds over a thousand pixels. */
const drag = (from: number, to: number): void => {
  const target = document.querySelector<HTMLElement>("#editor .editor-timeline")!;
  for (const [type, seconds] of [["pointerdown", from], ["pointermove", to], ["pointerup", to]] as const) {
    flushSync(() => { target.dispatchEvent(new PointerEvent(type, { clientX: seconds * 100, pointerId: 1, pointerType: "mouse", button: 0, bubbles: true })); });
  }
};
/** Runs `during` while the save `start` asks for is under way, then lets it land. */
const whileSaving = async (start: () => Promise<void>, during: () => void): Promise<void> => {
  let land = (): void => undefined;
  hold = new Promise((resolve) => { land = resolve; });
  const before = saves;
  await start();
  expect(saves).toBe(before + 1);
  during();
  hold = undefined;
  land();
  await turn();
};

beforeAll(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  HTMLElement.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 40);
  HTMLElement.prototype.setPointerCapture = () => undefined;
  const choose = async (group: string, choice: unknown): Promise<any> => {
    const edit = choice as EditorChoice;
    if (group === "recordingEdit:a" && edit.action === "open") editor = ready([], 0);
    if (group === "recordingEdit:a" && edit.action === "close") editor = undefined;
    if (group === "recordingEdit:a" && edit.action === "save") {
      saves++;
      await hold;
      editor = ready(normalizeRanges(edit.removed.map(([from, to]): EditRange => [nearest(from), nearest(to)])), edit.revision + 1);
    }
    return { view: view(), applied: true };
  };
  window.settings = { read: async () => view(), capture: async () => view(), choose, ready: async () => {}, onChanged: () => () => {} };
  await import("../settings");
});

beforeEach(async () => {
  for (let tries = 0; !document.getElementById("clip-a-more") && tries < 50; tries++) await turn();
  await menu(document.getElementById("clip-a-more")!);
  click(document.getElementById("clip-menu-edit")!);
  for (let tries = 0; parts().length !== 1 && tries < 50; tries++) await turn();
  // The player stays between views; a drag starting on the playhead would move that instead.
  document.querySelector<HTMLVideoElement>("#editor .pc video")!.currentTime = 0;
  saves = 0;
});

afterEach(async () => {
  click(document.getElementById("editor-close")!);
  for (let tries = 0; editor && tries < 50; tries++) await turn();
});

it("removes the same part again after an Undo, not the one before it", async () => {
  await splitAt(4.1);
  await key("Delete");
  expect(editor!.removed).toEqual([[CUT, 10 * S]]);
  await undo();
  expect(timeline()).toEqual(["0:00.0 to 0:04.1, kept", "* 0:04.1 to 0:10.0, kept"]);
  await key("Delete");
  expect(editor!.removed).toEqual([[CUT, 10 * S]]);
});

it("keeps the part clicked beside a cut chosen when Undo takes the cut back", async () => {
  await splitAt(4.1);
  click(parts()[0]!);
  await key("Delete");
  expect(editor!.removed).toEqual([[0, CUT]]);
  click(parts()[1]!);
  await undo();
  expect(timeline()).toEqual(["0:00.0 to 0:04.1, kept", "* 0:04.1 to 0:10.0, kept"]);
});

it("keeps the part clicked while a part's removal saves", async () => {
  await splitAt(3);
  await splitAt(6);
  await whileSaving(() => key("Delete"), () => click(parts()[0]!));
  expect(timeline()).toEqual(["* 0:00.0 to 0:03.0, kept", "0:03.0 to 0:06.0, kept", "0:06.0 to 0:10.0, removed"]);
});

it("keeps what is chosen while a dragged range's removal saves", async () => {
  await splitAt(3);
  drag(6, 8);
  await whileSaving(() => key("Delete"), () => click(parts()[0]!));
  expect(timeline()).toEqual(["* 0:00.0 to 0:03.0, kept", "0:03.0 to 0:06.0, kept", "0:06.0 to 0:08.0, removed", "0:08.0 to 0:10.0, kept"]);
});

it("removes a part once however long Delete is held", async () => {
  await splitAt(4);
  await key("Delete");
  await key("Delete", { repeat: true });
  expect(saves).toBe(1);
  expect(timeline()).toEqual(["0:00.0 to 0:04.0, kept", "* 0:04.0 to 0:10.0, removed"]);
  // Pressed again, it keeps the part.
  await key("Delete");
  expect(editor!.removed).toEqual([]);
});
