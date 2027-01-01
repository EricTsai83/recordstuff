import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WindowInfo } from "../../shared/display";
import { StudioPreview, type StudioPreviewDeps } from "./studio-preview";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const WINDOW = { id: 5, pid: 50, app: { id: "com.app", name: "App" }, title: "Doc", frame: { x: 0, y: 0, width: 10, height: 10 } } as unknown as WindowInfo;

function setup() {
  const recorder = {
    state: { type: "idle" } as StudioPreviewDeps["recorder"]["state"],
    preview: undefined as { sessionId: string; live: boolean } | undefined,
    previewSessionId: undefined as string | undefined,
    startPreview: vi.fn((_window?: unknown) => { recorder.preview = { sessionId: "p", live: false }; recorder.previewSessionId = "p"; return true; }),
    stopPreview: vi.fn(() => { recorder.preview = undefined; recorder.previewSessionId = undefined; }),
  };
  let found!: (resolved: unknown) => void;
  const sources = { display: { kind: "primary" }, source: { kind: "display" } as { kind: string } | undefined, chosenWindow: undefined as { id: number; pid: number } | undefined,
    resolve: vi.fn(() => new Promise((resolve) => { found = resolve; })) };
  const settings = { quality: { frameRate: 60 }, outputDir: "/Movies" };
  const studio = new StudioPreview({ recorder, sources, settings, editable: { next: () => false }, strips: () => null,
    sessionWindow: (window: WindowInfo) => ({ id: window.id }), log: () => undefined } as unknown as StudioPreviewDeps);
  studio.setOpen(true);
  return { studio, recorder, sources, settings, find: async (resolved: unknown) => { found(resolved); await vi.advanceTimersByTimeAsync(0); } };
}

describe("starting a Live preview", () => {
  it("starts a display at once, and nothing while no source is chosen", () => {
    const { studio, recorder, sources } = setup();
    sources.source = undefined;
    expect([studio.start(), recorder.startPreview.mock.calls.length]).toEqual([false, 0]);
    sources.source = { kind: "display" };
    expect([studio.start(), recorder.startPreview.mock.calls]).toEqual([true, [[]]]);
  });

  it("starts a window once it is found, unless the Studio closed meanwhile", async () => {
    for (const open of [true, false]) {
      const { studio, recorder, sources, find } = setup();
      sources.source = { kind: "window" };
      studio.start();
      studio.setOpen(open);
      await find({ kind: "window", window: WINDOW });
      expect(recorder.startPreview.mock.calls).toEqual(open ? [[{ id: 5 }]] : []);
    }
  });

  it("asks again when another window was chosen while the first was found", async () => {
    const { studio, recorder, sources, find } = setup();
    sources.source = { kind: "window" };
    sources.chosenWindow = { id: 4, pid: 40 };
    studio.start();
    sources.chosenWindow = { id: 5, pid: 50 };
    await find({ kind: "window", window: { ...WINDOW, id: 4 } });
    expect([recorder.startPreview.mock.calls.length, sources.resolve.mock.calls.length]).toEqual([0, 2]);
    await find({ kind: "window", window: WINDOW });
    expect(recorder.startPreview.mock.calls).toEqual([[{ id: 5 }]]);
  });
});

describe("following the settings", () => {
  it("prepares the preview again only when something it was prepared with changed, and only while the Studio is open", () => {
    const { studio, recorder, settings } = setup();
    studio.start();
    studio.follow();
    studio.follow();
    vi.runAllTimers();
    expect([recorder.startPreview.mock.calls.length, recorder.stopPreview.mock.calls.length]).toEqual([1, 0]);
    settings.outputDir = "/Elsewhere";
    studio.follow();
    // The old one's end is told before the next one begins.
    expect([recorder.startPreview.mock.calls.length, recorder.stopPreview.mock.calls.length]).toEqual([1, 1]);
    vi.runAllTimers();
    expect([recorder.startPreview.mock.calls.length, recorder.stopPreview.mock.calls.length]).toEqual([2, 1]);
    studio.follow();
    settings.outputDir = "/Movies";
    studio.follow();
    studio.setOpen(false);
    vi.runAllTimers();
    expect(recorder.startPreview).toHaveBeenCalledTimes(2);
  });

  it("lets the preview go as the Studio closes", () => {
    const { studio, recorder } = setup();
    studio.start();
    studio.setOpen(false);
    expect([recorder.stopPreview.mock.calls.length, recorder.preview, studio.open]).toEqual([1, undefined, false]);
  });
});

it("says why a preview could not start until the next one begins", () => {
  const { studio } = setup();
  studio.reported({ code: "permission_denied" });
  studio.reported(undefined);
  expect(studio.context()).toEqual({ showing: false, previewFailure: "permission_denied" });
  studio.start();
  studio.reported(undefined);
  expect(studio.context()).toEqual({ preview: { live: false }, showing: true });
});

it("hides one recording's picture, never a preview's, and shows the next recording's again", () => {
  const { studio, recorder } = setup();
  studio.start();
  studio.showPicture(false);
  expect(studio.pictureHidden).toBe(false);
  recorder.preview = undefined;
  studio.showPicture(false);
  expect(studio.context()).toEqual({ showing: false, pictureHidden: true });
  recorder.previewSessionId = "next";
  expect(studio.context()).toEqual({ showing: true });
});
