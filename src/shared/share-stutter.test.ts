import { expect, it } from "vitest";
import { SHARE_STUTTER_FRAME_MS, isShareStutter, pageWorkOf, shareStutterLine, shareStutterOf } from "./share-stutter";

const morph = { opening: true, durationMs: 465.4, nth: 1, sincePageMs: 42_300 };

it("reports a morph only when a frame took the stutter's length or longer", () => {
  expect(shareStutterOf([[16, 16], [33, 17], [50, 17]], 0, morph)).toBeUndefined();
  expect(shareStutterOf([], 0, morph)).toBeUndefined();
  expect(shareStutterOf([[16, 16], [16 + SHARE_STUTTER_FRAME_MS, SHARE_STUTTER_FRAME_MS]], 0, morph)).toBeDefined();
});

it("keeps the four longest frames, longest first, in whole milliseconds", () => {
  const frames: Array<[number, number]> = [[33.2, 33.2], [233.4, 200.2], [249.6, 16.2], [415.8, 166.2], [432, 16.2], [450, 18], [465, 15]];
  const report = shareStutterOf(frames, 3.4, morph)!;
  expect(report).toEqual({ opening: true, durationMs: 465, frames: 7, pageWorkMs: 3, nth: 1, sincePageMs: 42_300,
    longest: [{ atMs: 233, ms: 200 }, { atMs: 416, ms: 166 }, { atMs: 33, ms: 33 }, { atMs: 450, ms: 18 }] });
  expect(isShareStutter(report)).toBe(true);
});

it("accepts only a report shaped as the page sends one", () => {
  const report = shareStutterOf([[200, 200]], 0, morph)!;
  for (const bad of [null, 1, { ...report, opening: "yes" }, { ...report, nth: 1.5 }, { ...report, frames: -1 },
    { ...report, longest: Array(5).fill({ atMs: 1, ms: 1 }) }, { ...report, longest: [{ atMs: 1, ms: 1, more: 1 }] },
    { ...report, pageWorkMs: Infinity }, { ...report, note: "x" }]) {
    expect(isShareStutter(bad)).toBe(false);
  }
});

it("writes what tells the page's work from a wait elsewhere into one line", () => {
  const report = shareStutterOf([[33, 33], [233, 200], [415, 166]], 3, morph)!;
  expect(shareStutterLine(report, { upMs: 50_400, preparing: false, mainLongestMs: 4.2 })).toBe(
    "share: the opening stuttered: longest frames 200 ms at 233 ms, 166 ms at 415 ms, 33 ms at 33 ms; 3 frames in 465 ms; "
    + "the page's own work in its slow frames 3 ms; main longest delay 4 ms; opening 1 since the page loaded 42 s ago; "
    + "app up 50 s; versions idle");
  expect(shareStutterLine({ ...report, opening: false }, { upMs: 1000, preparing: true })).toContain("the closing stuttered");
  expect(shareStutterLine({ ...report, opening: false }, { upMs: 1000, preparing: true })).toContain("main not measured; ");
});

it("counts the page's work in long frames once: a script in the rendering is part of it (2026-12-08, the desktop round)", () => {
  // A 200 ms animation frame callback: listed as a script and inside the rendering, as Chromium reports it.
  const stalled = { startTime: 100, duration: 230, renderStart: 120, scripts: [{ startTime: 125, duration: 200 }] };
  // A task's 60 ms script before the rendering, then 10 ms of rendering.
  const busy = { startTime: 400, duration: 70, renderStart: 460, scripts: [{ startTime: 400, duration: 60 }] };
  const before = { startTime: 0, duration: 60, renderStart: 50, scripts: [{ startTime: 0, duration: 50 }] };
  expect(pageWorkOf([stalled, busy, before], 90)).toBe(210 + 70);
  expect(pageWorkOf([{ startTime: 0, duration: 80, scripts: [{ startTime: 0, duration: 80 }] }], 0)).toBe(80);
});
