import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import { startWorkflow } from "../src/scripts/workflow.ts";

function setup(ready = true, observeImmediately = true, frameTop = 0) {
  const window = new Window();
  const document = window.document;
  document.body.innerHTML = `<div data-workflow><div role="group">
    <button data-chapter="0"><span data-chapter-progress></span></button><button data-chapter="1"><span data-chapter-progress></span></button></div>
    <span data-stage-status></span>
    <div class="workflow-stage"><div data-chapter-panel><div data-scene-frame></div></div><div data-chapter-panel><video data-edit-video></video></div>
    <button data-toggle><span data-pause-icon></span><span data-play-icon></span></button></div></div>`;
  let frame: FrameRequestCallback = () => {};
  let visibility: (entries: unknown[]) => void = () => {};
  Object.assign(globalThis, { document, HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (callback: FrameRequestCallback) => { frame = callback; return 1; },
    IntersectionObserver: class {
      callback: (entries: unknown[]) => void;
      constructor(callback: (entries: unknown[]) => void) { this.callback = callback; visibility = callback; }
      observe() { if (observeImmediately) this.callback([{ isIntersecting: true }]); }
    },
  });
  const root = document.querySelector("[data-workflow]")!;
  root.getBoundingClientRect = () => new window.DOMRect(0, 0, 156, 500);
  // The clock follows the frame, not the whole walkthrough: frameTop places the frame in the 768 px test window.
  (document.querySelector(".workflow-stage") as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => new window.DOMRect(0, frameTop, 156, 400);
  const video = document.querySelector("video")!;
  Object.defineProperties(video, { readyState: { value: ready ? 2 : 0 }, duration: { value: 10 } });
  video.play = async () => {};
  video.pause = () => {};
  Object.assign(document.querySelector("[data-scene-frame]")!, { getAnimations: () => [] });
  startWorkflow(root as unknown as HTMLElement);
  const chapters = [...root.querySelectorAll("[data-chapter]")] as import("happy-dom").HTMLButtonElement[];
  const toggle = root.querySelector("[data-toggle]") as import("happy-dom").HTMLButtonElement;
  const key = (value: string) => root.querySelector('[role="group"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: value, bubbles: true }));
  const fill = (i: number) => Number(/scaleX\(([\d.e-]+)\)/.exec((root.querySelectorAll("[data-chapter-progress]")[i] as import("happy-dom").HTMLElement).style.transform)?.[1] ?? NaN);
  return { window, root, video, chapters, toggle, key, frame: (now: number) => frame(now),
    visible: (isIntersecting: boolean, intersectionRatio?: number) => visibility([{ isIntersecting, intersectionRatio }]),
    stage: () => ["Record", "Trim"][chapters.findIndex(c => c.getAttribute("aria-current") === "step")],
    playing: () => root.getAttribute("data-playing"),
    icons: () => ({ play: !root.querySelector("[data-play-icon]")!.hasAttribute("hidden"), pause: !root.querySelector("[data-pause-icon]")!.hasAttribute("hidden") }),
    fill };
}

test("chapters and the keyboard choose a chapter without wrapping; automatic completion still loops", async () => {
  const s = setup();
  try {
    assert.equal(s.stage(), "Record");
    s.key("ArrowLeft"); assert.equal(s.stage(), "Record");
    s.chapters[1].click(); await Promise.resolve();
    assert.equal(s.stage(), "Trim");
    assert.equal(s.chapters[0].hasAttribute("aria-current"), false);
    s.key("ArrowRight"); assert.equal(s.stage(), "Trim");
    s.chapters[0].click(); assert.equal(s.stage(), "Record");
    s.toggle.dispatchEvent(new s.window.KeyboardEvent("keydown", { key: "End", bubbles: true })); await Promise.resolve();
    assert.equal(s.stage(), "Trim");
    assert.equal(s.window.document.activeElement, s.chapters[1]);
    // A user navigating with the keyboard cannot wrap, but the media timeline can.
    s.video.dispatchEvent(new s.window.Event("ended"));
    assert.equal(s.stage(), "Record");
  } finally { await s.window.happyDOM.close(); }
});

test("each chapter's line fills with its own clock: the recording animation, then the editing video", async () => {
  const s = setup();
  try {
    assert.equal(s.fill(0), 0); assert.equal(s.fill(1), 0);
    s.frame(100); s.frame(200);
    assert.ok(s.fill(0) > 0 && s.fill(0) < 1);
    assert.equal(s.fill(1), 0);
    s.chapters[1].click(); await Promise.resolve();
    assert.equal(s.fill(0), 1);
    s.video.currentTime = 5; s.frame(300);
    assert.equal(s.fill(1), 0.5);
    s.video.currentTime = 10; s.frame(400);
    assert.equal(s.fill(1), 1);
    s.chapters[0].click();
    assert.equal(s.fill(0), 0); assert.equal(s.fill(1), 0);
  } finally { await s.window.happyDOM.close(); }
});

test("a chapter still loading ignores further chapter requests until the visible stage changes", async () => {
  const s = setup(false);
  try {
    s.chapters[1].click();
    assert.equal(s.root.getAttribute("aria-busy"), "true");
    s.chapters[0].click(); s.key("Home"); assert.equal(s.stage(), "Record");
    s.video.dispatchEvent(new s.window.Event("loadeddata")); await Promise.resolve();
    assert.equal(s.stage(), "Trim");
    assert.equal(s.root.getAttribute("aria-busy"), "false");
  } finally { await s.window.happyDOM.close(); }
});

test("the playback state, icon and action name update immediately when toggled", async () => {
  const s = setup();
  try {
    assert.equal(s.playing(), "true");
    assert.deepEqual(s.icons(), { play: false, pause: true });
    assert.equal(s.toggle.getAttribute("aria-label"), "Pause demo");
    s.toggle.click();
    assert.equal(s.playing(), "false");
    assert.deepEqual(s.icons(), { play: true, pause: false });
    assert.equal(s.toggle.getAttribute("aria-label"), "Play demo");
    assert.equal(s.stage(), "Record");
    s.toggle.click(); assert.equal(s.playing(), "true");
  } finally { await s.window.happyDOM.close(); }
});

test("clicking or focusing the demo picture does not pause its animation", async () => {
  const s = setup();
  try {
    const panel = s.root.querySelector("[data-chapter-panel]") as import("happy-dom").HTMLElement;
    panel.tabIndex = 0; panel.focus(); panel.click();
    s.frame(100); s.frame(200);
    assert.ok(s.fill(0) > 0);
    assert.equal(s.playing(), "true");
    s.chapters[1].click(); await Promise.resolve();
    const edit = s.root.querySelectorAll("[data-chapter-panel]")[1] as import("happy-dom").HTMLElement;
    edit.tabIndex = 0; edit.focus(); edit.click(); s.frame(300);
    assert.equal(s.playing(), "true");
  } finally { await s.window.happyDOM.close(); }
});

test("offscreen pause keeps the state, icon and action name consistent", async () => {
  const s = setup();
  try {
    s.visible(false);
    assert.equal(s.playing(), "false");
    assert.deepEqual(s.icons(), { play: true, pause: false });
    assert.equal(s.toggle.getAttribute("aria-label"), "Play demo");
    assert.match(s.root.querySelector("[data-stage-status]")!.textContent!, /^Paused · Record$/);
    s.visible(true);
    assert.equal(s.playing(), "true");
    assert.deepEqual(s.icons(), { play: false, pause: true });
  } finally { await s.window.happyDOM.close(); }
});

test("an initially visible demo stays Playing before IntersectionObserver first reports", async () => {
  const s = setup(true, false);
  try {
    assert.equal(s.playing(), "true");
    assert.deepEqual(s.icons(), { play: false, pause: true });
  } finally { await s.window.happyDOM.close(); }
});

test("an Edit load failure does not replace the resumed Record playback state", async () => {
  const s = setup(false);
  try {
    s.chapters[1].click(); s.video.dispatchEvent(new s.window.Event("error")); await Promise.resolve();
    assert.equal(s.playing(), "false");
    assert.equal(s.stage(), "Record");
    assert.match(s.root.querySelector("[data-stage-status]")!.textContent!, /could not load/);
    s.toggle.click();
    assert.equal(s.playing(), "true");
    assert.equal(s.toggle.getAttribute("aria-label"), "Pause demo");
  } finally { await s.window.happyDOM.close(); }
});

test("the clock waits until 40% of the frame is on screen, not just the tabs above it", async () => {
  // The test window is 768 px tall; a frame starting at 700 px shows 68 of its 400 px (17%).
  const s = setup(true, false, 700);
  try {
    assert.equal(s.playing(), "false");
    s.visible(true, 0.2);
    assert.equal(s.playing(), "false");
    s.visible(true, 0.45);
    assert.equal(s.playing(), "true");
  } finally { await s.window.happyDOM.close(); }
});
