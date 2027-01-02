import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { RecordingLeft, VersionFailed, VersionWaits, type HandOut } from "./version-waits";

const FILE = "/recordings/Meeting.mp4";

/** Waits for the Video of FILE: each look runs the next of `looks`, the last again and again. */
function setup(looks: Array<(failed: () => boolean) => HandOut>) {
  const waits = new VersionWaits();
  let looked = 0;
  const look = (failed: () => boolean) => Effect.sync(() => looks[Math.min(looked++, looks.length - 1)]!(failed));
  return { waits, looked: () => looked, wait: () => Effect.runPromise(waits.wait(FILE, "video", look)) };
}
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const preparing = (): HandOut => ({ preparing: true });
const ready = (): HandOut => ({ file: "/cache/Meeting.mp4" });

describe("waiting for a version", () => {
  it("looks again once its making ends, not when another version's or another recording's does", async () => {
    const { waits, looked, wait } = setup([preparing, ready]);
    const waiting = wait();
    await tick();
    waits.ended(FILE, "sound", false);
    waits.ended("/recordings/Other.mp4", "video", false);
    await tick();
    expect(looked()).toBe(1);
    waits.ended(FILE, "video", false);
    expect(await waiting).toBe("/cache/Meeting.mp4");
  });

  it("hears a making that ends while it looks", async () => {
    const { waits, wait } = setup([() => { waits.ended(FILE, "video", false); return { preparing: true }; }, ready]);
    expect(await wait()).toBe("/cache/Meeting.mp4");
  });

  it("says it could not be made, whether the look or its end says so", async () => {
    await expect(setup([() => ({ failed: true })]).wait()).rejects.toBeInstanceOf(VersionFailed);
    const { waits, wait } = setup([preparing]);
    const waiting = wait();
    await tick();
    waits.ended(FILE, "video", true);
    await expect(waiting).rejects.toBeInstanceOf(VersionFailed);
  });

  it("tries a version that fails while it looks no more than it was asked to", async () => {
    let tries = 0;
    const { waits, looked, wait } = setup([(failed) => {
      // As slow as its making: each look sees the one before it fail.
      waits.ended(FILE, "video", true);
      if (failed()) return { failed: true };
      tries++;
      return preparing();
    }]);
    await expect(wait()).rejects.toBeInstanceOf(VersionFailed);
    expect([looked(), tries]).toEqual([1, 0]);
  });

  it.each([["while it looks", true], ["while it waits", false]])("ends when the recording moves %s, and gives nothing from there", async (_when, looking) => {
    const { waits, wait } = setup([() => { if (looking) waits.moved(FILE, "/recordings/New.mp4"); return looking ? ready() : preparing(); }]);
    const waiting = wait();
    if (!looking) { await tick(); waits.moved(FILE, "/recordings/New.mp4"); }
    await expect(waiting).rejects.toBeInstanceOf(RecordingLeft);
  });

  it("ends when the recording is deleted, and gives nothing from there", async () => {
    const { waits, wait } = setup([() => { waits.deleted(FILE); return ready(); }]);
    await expect(wait()).rejects.toThrow("was deleted");
    expect(waits.sources()).toEqual([]);
  });

  it("takes a move before it was asked for as over: it is about what is there now", async () => {
    const { waits, wait } = setup([ready]);
    waits.moved(FILE, "/recordings/New.mp4");
    expect(await wait()).toBe("/cache/Meeting.mp4");
  });
});
