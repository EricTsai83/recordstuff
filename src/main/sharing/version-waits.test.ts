import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { MovedAway, VersionFailed, VersionWaits, type HandOut } from "./version-waits";

const FILE = "/recordings/Meeting.mp4";

/** Waits for the Video of FILE: each look runs the next of `looks`, the last again and again. */
function setup(looks: Array<() => HandOut>, failed = () => false) {
  const waits = new VersionWaits();
  let looked = 0;
  const look = Effect.sync(() => looks[Math.min(looked++, looks.length - 1)]!());
  return { waits, looked: () => looked, wait: () => Effect.runPromise(waits.wait(FILE, "video", look, failed)) };
}
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const preparing = (): HandOut => ({ preparing: true });
const ready = (): HandOut => ({ file: "/cache/Meeting.mp4" });

describe("waiting for a version", () => {
  it("looks again once its making ends, not when another version's or another recording's does", async () => {
    const { waits, looked, wait } = setup([preparing, ready]);
    const waiting = wait();
    await tick();
    waits.ended(FILE, "sound");
    waits.ended("/recordings/Other.mp4", "video");
    await tick();
    expect(looked()).toBe(1);
    waits.ended(FILE, "video");
    expect(await waiting).toBe("/cache/Meeting.mp4");
  });

  it("hears a making that ends while it looks", async () => {
    const { waits, wait } = setup([() => { waits.ended(FILE, "video"); return { preparing: true }; }, ready]);
    expect(await wait()).toBe("/cache/Meeting.mp4");
  });

  it("says it could not be made, whether the look or its end says so", async () => {
    await expect(setup([() => ({ failed: true })]).wait()).rejects.toBeInstanceOf(VersionFailed);
    const { waits, wait } = setup([preparing], () => true);
    const waiting = wait();
    await tick();
    waits.ended(FILE, "video");
    await expect(waiting).rejects.toBeInstanceOf(VersionFailed);
  });

  it.each([["while it looks", true], ["while it waits", false]])("ends when the recording moves %s, and gives nothing from there", async (_when, looking) => {
    const { waits, wait } = setup([() => { if (looking) waits.moved(FILE, "/recordings/New.mp4"); return looking ? ready() : preparing(); }]);
    const waiting = wait();
    if (!looking) { await tick(); waits.moved(FILE, "/recordings/New.mp4"); }
    await expect(waiting).rejects.toBeInstanceOf(MovedAway);
  });

  it("takes a move before it was asked for as over: it is about what is there now", async () => {
    const { waits, wait } = setup([ready]);
    waits.moved(FILE, "/recordings/New.mp4");
    expect(await wait()).toBe("/cache/Meeting.mp4");
  });
});
