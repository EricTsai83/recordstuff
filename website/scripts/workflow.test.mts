import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import { startWorkflow, toggleIconPath } from "../src/scripts/workflow.ts";

/** A stand-in for the scene's lead CSS animation: its clock is what the walkthrough follows. */
class Clock {
  animationName = "ds-camera";
  currentTime = 0;
  playState = "paused";
  effect = { getTiming: () => ({ duration: 1000 }), updateTiming() {} };
  play() { this.playState = "running"; }
  pause() { this.playState = "paused"; }
}

function setup(observeImmediately = true, frameTop = 0) {
  const window = new Window();
  const document = window.document;
  document.body.innerHTML = `<div data-workflow><span data-stage-status></span>
    <div class="workflow-stage"><div data-scene-frame></div>
    <button data-toggle><svg><path data-toggle-path /></svg></button></div></div>`;
  let frame: FrameRequestCallback = () => {};
  let visibility: (entries: unknown[]) => void = () => {};
  Object.assign(globalThis, { document,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (callback: FrameRequestCallback) => { frame = callback; return 1; },
    IntersectionObserver: class {
      callback: (entries: unknown[]) => void;
      constructor(callback: (entries: unknown[]) => void) { this.callback = callback; visibility = callback; }
      observe() { if (observeImmediately) this.callback([{ isIntersecting: true }]); }
    },
  });
  const root = document.querySelector("[data-workflow]")!;
  // The clock follows the frame: frameTop places it in the 768 px test window.
  (document.querySelector(".workflow-stage") as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => new window.DOMRect(0, frameTop, 156, 400);
  const clock = new Clock();
  Object.assign(document.querySelector("[data-scene-frame]")!, { getAnimations: () => [clock] });
  startWorkflow(root as unknown as HTMLElement);
  const toggle = root.querySelector("[data-toggle]") as import("happy-dom").HTMLButtonElement;
  return { window, root, clock, toggle, frame: (now: number) => frame(now),
    visible: (isIntersecting: boolean, intersectionRatio?: number) => visibility([{ isIntersecting, intersectionRatio }]),
    playing: () => root.getAttribute("data-playing"),
    status: () => root.querySelector("[data-stage-status]")!.textContent,
    icons: () => { const icon = root.querySelector("[data-toggle]")!.getAttribute("data-icon"); return { play: icon === "play", pause: icon === "pause" }; } };
}

test("the playback state, icon and action name update immediately when toggled", async () => {
  const s = setup();
  try {
    assert.equal(s.playing(), "true");
    assert.deepEqual(s.icons(), { play: false, pause: true });
    assert.equal(s.toggle.getAttribute("aria-label"), "Pause demo");
    s.toggle.click();
    assert.equal(s.playing(), "false");
    assert.equal(s.clock.playState, "paused");
    assert.deepEqual(s.icons(), { play: true, pause: false });
    assert.equal(s.toggle.getAttribute("aria-label"), "Play demo");
    s.toggle.click(); assert.equal(s.playing(), "true");
    assert.equal(s.clock.playState, "running");
  } finally { await s.window.happyDOM.close(); }
});

test("offscreen pause keeps the state, icon and action name consistent", async () => {
  const s = setup();
  try {
    s.visible(false);
    assert.equal(s.playing(), "false");
    assert.deepEqual(s.icons(), { play: true, pause: false });
    assert.equal(s.toggle.getAttribute("aria-label"), "Play demo");
    assert.equal(s.status(), "Paused");
    s.visible(true);
    assert.equal(s.playing(), "true");
    assert.equal(s.status(), "Playing");
  } finally { await s.window.happyDOM.close(); }
});

test("an initially visible demo stays Playing before IntersectionObserver first reports", async () => {
  const s = setup(false);
  try {
    assert.equal(s.playing(), "true");
    assert.deepEqual(s.icons(), { play: false, pause: true });
  } finally { await s.window.happyDOM.close(); }
});

test("the clock waits until 40% of the frame is on screen", async () => {
  // The test window is 768 px tall; a frame starting at 700 px shows 68 of its 400 px (17%).
  const s = setup(false, 700);
  try {
    assert.equal(s.playing(), "false");
    s.visible(true, 0.2);
    assert.equal(s.playing(), "false");
    s.visible(true, 0.45);
    assert.equal(s.playing(), "true");
  } finally { await s.window.happyDOM.close(); }
});

test("the finished story rests on its last frame, then starts again from the beginning", async () => {
  const s = setup();
  try {
    s.frame(0);
    s.clock.currentTime = 1000; s.frame(16);
    assert.equal(s.clock.playState, "paused", "the last frame holds while it rests");
    for (let now = 116; now <= 2416; now += 100) s.frame(now);
    assert.equal(s.clock.currentTime, 1000, "rests for the whole pause");
    s.frame(2516);
    assert.equal(s.clock.currentTime, 0);
    assert.equal(s.clock.playState, "running");
  } finally { await s.window.happyDOM.close(); }
});

test("the toggle's icon morphs from a play triangle to two pause bars", () => {
  assert.equal(toggleIconPath(0), "M7.5 3L7.5 33L17 27.4L17 8.6ZM17 8.6L17 27.4L33 18L33 18Z");
  assert.equal(toggleIconPath(1), "M8.5 4.5L8.5 31.5L15.5 31.5L15.5 4.5ZM20.5 4.5L20.5 31.5L27.5 31.5L27.5 4.5Z");
  assert.equal(toggleIconPath(0.5).match(/[ML]/g)!.length, 8, "both shapes keep eight corners, so every step is drawable");
});
