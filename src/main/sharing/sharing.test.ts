import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CopyTracksRequest, ExportPlan, ExportRequest } from "../../shared/editing";
import type { EditScene } from "../../shared/editable";
import { editRecord, sourceIdentity, type LoadedEdit } from "../editing/edit-store";
import { ExportFailure } from "../editing/export-host";
import { INSPECT_WAIT_MS, Sharing, SOUND_AFTER_VIDEO, type SharingRunner } from "./sharing";
import { VersionCache } from "./version-cache";

let dir: string;
let paused: string | undefined;
/** When set, the edit store's load waits for it: a test lands something between a look and what follows it. */
let loadGate: { entered: boolean; open: Promise<void>; release(): void } | undefined;
/** The recordings are on a volume the cache cannot link to, such as an external drive. */
let noLinks = false;
/** Awaited just before the cache links to a recording. */
let linking: (() => Promise<void>) | undefined;
/** Called whenever the cards are to be drawn. */
let drawing: (() => void) | undefined;
const logs: string[] = [];

const MIXED = JSON.stringify({ version: 2, mix: true, sounds: ["system", "microphone"], camera: { width: 0.2, height: 0.2, rounding: 1, x: 1, y: 1, mirror: true } });
const NO_CAMERA = JSON.stringify({ version: 2, mix: true, sounds: ["system", "microphone"], camera: null });

/** The export worker, faked: each call is recorded and writes its output; `hold` keeps the next export running. */
class FakeRunner implements SharingRunner {
  readonly calls: Array<{ type: string; request: unknown }> = [];
  descriptions = new Map<string, string>();
  hold: { release(): void; progress?: (fraction: number) => void } | undefined;
  private holding: ((value: unknown) => void) | undefined;
  private rejectHeld: ((cause: unknown) => void) | undefined;
  private readonly hung = new Set<(cause: unknown) => void>();
  fail = false;
  closed = 0;

  inspectFails = false;
  inspectHangs = false;
  inspectDelay = 0;

  async inspect(request: { source: string }): Promise<ExportPlan> {
    this.calls.push({ type: "inspect", request });
    if (this.inspectFails) throw new ExportFailure("malformed", "no movie box");
    if (this.inspectHangs) await new Promise((_, reject) => { this.hung.add(reject); });
    if (this.inspectDelay) await new Promise((resolve) => setTimeout(resolve, this.inspectDelay));
    return { timescale: 90000, duration: 900000, outputDuration: 900000, frames: 300, removed: [], parts: [], dropped: [], secondDescription: false, hasAudio: true,
      editable: this.descriptions.get(request.source) ?? null };
  }

  async export(request: ExportRequest & { output: string }, progress: (fraction: number) => void): Promise<{ bytes: number }> {
    this.calls.push({ type: "export", request });
    if (this.fail) throw new ExportFailure("encode_failed", "the encoder refused");
    if (this.hold) {
      this.hold.progress = progress;
      await new Promise((resolve, reject) => { this.holding = resolve; this.rejectHeld = reject; });
    }
    progress(0.5);
    fs.writeFileSync(request.output, `rendered ${fs.readFileSync(request.source, "utf8")}`);
    return { bytes: 1 };
  }

  async copyTracks(request: CopyTracksRequest): Promise<number> {
    this.calls.push({ type: "tracks", request });
    fs.writeFileSync(request.output, `${request.tracks.join("+")} of ${fs.readFileSync(request.source, "utf8")}`);
    return 1;
  }

  release(): void { this.hold = undefined; this.holding?.(undefined); }
  /** The test is over: a held export goes on and a hung inspection fails, so nothing waits on them any more. */
  stop(): void {
    this.inspectHangs = false;
    for (const reject of this.hung) reject(new ExportFailure("cancelled", "the test is over"));
    this.hung.clear();
    this.release();
  }
  cancel(): void { this.calls.push({ type: "cancel", request: undefined }); this.rejectHeld?.(new ExportFailure("cancelled", "cancelled")); this.hold = undefined; }
  closeIdle(): void { this.closed++; }
  readonly paced: Array<{ held: boolean; careful: boolean }> = [];
  pace(held: boolean, careful: boolean): void { this.paced.push({ held, careful }); }
}

/** Files whose boxes the quick read could not read: their editability is the worker's to say. */
const unread = new Set<string>();
const edits = new Map<string, { removed: Array<[number, number]>; scene?: EditScene } | "unreadable" | "stale">();
let runner: FakeRunner;
let cache: VersionCache;
let sharing: Sharing;
let changes = 0;

function recording(name: string, editable?: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `the bytes of ${name}`);
  if (editable) runner.descriptions.set(file, editable);
  return file;
}

/** A version being prepared, asked for at some moment (`since`, epoch ms). */
const preparing = (progress: number) => ({ state: "preparing", progress, since: expect.any(Number) });

/** Lets the queue move without waiting for a held export. */
const tick = async (): Promise<void> => { for (let n = 0; n < 50; n++) await new Promise((resolve) => setImmediate(resolve)); };
/**
 * Under fake timeouts, moves time on by `step` until `check` passes, bounded by real time rather than by turns: the file
 * reads before a hand-out asks the worker take longer on a slow Windows runner than any fixed number of turns (main's
 * Check, 2026-12-08).
 */
const passTimeUntil = (check: () => void, step: number): Promise<void> =>
  vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(step);
    check();
  }, { timeout: 5000, interval: 5 });
const settle = async (): Promise<void> => {
  for (let n = 0; n < 20; n++) await new Promise((resolve) => setImmediate(resolve));
  await sharing.idle();
};

beforeEach(async () => {
  loadGate = undefined;
  noLinks = false;
  linking = undefined;
  drawing = undefined;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sharing-"));
  paused = undefined;
  logs.length = 0;
  edits.clear();
  unread.clear();
  changes = 0;
  runner = new FakeRunner();
  cache = new VersionCache({ root: path.join(dir, "cache"), log: (line) => logs.push(line), freeSpace: async () => 500 * 1024 ** 3 });
  sharing = new Sharing({
    cache,
    runner,
    link: async (from, to) => {
      await linking?.();
      if (noLinks) throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      await fs.promises.link(from, to);
    },
    store: {
      load: async (source, identity): Promise<LoadedEdit> => {
        const gate = loadGate;
        if (gate) { gate.entered = true; await gate.open; }
        const edit = edits.get(source);
        if (edit === "unreadable") return { kind: "unreadable", reason: "saved by a newer version" };
        const record = (removed: Array<[number, number]>, scene?: EditScene) => editRecord({ source: identity, timescale: 90000, removed, revision: 1, scene });
        if (edit === "stale") return { kind: "stale", record: record([[0, 9000]]) };
        return edit ? { kind: "ok", record: record(edit.removed, edit.scene) } : { kind: "none" };
      },
    },
    editable: async (source) => {
      if (unread.has(source)) return "unknown";
      const description = runner.descriptions.get(source);
      return description ? { camera: (JSON.parse(description) as { camera: unknown }).camera !== null } : false;
    },
    paused: () => paused,
    language: () => "en",
    changed: () => { changes++; drawing?.(); },
    log: (line) => logs.push(line),
  });
});
// A version still being made writes into dir while it is removed, which Windows refuses with ENOTEMPTY (main's Check,
// 2026-12-08). The test ends as the app quits: preparing pauses as index.ts pauses it, whatever the fakes hold lets go,
// and dir goes only once nothing is being made. A test that leaves work running fails here, by name, instead of at
// random; the retries are for a handle Windows lets go of late (its indexer, an antivirus).
afterEach(async () => {
  paused = "quitting";
  loadGate?.release();
  runner.stop();
  await tick();
  await sharing.shutdown(100);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = await Promise.race([
    sharing.idle().then(() => false),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), 2000); }),
  ]);
  clearTimeout(timer);
  expect(stuck, "the test left a version being made").toBe(false);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("what a drag gives (plan 100)", () => {
  it("asks the worker before giving the original of a recording whose boxes the quick read could not read", async () => {
    const editable = recording("Long.recordstuff.mp4", MIXED);
    unread.add(editable);
    expect(await sharing.handOut(editable, "video")).not.toEqual({ file: editable });
    expect(runner.calls[0]).toEqual({ type: "inspect", request: { source: editable, removed: [] } });
    const plain = recording("Long.mp4");
    unread.add(plain);
    expect(await sharing.handOut(plain, "video")).toEqual({ file: plain });
    expect(runner.closed, "the worker started for the answer goes again").toBeGreaterThan(0);
  });

  it("gives such a recording's Original at once, and makes its Video from the inspection that read it, not a second one", async () => {
    const editable = recording("Long.recordstuff.mp4", MIXED);
    unread.add(editable);
    expect(await sharing.handOut(editable, "original")).toEqual({ file: editable });
    expect(runner.calls).toEqual([]);
    expect(await sharing.handOut(editable, "video")).toEqual({ preparing: true });
    await settle();
    expect(runner.calls.filter((call) => call.type === "inspect")).toHaveLength(2);
    expect(runner.calls.some((call) => call.type === "export")).toBe(true);
    const ready = await sharing.handOut(editable, "video");
    expect(ready).toMatchObject({ file: expect.any(String) });
    expect(ready).not.toEqual({ file: editable });
  });

  it("gives such a recording's Original through the worker once it is cut, at once when its edit is unusable, and fails it once it is gone", async () => {
    const cut = recording("Long cut.mp4");
    unread.add(cut);
    edits.set(cut, { removed: [[0, 9000]] });
    const original = await sharing.handOut(cut, "original");
    expect(runner.calls[0]).toMatchObject({ type: "inspect" });
    expect(original).not.toEqual({ file: cut });
    runner.calls.length = 0;
    const stale = recording("Long stale.mp4");
    unread.add(stale);
    edits.set(stale, "stale");
    expect(await sharing.handOut(stale, "original")).toEqual({ file: stale });
    expect(runner.calls).toEqual([]);
    const gone = recording("Gone.mp4");
    unread.add(gone);
    fs.rmSync(gone);
    await expect(sharing.handOut(gone, "original")).rejects.toThrow();
  });

  it("takes an empty description from the worker as a mark, never as plain", async () => {
    const file = recording("Empty mark.mp4");
    runner.descriptions.set(file, "");
    unread.add(file);
    expect(await sharing.handOut(file, "video")).not.toEqual({ file });
    await settle();
    expect(await sharing.handOut(file, "video")).not.toEqual({ file });
  });

  it("does not wait for a worker that does not answer, and never gives the original as the Video meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const file = recording("Held.recordstuff.mp4", MIXED);
      unread.add(file);
      runner.inspectHangs = true;
      let answer: unknown;
      void sharing.handOut(file, "video").then((given) => { answer = given; });
      // The hand-out reads the file before it asks the worker; time passes until it answers.
      await passTimeUntil(() => expect(answer).toEqual({ preparing: true }), INSPECT_WAIT_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps what a slow worker said, so the next hand-out of a plain file gives it at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const file = recording("Slow.mp4");
      unread.add(file);
      runner.inspectDelay = INSPECT_WAIT_MS * 2;
      const answer = async (): Promise<unknown> => {
        let given: unknown;
        void sharing.handOut(file, "video").then((value) => { given = value; });
        await passTimeUntil(() => expect(given).toBeDefined(), INSPECT_WAIT_MS);
        return given;
      };
      expect(await answer()).not.toEqual({ file });
      // The job that hand-out queued waits for the same question instead of asking its own.
      expect(runner.calls.filter((call) => call.type === "inspect")).toHaveLength(1);
      // The worker answered after the hand-out stopped waiting, the Video queued meanwhile found the file plain, and the
      // worker went again.
      await passTimeUntil(() => expect(runner.closed).toBeGreaterThan(0), INSPECT_WAIT_MS * 2);
      runner.calls.length = 0;
      expect(await answer()).toEqual({ file });
      expect(runner.calls.filter((call) => call.type === "inspect")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks the worker once for a file however many hand-outs wait for it", async () => {
    const file = recording("Asked.recordstuff.mp4", MIXED);
    unread.add(file);
    // Slow enough that the second hand-out asks while the first still waits.
    runner.inspectDelay = 200;
    const given = await Promise.all([sharing.handOut(file, "video"), sharing.handOut(file, "sound")]);
    expect(given).not.toContainEqual({ file });
    expect(runner.calls.filter((call) => call.type === "inspect")).toHaveLength(1);
  });

  it("never gives the original as the Video of a recording neither read could read", async () => {
    const file = recording("Broken.recordstuff.mp4", MIXED);
    unread.add(file);
    runner.inspectFails = true;
    expect(await sharing.handOut(file, "original")).toEqual({ file });
    const video = await sharing.handOut(file, "video");
    expect(video).not.toEqual({ file });
    await settle();
    expect(await sharing.handOut(file, "video")).not.toEqual({ file });
  });

  it("gives a plain recording never edited as it is, at once, with nothing made", async () => {
    const file = recording("Meeting.mp4");
    expect(await sharing.handOut(file, "video")).toEqual({ file });
    expect(runner.calls).toEqual([]);
  });

  it("waits for an edited plain recording's Video (D1), then gives it as <name> (edited).mp4", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    expect(await sharing.handOut(file, "video")).toEqual({ preparing: true });
    await settle();
    expect(runner.calls.find((call) => call.type === "export")?.request).toMatchObject({ removed: [{ from: 0, to: 9000 }], background: true });
    const given = await sharing.handOut(file, "video");
    expect(given).toMatchObject({ file: expect.stringMatching(/Meeting \(edited\)\.mp4$/) });
    expect(fs.readFileSync((given as { file: string }).file, "utf8")).toBe("rendered the bytes of Meeting.mp4");
    // The recording's file is never what an edited recording's drag gives.
    expect((given as { file: string }).file).not.toBe(file);
    expect(runner.closed, "the worker goes once nothing is left").toBeGreaterThan(0);
  });

  it("gives a plain recording never edited as its Original too, on ⌥-drag (Codex F7)", async () => {
    const file = recording("Meeting.mp4");
    expect(await sharing.handOut(file, "original")).toEqual({ file });
  });

  it("gives nothing but the Original of a recording whose edit cannot be read or was made for another file (Codex F1)", async () => {
    for (const state of ["unreadable", "stale"] as const) {
      const file = recording(`${state}.mp4`);
      edits.set(file, state);
      for (const kind of ["video", "sound"] as const) expect(await sharing.handOut(file, kind), `${state} ${kind}`).toEqual({ failed: true });
      expect(await sharing.handOut(file, "original")).toEqual({ file });
      sharing.prepare(file);
      await settle();
      expect(sharing.videoState(file)).toEqual({ state: "failed" });
      const editable = recording(`${state}.recordstuff.mp4`, MIXED);
      edits.set(editable, state);
      expect(await sharing.handOut(editable, "video")).toEqual({ failed: true });
      expect(await sharing.handOut(editable, "original")).toEqual({ file: editable });
    }
    expect(runner.calls.filter((call) => call.type === "export" || call.type === "tracks")).toEqual([]);
  });

  it("gives an edited plain recording's Original as a link named (original), the recording untouched", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    const given = await sharing.handOut(file, "original") as { file: string };
    expect(path.basename(given.file)).toBe("Meeting (original).mp4");
    expect(fs.statSync(given.file).ino).toBe(fs.statSync(file).ino);
    expect(fs.readFileSync(file, "utf8")).toBe("the bytes of Meeting.mp4");
  });

  it("gives the recording itself as its Original on a volume without hard links", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    const refusing = new Sharing({ ...(sharing as unknown as { deps: ConstructorParameters<typeof Sharing>[0] }).deps,
      link: async () => { throw Object.assign(new Error("cross-device"), { code: "EXDEV" }); } });
    expect(await refusing.handOut(file, "original")).toEqual({ file });
  });

  it("gives an editable recording's original as it is, and renders its Video with the camera where it was recorded", async () => {
    const file = recording("Meeting.recordstuff.mp4", MIXED);
    expect(await sharing.handOut(file, "original")).toEqual({ file });
    expect(await sharing.handOut(file, "video")).toEqual({ preparing: true });
    await settle();
    const rendered = runner.calls.find((call) => call.type === "export")?.request as ExportRequest;
    expect(rendered.render).toMatchObject({ camera: { x: 1, y: 1, mirror: true }, volumesDb: [0, 0], soundTracks: [1, 2] });
    const given = await sharing.handOut(file, "video") as { file: string };
    expect(path.basename(given.file)).toBe("Meeting.mp4");
  });

  it("copies an editable recording's screen and mix without rendering when nothing changes them", async () => {
    const file = recording("Clip.recordstuff.mp4", NO_CAMERA);
    sharing.prepare(file);
    await settle();
    expect(runner.calls.filter((call) => call.type === "export")).toEqual([]);
    expect(runner.calls.find((call) => call.type === "tracks")?.request).toMatchObject({ tracks: ["screen", "sound0"], background: true });
    // Its sound alone from the recording's own played track; without a camera it offers no Video without one.
    sharing.prepare(file, "screenOnly");
    sharing.prepare(file, "sound");
    await settle();
    expect(runner.calls.filter((call) => call.type === "export")).toEqual([]);
    expect(runner.calls.filter((call) => call.type === "tracks").map((call) => (call.request as CopyTracksRequest).tracks)).toEqual([["screen", "sound0"], ["sound0"]]);
    expect(path.basename((await sharing.handOut(file, "sound") as { file: string }).file)).toBe("Clip (sound).m4a");
  });

  it("renders when a volume changed, and makes Sound only from the Video it made", async () => {
    const file = recording("Clip.recordstuff.mp4", NO_CAMERA);
    edits.set(file, { removed: [], scene: { volumes: { system: 100, microphone: 50 } } });
    sharing.prepare(file, "sound");
    await settle();
    const exported = runner.calls.filter((call) => call.type === "export");
    expect(exported).toHaveLength(1);
    const copied = runner.calls.find((call) => call.type === "tracks")?.request as CopyTracksRequest;
    expect(copied.tracks).toEqual(["sound0"]);
    expect(copied.source).toMatch(/content\.mp4$/);
    // The Video was kept, so a drag has it at once.
    expect(await sharing.handOut(file, "video")).toMatchObject({ file: expect.any(String) });
  });

  it("copies an editable recording's screen and mix for its Video without the camera when nothing else changes", async () => {
    const file = recording("Cam.recordstuff.mp4", MIXED);
    sharing.prepare(file, "screenOnly");
    await settle();
    expect(runner.calls.filter((call) => call.type === "export")).toEqual([]);
    expect(path.basename((await sharing.handOut(file, "screenOnly") as { file: string }).file)).toBe("Cam (no camera).mp4");
  });

  it("copies each source into a folder named after the recording (D7)", async () => {
    const file = recording("Talk.recordstuff.mp4", MIXED);
    sharing.prepare(file, "sources");
    await settle();
    const given = await sharing.handOut(file, "sources") as { file: string };
    expect(path.basename(given.file)).toBe("Talk sources");
    expect(fs.readdirSync(given.file).sort()).toEqual(["Talk - Camera.mp4", "Talk - Microphone.m4a", "Talk - Screen.mp4", "Talk - System audio.m4a"]);
    expect(fs.readFileSync(path.join(given.file, "Talk - Microphone.m4a"), "utf8")).toBe("sound2 of the bytes of Talk.recordstuff.mp4");
  });

  it("makes the next Video once the edit changes, keyed by it, and reuses one while it does not", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    sharing.prepare(file);
    await settle();
    sharing.prepare(file);
    await settle();
    expect(runner.calls.filter((call) => call.type === "export")).toHaveLength(1);
    edits.set(file, { removed: [[0, 18000]] });
    expect(await sharing.handOut(file, "video")).toEqual({ preparing: true });
    await settle();
    expect(runner.calls.filter((call) => call.type === "export")).toHaveLength(2);
    expect(fs.readdirSync(cache.root).filter((name) => !name.startsWith("."))).toHaveLength(1);
  });
});

describe("Share… (plan 100 step 3)", () => {
  it("prepares what an opened Share… offers and is not made yet, never the recording itself", async () => {
    const file = recording("Talk.recordstuff.mp4", MIXED);
    paused = "recording";
    await sharing.openShare(file);
    expect(sharing.versionStates(file)).toEqual({
      video: preparing(0), sound: preparing(0),
      screenOnly: preparing(0), sources: preparing(0),
    });
    paused = undefined;
    sharing.resume();
    await settle();
    expect(sharing.versionStates(file)).toEqual({});
    const plain = recording("Plain.mp4");
    await sharing.openShare(plain);
    expect(Object.keys(sharing.versionStates(plain)), "an unedited plain recording's Video is its file; only its sound is made").toEqual(["sound"]);
    await settle();
  });

  it("shows the Video as preparing only while the Video itself is made, not while a Sound is copied out (2026-11-01)", async () => {
    // Each draw's Video, as the card and Share… show it.
    const drawn = (file: string): Array<string | undefined> => {
      const states: Array<string | undefined> = [];
      const original = (sharing as unknown as { deps: { changed: () => void } }).deps.changed;
      (sharing as unknown as { deps: { changed: () => void } }).deps.changed = () => { original(); states.push(sharing.videoState(file)?.state ?? "ready"); };
      return states;
    };
    // A plain recording never edited: its Video is its file; only its Sound is made.
    const plain = recording("Plain.mp4");
    const plainDraws = drawn(plain);
    await sharing.openShare(plain);
    await settle();
    expect(plainDraws.length).toBeGreaterThan(0);
    expect(plainDraws, "never a ring on a Video that is the recording itself").not.toContain("preparing");
    // An edited one: the Video is made, then the Sound copied from it; once made, the Video stays made.
    const edited = recording("Meeting.mp4");
    edits.set(edited, { removed: [[0, 9000]] });
    const editedDraws = drawn(edited);
    await sharing.openShare(edited);
    await settle();
    const made = editedDraws.indexOf("ready");
    expect(made, "the Video is made").toBeGreaterThan(0);
    expect(editedDraws.slice(made), "not preparing again while its Sound is copied out").not.toContain("preparing");
    // A Sound asked for alone, its Video not made yet, makes the Video first and shows it.
    const alone = recording("Alone.mp4");
    edits.set(alone, { removed: [[0, 9000]] });
    const aloneDraws = drawn(alone);
    sharing.prepare(alone, "sound");
    await settle();
    expect(aloneDraws).toContain("preparing");
    expect(aloneDraws.at(-1)).toBe("ready");
  });

  it("runs a Sound made from its Video once from empty to full: the Video's progress, then its copy (2026-11-01)", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    const sound: number[] = [];
    const deps = (sharing as unknown as { deps: { changed: () => void } }).deps;
    const original = deps.changed;
    deps.changed = () => { original(); const state = sharing.versionStates(file).sound; if (state?.state === "preparing") sound.push(state.progress); };
    runner.hold = { release: () => undefined };
    await sharing.openShare(file);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    runner.hold?.progress?.(0.5);
    // Waiting behind the Video, the Sound follows it.
    expect(sharing.versionStates(file).sound).toEqual(preparing(0.5 * SOUND_AFTER_VIDEO));
    runner.release();
    await settle();
    expect(sound.length).toBeGreaterThan(1);
    expect(sound, "never goes back").toEqual([...sound].sort((a, b) => a - b));
    expect(sharing.versionStates(file)).toEqual({});
  });

  it("shows a Sound making its Video first with that Video's progress, on the Video too", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(file, "sound");
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    runner.hold?.progress?.(0.4);
    expect(sharing.videoState(file)).toEqual(preparing(0.4));
    expect(sharing.versionStates(file).sound).toEqual(preparing(0.4 * SOUND_AFTER_VIDEO));
    runner.release();
    await settle();
    expect(sharing.videoState(file)).toBeUndefined();
  });

  it("prepares a Video without the camera only for a recording whose description holds one (2026-11-01)", async () => {
    const file = recording("Talk.recordstuff.mp4", NO_CAMERA);
    paused = "recording";
    await sharing.openShare(file);
    expect(Object.keys(sharing.versionStates(file)).sort(), "nothing doomed to fail is asked for").toEqual(["sound", "sources", "video"]);
    paused = undefined;
    sharing.resume();
    await settle();
    expect(sharing.versionStates(file)).toEqual({});
    expect(logs.join("\n")).not.toMatch(/could not be prepared/);
  });

  it("says when each version was first asked for, kept while it waits", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    paused = "recording";
    const before = Date.now();
    await sharing.openShare(file);
    const states = sharing.versionStates(file) as Record<string, { since?: number }>;
    expect(states.video?.since).toBeGreaterThanOrEqual(before);
    expect(states.video?.since).toBeLessThanOrEqual(Date.now());
    expect((sharing.videoState(file) as { since?: number }).since).toBe(states.video?.since);
    paused = undefined;
    sharing.resume();
    await settle();
  });

  it("waits for a version to be made before giving it, and says when it could not be", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    paused = "recording";
    const ready = sharing.whenReady(file, "video");
    // File identity and edit lookup must finish before the job is queued; event-loop turns do not wait for I/O.
    await vi.waitFor(() => {
      expect(sharing.versionStates(file).video).toEqual(preparing(0));
    });
    paused = undefined;
    sharing.resume();
    expect(await ready).toMatch(/Meeting \(edited\)\.mp4$/);
    const other = recording("Other.mp4");
    edits.set(other, { removed: [[0, 9000]] });
    runner.fail = true;
    await expect(sharing.whenReady(other, "video")).rejects.toThrow("could not be made");
    expect(sharing.versionStates(other).video).toEqual({ state: "failed" });
  });
});

describe("a copy asked for just before its recording leaves", () => {
  /** Holds the first look at the edit, which everything a hand-out does waits for. */
  function looking() {
    let open!: () => void;
    loadGate = { entered: false, open: new Promise<void>((resolve) => { open = resolve; }), release: () => open() };
    return { reached: () => vi.waitFor(() => expect(loadGate?.entered).toBe(true)), go: () => { loadGate = undefined; open(); } };
  }

  it("ends when its category is renamed, never given what comes to the old path", async () => {
    const folder = path.join(dir, "Talks"), renamed = path.join(dir, "Old talks");
    fs.mkdirSync(folder);
    const file = recording("Talks/Meeting.mp4"), look = looking();
    const waiting = sharing.whenReady(file, "original");
    await look.reached();
    await sharing.during(async () => {
      fs.renameSync(folder, renamed);
      await sharing.folderMoved(folder, renamed);
    });
    fs.mkdirSync(folder);
    recording("Talks/Meeting.mp4");
    look.go();
    await expect(waiting).rejects.toThrow("moved");
  });

  it("ends when its recording is deleted, never given what comes to the old path", async () => {
    const file = recording("Meeting.mp4"), look = looking();
    const waiting = sharing.whenReady(file, "original");
    await look.reached();
    fs.rmSync(file);
    await sharing.removed(file);
    recording("Meeting.mp4");
    look.go();
    await expect(waiting).rejects.toThrow("was deleted");
  });

  it("ends when its recording is deleted in Finder, which the folder's check finds", async () => {
    const file = recording("Meeting.mp4"), look = looking();
    const waiting = sharing.whenReady(file, "original");
    await look.reached();
    fs.rmSync(file);
    await sharing.sweep(dir);
    recording("Meeting.mp4");
    look.go();
    await expect(waiting).rejects.toThrow("was deleted");
  });

  it.each(["moved", "was deleted"])("has nothing made at the old path once it %s", async (how) => {
    const file = recording("Meeting.mp4"), to = path.join(dir, "New.mp4"), look = looking();
    edits.set(file, { removed: [[0, 9000]] });
    paused = "editing";
    const waiting = sharing.whenReady(file, "video");
    await look.reached();
    if (how === "moved") await sharing.during(async () => { fs.renameSync(file, to); await sharing.moved(file, to); });
    else { fs.rmSync(file); await sharing.removed(file); }
    look.go();
    await expect(waiting).rejects.toThrow(how);
    expect(sharing.working).toBe(false);
  });
});

describe("a quit that is put off", () => {
  it("takes up every version that waited, and whoever waits for one gets it", async () => {
    const [one, two] = [recording("One.mp4"), recording("Two.mp4")];
    for (const file of [one, two]) edits.set(file, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    const waiting = [one, two].map((file) => sharing.whenReady(file, "video"));
    await vi.waitFor(() => {
      expect(runner.hold?.progress).toBeDefined();
      expect([one, two].map((file) => sharing.videoState(file)?.state)).toEqual(["preparing", "preparing"]);
    });
    paused = "quitting";
    await sharing.shutdown(500);
    expect(sharing.working).toBe(true);
    await tick();
    expect(runner.calls.filter((call) => call.type === "export")).toHaveLength(1);
    // The recording still being saved kept the app open.
    paused = undefined;
    sharing.resume();
    for (const file of await Promise.all(waiting)) expect(fs.existsSync(file)).toBe(true);
  });
});

describe("a version cleared while it is handed out", () => {
  it.each(["sources", "original"] as const)("keeps the %s until its link is made", async (kind) => {
    const file = recording("Talk.mp4", kind === "sources" ? MIXED : undefined);
    if (kind === "original") edits.set(file, { removed: [[0, 9000]] });
    else { sharing.prepare(file, kind); await settle(); }
    const handOut = cache.handOut.bind(cache);
    // Settings' Clear lands after the version is found, or made, and before its link is.
    vi.spyOn(cache, "handOut").mockImplementationOnce(async (...args) => { await cache.clear(); return handOut(...args); });
    const given = await sharing.handOut(file, kind);
    expect("file" in given && fs.existsSync(given.file)).toBe(true);
    expect(cache.size()).toBeGreaterThan(0);
    await cache.clear();
    expect(cache.size()).toBe(0);
  });
});

describe("Share…'s edges (Codex review)", () => {
  it("refuses for good a version the recording does not offer, so a copy waiting for it ends", async () => {
    const file = recording("NoCamera.recordstuff.mp4", NO_CAMERA);
    // The page took the camera to be there (its description not read yet) and asked for a camera-free Video.
    sharing.prepare(file, "screenOnly");
    await settle();
    expect(sharing.versionStates(file)).toEqual({ screenOnly: { state: "failed" } });
    await expect(sharing.whenReady(file, "screenOnly")).rejects.toThrow();
  });

  it("reports every version still being prepared, not only the Video's", async () => {
    const file = recording("Talk.recordstuff.mp4", MIXED);
    paused = "recording";
    sharing.prepare(file, "sources");
    expect(sharing.shareStates().get(file)).toEqual({ sources: preparing(0) });
    expect(sharing.videoStates().has(file)).toBe(false);
    paused = undefined;
    sharing.resume();
    await settle();
  });

  it("ends a copy waiting for a version once its recording moves, never giving whatever comes to the old path", async () => {
    for (const held of [false, true]) {
      const file = recording(held ? "Running.mp4" : "Queued.mp4");
      edits.set(file, { removed: [[0, 9000]] });
      if (held) runner.hold = { release: () => undefined };
      else paused = "recording";
      const waiting = sharing.whenReady(file, "video");
      if (held) await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
      else await tick();
      const moved = path.join(dir, held ? "Running moved.mp4" : "Queued moved.mp4");
      await sharing.during(async () => {
        fs.renameSync(file, moved);
        edits.set(moved, edits.get(file)!);
        await sharing.moved(file, moved);
      });
      // Another recording at the old path is never what the waiting copy gets.
      fs.writeFileSync(file, "another recording");
      await expect(waiting, held ? "running" : "queued").rejects.toThrow("moved");
      paused = undefined;
      runner.release();
      sharing.resume();
      await settle();
    }
  });
});

describe("a recording moved while a copy starts waiting (CI on Windows, 2026-10-30)", () => {
  it("ends the copy even when the move comes before it waits, between its look and its wait", async () => {
    const file = recording("Early.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    paused = "editing";
    // The move lands while whenReady is still looking (its edit read), before it has started to wait.
    let open!: () => void;
    loadGate = { entered: false, open: new Promise<void>((resolve) => { open = resolve; }), release: () => open() };
    const waiting = sharing.whenReady(file, "video");
    await vi.waitFor(() => expect(loadGate?.entered).toBe(true));
    const moved = path.join(dir, "Early moved.mp4");
    fs.renameSync(file, moved);
    edits.set(moved, edits.get(file)!);
    await sharing.moved(file, moved);
    loadGate = undefined;
    open();
    await expect(Promise.race([waiting, new Promise((_, reject) => setTimeout(() => reject(new Error("still waiting")), 3000))])).rejects.toThrow("moved");
    paused = undefined;
    sharing.resume();
    await settle();
  });
});

describe("a recording renamed while one of its versions is being made (2027-01-01)", () => {
  /** Renames `from` as the Recordings tab does: the file first, then its edit, then its versions. */
  const rename = (from: string, to: string): Promise<void> => sharing.during(async () => {
    fs.renameSync(from, to);
    edits.set(to, edits.get(from)!);
    edits.delete(from);
    await sharing.moved(from, to);
  });
  const exports = (): unknown[] => runner.calls.filter((call) => call.type === "export");
  const made = { file: expect.any(String) };

  it("goes on making its Video, which the check after the rename leaves alone", async () => {
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(from);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    runner.hold?.progress?.(0.9);
    await rename(from, to);
    await sharing.sweep(dir);
    expect(sharing.videoState(to), "its card at the new path shows how far it is").toEqual(preparing(0.9));
    expect(sharing.videoState(from)).toBeUndefined();
    const waiting = sharing.whenReady(to, "video");
    await tick();
    runner.release();
    expect(await waiting).toMatch(/Demo \(edited\)\.mp4$/);
    await settle();
    await sharing.sweep(dir);
    expect(await sharing.handOut(to, "video")).toMatchObject(made);
    expect(exports(), "made once, never again from the start").toHaveLength(1);
    expect(runner.calls.map((call) => call.type)).not.toContain("cancel");
  });

  it("goes on as its category is renamed, with the Video a Sound is made from", async () => {
    fs.mkdirSync(path.join(dir, "Talks"));
    const from = recording("Talks/Meeting.mp4"), to = path.join(dir, "Lessons", "Meeting.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(from, "sound");
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    runner.hold?.progress?.(0.5);
    await sharing.during(async () => {
      fs.renameSync(path.dirname(from), path.dirname(to));
      edits.set(to, edits.get(from)!);
      await sharing.folderMoved(path.dirname(from), path.dirname(to));
    });
    await sharing.sweep(dir);
    runner.release();
    await settle();
    await sharing.sweep(dir);
    expect(await sharing.handOut(to, "sound")).toMatchObject(made);
    expect(await sharing.handOut(to, "video")).toMatchObject(made);
    expect(exports()).toHaveLength(1);
  });

  it("never takes it as unedited when the rename comes while its edit is looked for", async () => {
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    let open!: () => void;
    loadGate = { entered: false, open: new Promise<void>((resolve) => { open = resolve; }), release: () => open() };
    sharing.prepare(from);
    await vi.waitFor(() => expect(loadGate?.entered).toBe(true));
    await rename(from, to);
    loadGate = undefined;
    open();
    await settle();
    expect(exports()).toMatchObject([{ request: { removed: [{ from: 0, to: 9000 }] } }]);
    expect(await sharing.handOut(to, "video")).toMatchObject(made);
  });

  /** The worker as it reads: the file it opens at the path asked for, `opening` awaited just before and `ending` once it is read. */
  const reads = (opening: (source: string, progress: (fraction: number) => void) => Promise<void>, ending: () => Promise<void> = async () => undefined): void => {
    const read = async (source: string, output: string, progress: (fraction: number) => void): Promise<void> => {
      await opening(source, progress);
      if (!fs.existsSync(source)) throw new ExportFailure("read_failed", "no such file");
      const bytes = fs.readFileSync(source, "utf8");
      progress(0.5);
      await ending();
      fs.writeFileSync(output, bytes);
    };
    runner.export = async (request, progress) => {
      runner.calls.push({ type: "export", request });
      await read(request.source, request.output, progress);
      return { bytes: 1 };
    };
    runner.copyTracks = async (request: CopyTracksRequest, progress?: (fraction: number) => void) => {
      runner.calls.push({ type: "tracks", request });
      await read(request.source, request.output, progress ?? (() => undefined));
      return 1;
    };
  };
  const contents = async (source: string, kind: "video" | "sources"): Promise<string[]> => {
    const given = await sharing.handOut(source, kind);
    if (!("file" in given)) throw new Error(JSON.stringify(given));
    return fs.statSync(given.file).isDirectory() ? fs.readdirSync(given.file).map((name) => fs.readFileSync(path.join(given.file, name), "utf8")) : [fs.readFileSync(given.file, "utf8")];
  };

  describe.each([{ volume: "the cache's volume", linked: true }, { volume: "a volume without hard links", linked: false }])("on $volume", ({ linked }) => {
    beforeEach(() => { noLinks = !linked; });

    it.each([
      ["before the worker opens its file", "stays"],
      ["before the worker opens its file", "is renamed again"],
      ["before the worker opens its file", "goes with its category renamed"],
      ["before the worker opens its file", "is deleted"],
      // The engine says it starts again, but its word may come only after the version is made (Codex council).
      ["before a failed render opens it again in software", "stays"],
      ["before a failed render opens it again in software", "goes with its category renamed"],
    ])("never holds another recording that takes the old name %s and %s", async (when, then) => {
      fs.mkdirSync(path.join(dir, "Talks"));
      const from = recording("Talks/Meeting.mp4"), to = path.join(dir, "Talks", "Demo.mp4"), other = recording("Other.mp4");
      edits.set(from, { removed: [[0, 9000]] });
      edits.set(other, { removed: [[0, 18000]] });
      let swapped = false, left = false, now = to;
      reads(async (_source, progress) => {
        if (swapped) return;
        swapped = true;
        if (when.includes("again")) progress(0.3);
        await rename(from, to);
        await sharing.sweep(dir);
        await rename(other, from);
      }, async () => {
        if (left || then === "stays") return;
        left = true;
        if (then === "is renamed again") return rename(from, other);
        if (then === "is deleted") {
          fs.unlinkSync(from);
          return sharing.removed(from);
        }
        now = path.join(dir, "Lessons", "Demo.mp4");
        await sharing.during(async () => {
          fs.renameSync(path.dirname(from), path.dirname(now));
          edits.set(now, edits.get(to)!);
          await sharing.folderMoved(path.dirname(from), path.dirname(now));
        });
      });
      sharing.prepare(from);
      await settle();
      await sharing.sweep(dir);
      expect(await contents(now, "video")).toEqual(["the bytes of Talks/Meeting.mp4"]);
      expect(exports(), linked ? "made once, whatever takes its name" : "made again from its new path").toHaveLength(linked ? 1 : 2);
      expect(fs.readdirSync(path.join(cache.root, [...fs.readdirSync(cache.root)][0]!)).sort(), "only what was made is kept").toEqual(["content.mp4", "entry.json", "out"]);
    });

    it("copies every one of its Sources from it when another recording takes the old name between two tracks", async () => {
      const from = recording("Meeting.mp4", MIXED), to = path.join(dir, "Demo.mp4"), other = recording("Other.mp4", MIXED);
      let tracks = 0;
      reads(async () => {
        if (++tracks !== 2) return;
        await rename(from, to);
        runner.descriptions.set(to, MIXED);
        await sharing.sweep(dir);
        await rename(other, from);
      });
      sharing.prepare(from, "sources");
      await settle();
      expect(await contents(to, "sources")).toEqual(Array(4).fill("the bytes of Meeting.mp4"));
    });

    it("makes it when it is renamed and back before the worker opened the file", async () => {
      const from = recording("Meeting.mp4"), away = path.join(dir, "Demo.mp4");
      edits.set(from, { removed: [[0, 9000]] });
      let tried = false;
      reads(async (source) => {
        if (tried) return;
        tried = true;
        await rename(from, away);
        const missing = !fs.existsSync(source);
        await rename(away, from);
        if (missing) throw new ExportFailure("read_failed", "no such file");
      });
      sharing.prepare(from);
      await settle();
      expect(sharing.videoState(from), "not shown as failed").toBeUndefined();
      expect(await contents(from, "video")).toEqual(["the bytes of Meeting.mp4"]);
    });
  });

  it("is given up at once, and made again, when it is read by its path", async () => {
    noLinks = true;
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(from);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    await rename(from, to);
    expect(runner.calls.filter((call) => call.type === "cancel")).toHaveLength(1);
    await settle();
    expect(exports()).toMatchObject([{ request: { source: from } }, { request: { source: to } }]);
    expect(await sharing.handOut(to, "video")).toMatchObject(made);
  });

  it("is made of itself when another recording takes its old name before the cache links to it", async () => {
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4"), other = recording("Other.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    edits.set(other, { removed: [[0, 18000]] });
    linking = async () => {
      linking = undefined;
      await rename(from, to);
      await rename(other, from);
    };
    sharing.prepare(from);
    await settle();
    expect(await sharing.handOut(to, "video")).toMatchObject(made);
    expect(await contents(to, "video")).toEqual(["rendered the bytes of Meeting.mp4"]);
  });

  it.each([false, true])("starts nothing when the edit view opens as the cache links to it (no hard links: %s)", async (without) => {
    noLinks = without;
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    linking = async () => {
      linking = undefined;
      paused = "editing";
      sharing.yield("the edit view opened");
    };
    sharing.prepare(file);
    await settle();
    expect(exports()).toEqual([]);
    expect(fs.readdirSync(cache.root), "nothing half-made is left").toEqual([]);
    paused = undefined;
    sharing.resume();
    await settle();
    expect(await sharing.handOut(file, "video")).toMatchObject(made);
  });

  it.each([
    ["its Video", "video", 1, false], ["its Video", "video", 1, true],
    ["the Video its Sound is made from", "sound", 2, false], ["the Video its Sound is made from", "sound", 2, true],
  ] as const)("makes %s once from its new path when it is renamed before the cache links to it (%s, link %i, no hard links: %s)", async (_what, kind, nth, without) => {
    noLinks = without;
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    let links = 0;
    linking = async () => { if (++links === nth) await rename(from, to); };
    sharing.prepare(from, kind);
    await settle();
    expect(await sharing.handOut(to, kind)).toMatchObject(made);
    expect(await contents(to, "video")).toEqual(["rendered the bytes of Meeting.mp4"]);
    expect(exports()).toHaveLength(1);
  });

  it("never gives another recording that takes the old name as its Original", async () => {
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4"), other = recording("Other.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    edits.set(other, { removed: [[0, 18000]] });
    linking = async () => {
      linking = undefined;
      await rename(from, to);
      await rename(other, from);
    };
    await expect(sharing.handOut(from, "original")).rejects.toThrow("another file");
    const given = await sharing.handOut(to, "original") as { file: string };
    expect(fs.readFileSync(given.file, "utf8")).toBe("the bytes of Meeting.mp4");
  });

  it("keeps the recording's link out of the finished version when it cannot be removed", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    const rm = fs.promises.rm.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (fs.existsSync(path.join(String(target), "source.mp4"))) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return rm(target, options);
    });
    try { sharing.prepare(file); await settle(); } finally { spy.mockRestore(); }
    expect(await sharing.handOut(file, "video")).toMatchObject(made);
    expect(fs.statSync(file).nlink).toBe(2);
    const next = new VersionCache({ root: cache.root, log: () => undefined });
    await next.scan();
    expect(next.sources()).toEqual(new Set([file]));
    expect(fs.statSync(file).nlink, "the next launch removes it").toBe(1);
  });

  it("leaves another recording's versions to it when it takes the name of one deleted as its version is put into place", async () => {
    const file = recording("Meeting.mp4"), other = recording("Other.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    edits.set(other, { removed: [[0, 18000]] });
    sharing.prepare(other);
    await settle();
    const move = fs.promises.rename.bind(fs.promises);
    let deleted = false;
    const spy = vi.spyOn(fs.promises, "rename").mockImplementation(async (a, b) => {
      if (!deleted && path.basename(String(a)).startsWith(".part-")) {
        deleted = true;
        fs.unlinkSync(file);
        await sharing.removed(file);
        await rename(other, file);
      }
      return move(a, b);
    });
    try { sharing.prepare(file); await settle(); } finally { spy.mockRestore(); }
    expect(cache.sources()).toEqual(new Set([file]));
    expect(await contents(file, "video")).toEqual(["rendered the bytes of Other.mp4"]);
    expect(exports(), "the other's was made once").toHaveLength(2);
    expect(fs.readdirSync(cache.root), "and it alone is kept").toHaveLength(1);
  });

  it("is found by a rename that comes while its category's is still being written", async () => {
    fs.mkdirSync(path.join(dir, "Talks"));
    const sibling = recording("Talks/Intro.mp4"), from = recording("Talks/Meeting.mp4");
    const lessons = path.join(dir, "Lessons"), moved = path.join(lessons, "Meeting.mp4"), to = path.join(lessons, "Demo.mp4");
    edits.set(sibling, { removed: [[0, 9000]] });
    edits.set(from, { removed: [[0, 9000]] });
    sharing.prepare(sibling);
    await settle();
    runner.hold = { release: () => undefined };
    sharing.prepare(from);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    runner.hold?.progress?.(0.8);
    const category = sharing.during(async () => {
      fs.renameSync(path.join(dir, "Talks"), lessons);
      edits.set(moved, edits.get(from)!);
      await sharing.folderMoved(path.join(dir, "Talks"), lessons);
    });
    await rename(moved, to);
    await category;
    await sharing.sweep(dir);
    expect(sharing.videoState(to)).toEqual(preparing(0.8));
    runner.release();
    await settle();
    expect(await sharing.handOut(to, "video")).toMatchObject(made);
    expect(exports()).toHaveLength(2);
  });

  it("goes on when it is held before it says how far it is, and renamed meanwhile", async () => {
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(from);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    sharing.pace({ held: "Low Power Mode", careful: false });
    await rename(from, to);
    await sharing.sweep(dir);
    sharing.pace({ careful: false });
    runner.release();
    await settle();
    expect(await sharing.handOut(to, "video")).toMatchObject(made);
    expect(exports()).toHaveLength(1);
  });

  it("goes on when only the case of its name changes", async () => {
    const from = recording("meeting.mp4"), to = path.join(dir, "Meeting.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(from);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    await rename(from, to);
    await sharing.sweep(dir);
    runner.release();
    await settle();
    expect(await sharing.handOut(to, "video")).toMatchObject(made);
    expect(exports()).toHaveLength(1);
  });

  it("is not taken for the plain recording of another category that takes its category's name while the worker is asked what it is", async () => {
    const talks = path.join(dir, "Talks"), lessons = path.join(dir, "Lessons"), others = path.join(dir, "Others");
    fs.mkdirSync(talks);
    fs.mkdirSync(others);
    const from = recording("Talks/Meeting.mp4", MIXED), to = path.join(lessons, "Meeting.mp4");
    recording("Others/Meeting.mp4");
    unread.add(from);
    unread.add(to);
    const folder = (a: string, b: string): Promise<void> => sharing.during(async () => { fs.renameSync(a, b); await sharing.folderMoved(a, b); });
    const inspect = runner.inspect.bind(runner);
    let swapped = false;
    runner.inspect = async (request) => {
      if (!swapped) {
        swapped = true;
        await folder(talks, lessons);
        await folder(others, talks);
        runner.descriptions.delete(from);
        runner.descriptions.set(to, MIXED);
        sharing.pace({ held: "the Mac is hot", careful: false });
      }
      return inspect(request);
    };
    await sharing.handOut(from, "video");
    expect(await sharing.handOut(to, "video"), "not the recording itself, with its camera and every sound apart").toEqual({ preparing: true });
  });

  it.each(["its edit is looked for", "the worker is asked what it is"])("is not taken for the plain recording that takes its old name while %s", async (when) => {
    const from = recording("Meeting.mp4", MIXED), to = path.join(dir, "Demo.mp4"), other = recording("Plain.mp4");
    unread.add(from);
    unread.add(to);
    const swap = async (): Promise<void> => {
      await rename(from, to);
      fs.renameSync(other, from);
      runner.descriptions.delete(from);
      runner.descriptions.set(to, MIXED);
      // It is not looked at again for now, so the hand-out below has only what was kept of this look.
      sharing.pace({ held: "the Mac is hot", careful: false });
    };
    let open!: () => void;
    if (when.startsWith("its")) loadGate = { entered: false, open: new Promise<void>((resolve) => { open = resolve; }), release: () => open() };
    const inspect = runner.inspect.bind(runner);
    let asked = false;
    runner.inspect = async (request) => {
      if (!asked && !open) await swap();
      asked = true;
      return inspect(request);
    };
    sharing.prepare(from);
    if (open) {
      await vi.waitFor(() => expect(loadGate?.entered).toBe(true));
      loadGate = undefined;
      await swap();
      open();
    }
    await vi.waitFor(() => expect(asked).toBe(true));
    await settle();
    expect(await sharing.handOut(to, "video"), "not the recording itself, with its camera and every sound apart").toEqual({ preparing: true });
  });

  it("goes on when the rename begins while a sweep is looking for it", async () => {
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(from);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    runner.hold?.progress?.(0.5);
    const stat = fs.promises.stat.bind(fs.promises);
    let renamed: Promise<void> | undefined;
    const spy = vi.spyOn(fs.promises, "stat").mockImplementation(((file: string) => {
      // The file leaves as the sweep looks; its versions follow a moment later.
      if (file === from) renamed ??= sharing.during(async () => {
        fs.renameSync(from, to);
        await tick();
        edits.set(to, edits.get(from)!);
        await sharing.moved(from, to);
      });
      return stat(file);
    }) as typeof fs.promises.stat);
    try { await sharing.sweep(dir); } finally { spy.mockRestore(); }
    await renamed;
    expect(sharing.videoState(to)).toEqual(preparing(0.5));
    runner.release();
    await settle();
    expect(await sharing.handOut(to, "video")).toMatchObject(made);
    expect(exports()).toHaveLength(1);
  });

  it("leaves the versions of a recording that takes the old name to it, as the renamed one's is put into place", async () => {
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4"), other = recording("Other.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    edits.set(other, { removed: [[0, 18000]] });
    sharing.prepare(other);
    await settle();
    const others = [...cache.sources()];
    expect(others).toEqual([other]);
    // Both renames land while the entry's folder is put into place.
    const move = fs.promises.rename.bind(fs.promises);
    let swapped = false;
    const spy = vi.spyOn(fs.promises, "rename").mockImplementation(async (a, b) => {
      if (!swapped && path.basename(String(a)).startsWith(".part-")) {
        swapped = true;
        await rename(from, to);
        await rename(other, from);
      }
      return move(a, b);
    });
    try { sharing.prepare(from); await settle(); } finally { spy.mockRestore(); }
    expect(cache.sources()).toEqual(new Set([to, from]));
    await sharing.removed(to);
    expect(cache.sources(), "deleting the renamed one takes only its own").toEqual(new Set([from]));
    expect(await sharing.handOut(from, "video")).toMatchObject(made);
  });

  it("keeps nothing of one deleted after it was renamed", async () => {
    const from = recording("Meeting.mp4"), to = path.join(dir, "Demo.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(from);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    await rename(from, to);
    fs.unlinkSync(to);
    await sharing.removed(to);
    await settle();
    expect(sharing.working).toBe(false);
    expect(sharing.shareStates().size).toBe(0);
    expect(cache.sources()).toEqual(new Set());
    expect(exports()).toHaveLength(1);
  });
});

describe("preparing alongside what the person does (D2)", () => {
  it("waits while something pauses it, and starts once resumed", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    paused = "recording";
    sharing.prepare(file);
    await settle();
    expect(runner.calls).toEqual([]);
    expect(sharing.videoState(file)).toEqual(preparing(0));
    paused = undefined;
    sharing.resume();
    await settle();
    expect(sharing.videoState(file)).toBeUndefined();
    expect(await sharing.handOut(file, "video")).toMatchObject({ file: expect.any(String) });
  });

  it("shows a Video's progress back at the start when the engine renders it again in software", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(file);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    runner.hold?.progress?.(0.9);
    const before = changes;
    // Within the quarter second a step waits for, the start again still draws at once.
    runner.hold?.progress?.(0);
    expect(changes - before).toBe(1);
    expect(sharing.videoState(file)).toEqual(preparing(0));
    runner.hold?.progress?.(0.2);
    expect(sharing.videoState(file)).toEqual(preparing(0.2));
    runner.release();
    await settle();
  });

  it("draws a version's progress at most four times a second, while its state reads the latest at once", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(file);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    const before = changes;
    // A short recording's steps arrive many to the frame: the first draws, the rest wait for the next quarter second.
    for (let step = 1; step <= 50; step++) runner.hold?.progress?.(step / 100);
    expect(changes - before).toBe(1);
    expect(sharing.videoState(file)).toEqual(preparing(0.5));
    runner.release();
    // Its end draws at once.
    await vi.waitFor(() => expect(sharing.videoState(file)).toBeUndefined());
    expect(changes - before).toBeGreaterThan(1);
  });

  it("cancels a Video being made when the edit view opens, and makes it again from the start afterwards", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(file);
    // Under a loaded runner the export may take longer than a few turns to begin.
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    runner.hold?.progress?.(0.4);
    // Progress is shown on the card as a fraction.
    expect(sharing.videoState(file)).toEqual(preparing(0.4));
    paused = "editing";
    sharing.yield("the edit view opened");
    await settle();
    await vi.waitFor(() => expect(sharing.videoState(file)).toEqual(preparing(0)));
    expect(runner.calls.map((call) => call.type)).toContain("cancel");
    expect(sharing.videoState(file)).toEqual(preparing(0));
    expect(fs.readdirSync(cache.root), "nothing half-made is left").toEqual([]);
    paused = undefined;
    sharing.resume();
    await settle();
    expect(runner.calls.filter((call) => call.type === "export")).toHaveLength(2);
    expect(await sharing.handOut(file, "video")).toMatchObject({ file: expect.any(String) });
  });

  it("holds a Video being made where it is while the governor says so, starts none meanwhile, and goes on (plan 100 step 4)", async () => {
    const file = recording("Meeting.mp4");
    const next = recording("Talk.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    edits.set(next, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(file);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    runner.hold?.progress?.(0.4);
    sharing.pace({ held: "a recording's health", careful: true });
    expect(runner.paced.at(-1)).toEqual({ held: true, careful: true });
    sharing.prepare(next);
    // The Video being made keeps what it made; nothing is cancelled.
    runner.release();
    await tick();
    expect(runner.calls.map((call) => call.type)).not.toContain("cancel");
    expect(runner.calls.filter((call) => call.type === "export"), "none starts while held").toHaveLength(1);
    expect(sharing.videoState(next)).toEqual(preparing(0));
    sharing.pace({ careful: true });
    expect(runner.paced.at(-1)).toEqual({ held: false, careful: true });
    await settle();
    expect(runner.calls.filter((call) => call.type === "export")).toHaveLength(2);
    expect(await sharing.handOut(next, "video")).toMatchObject({ file: expect.any(String) });
  });

  it("says so when a held version waiting to be made goes with its recording, leaving no work (Codex F2)", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    sharing.pace({ held: "Low Power Mode", careful: false });
    sharing.prepare(file);
    expect(sharing.working).toBe(true);
    const before = changes;
    await sharing.removed(file);
    expect(sharing.working).toBe(false);
    expect(changes).toBeGreaterThan(before);
  });

  it("says when a Video could not be made, and tries again when asked", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    runner.fail = true;
    sharing.prepare(file);
    await settle();
    expect(sharing.videoState(file)).toEqual({ state: "failed" });
    expect(sharing.videoStates().get(file)).toEqual({ state: "failed" });
    runner.fail = false;
    expect(await sharing.handOut(file, "video")).toEqual({ preparing: true });
    await settle();
    expect(sharing.videoState(file)).toBeUndefined();
  });

  it("drops a recording's versions when it is deleted or leaves the folder, and follows one renamed", async () => {
    const a = recording("A.mp4"), b = recording("B.mp4");
    edits.set(a, { removed: [[0, 9000]] });
    edits.set(b, { removed: [[0, 9000]] });
    sharing.prepare(a);
    sharing.prepare(b);
    await settle();
    expect(cache.size()).toBeGreaterThan(0);
    await sharing.removed(a);
    expect(cache.sources()).toEqual(new Set([b]));
    const renamed = path.join(dir, "C.mp4");
    fs.renameSync(b, renamed);
    edits.set(renamed, edits.get(b)!);
    await sharing.moved(b, renamed);
    expect(await sharing.handOut(renamed, "video"), "its Video followed it, made for the same bytes and edit").toMatchObject({ file: expect.stringMatching(/C \(edited\)\.mp4$/) });
    expect(runner.calls.filter((call) => call.type === "export")).toHaveLength(2);
    expect((await sourceIdentity(renamed)).size).toBeGreaterThan(0);
  });

  it("keeps nothing made from a recording deleted while its version was being put into place (Codex F3)", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    const commit = cache.commit.bind(cache);
    let deleted = false;
    cache.commit = async (...args) => {
      if (!deleted) { deleted = true; await sharing.removed(file); }
      return commit(...args);
    };
    sharing.prepare(file);
    await settle();
    expect(cache.sources()).toEqual(new Set());
    expect(fs.readdirSync(cache.root)).toEqual([]);
    expect(sharing.videoState(file)).toBeUndefined();
  });

  it("waits for a rename in the tab before a drag or a listing reads the new path (Codex pass 2)", async () => {
    const from = recording("Old.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    sharing.prepare(from);
    await settle();
    const to = path.join(dir, "New.mp4");
    let finish!: () => void;
    const renamed = sharing.during(async () => {
      fs.renameSync(from, to);
      // The listing has the new card already; its edit follows a moment later.
      await new Promise<void>((resolve) => { finish = resolve; });
      edits.set(to, edits.get(from)!);
      await sharing.moved(from, to);
    });
    await tick();
    const given = sharing.handOut(to, "video");
    const swept = sharing.sweep(dir);
    await tick();
    finish();
    await renamed;
    await swept;
    expect(await given).toMatchObject({ file: expect.stringMatching(/New \(edited\)\.mp4$/) });
    expect(cache.sources(), "the old path is not taken for a deleted recording").toEqual(new Set([to]));
    expect(runner.calls.filter((call) => call.type === "export")).toHaveLength(1);
  });

  it("carries a category's versions to its new name", async () => {
    fs.mkdirSync(path.join(dir, "Talks"));
    const from = path.join(dir, "Talks", "A.mp4");
    fs.writeFileSync(from, "a");
    edits.set(from, { removed: [[0, 9000]] });
    sharing.prepare(from);
    await settle();
    fs.renameSync(path.join(dir, "Talks"), path.join(dir, "Demos"));
    await sharing.folderMoved(path.join(dir, "Talks"), path.join(dir, "Demos"));
    expect(cache.sources()).toEqual(new Set([path.join(dir, "Demos", "A.mp4")]));
  });

  it("keeps versions only of recordings in the output folder: none of one gone, only those handed out of one left behind", async () => {
    const gone = recording("Gone.mp4"), held = recording("Held.mp4"), unheld = recording("Unheld.mp4");
    for (const file of [gone, held, unheld]) { edits.set(file, { removed: [[0, 9000]] }); sharing.prepare(file); }
    await settle();
    expect(await sharing.handOut(held, "video")).toMatchObject({ file: expect.any(String) });
    fs.rmSync(gone);
    // The output folder is now another: the two still on disk are no longer in the Recordings tab.
    await sharing.sweep(path.join(dir, "elsewhere"));
    expect(cache.sources(), "handed out within the day: a page may still read it").toEqual(new Set([held]));
    await sharing.sweep(dir);
    expect(cache.sources()).toEqual(new Set([held]));
  });

  it("ends for good the preparation of a recording that left the output folder, waiting or running (Codex review)", async () => {
    const running = recording("Running.mp4"), waiting = recording("Waiting.mp4");
    edits.set(running, { removed: [[0, 9000]] });
    edits.set(waiting, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(running);
    sharing.prepare(waiting);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    await sharing.sweep(path.join(dir, "elsewhere"));
    await settle();
    expect(sharing.videoState(running)).toBeUndefined();
    expect(sharing.videoState(waiting)).toBeUndefined();
    expect(runner.calls.filter((call) => call.type === "export")).toHaveLength(1);
    expect(cache.sources()).toEqual(new Set());
  });

  it("makes nothing for a version that is the recording itself", async () => {
    const plain = recording("Plain.mp4");
    sharing.prepare(plain);
    await settle();
    expect(runner.calls.map((call) => call.type)).toEqual(["inspect"]);
    expect(cache.size()).toBe(0);
  });

  it("ends a Video being made at quit", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    runner.hold = { release: () => undefined };
    sharing.prepare(file);
    await vi.waitFor(() => expect(runner.hold?.progress).toBeDefined());
    // As index.ts does at quit: preparing is paused, so the Video cancelled is not made again.
    paused = "quitting";
    await sharing.shutdown(500);
    expect(runner.calls.map((call) => call.type)).toContain("cancel");
    expect(fs.readdirSync(cache.root)).toEqual([]);
  });
});

describe("a version cancelled, step by step", () => {
  /** Holds the first task given to it until `go`. */
  function gate() {
    let reach!: () => void, open!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { reached, go: () => open(), at: async <T>(task: () => Promise<T>): Promise<T> => { reach(); await opened; return task(); } };
  }
  type Gate = ReturnType<typeof gate>;
  const count = (type: string): number => runner.calls.filter((call) => call.type === type).length;
  const first = (method: "inspect" | "export" | "copyTracks", nth = 1) => (held: Gate): void => {
    const real = runner[method].bind(runner) as (...args: unknown[]) => Promise<unknown>;
    let calls = 0;
    vi.spyOn(runner, method).mockImplementation(((...args: unknown[]) => (++calls === nth ? held.at(() => real(...args)) : real(...args))) as never);
  };

  /** Each step of making one. `asked`: whether the worker is asked to stop. */
  const steps: Array<{ step: string; kind: "video" | "sound" | "sources"; asked: number; hold(held: Gate): void }> = [
    { step: "its edit is looked for", kind: "video", asked: 0, hold: (held) => {
      // Reached as the edit store is asked, not before.
      loadGate = { entered: false, get open() { return held.at(async () => undefined); }, release: () => undefined };
    } },
    { step: "the worker says what it holds", kind: "video", asked: 0, hold: first("inspect") },
    { step: "its folder is made", kind: "video", asked: 0, hold: (held) => {
      const begin = cache.begin.bind(cache);
      vi.spyOn(cache, "begin").mockImplementationOnce((key) => held.at(() => begin(key)));
    } },
    { step: "the recording is linked to", kind: "video", asked: 0, hold: (held) => { linking = () => held.at(async () => undefined); } },
    { step: "its Video is rendered", kind: "video", asked: 1, hold: first("export") },
    { step: "the Video its sound comes from is rendered", kind: "sound", asked: 1, hold: first("export") },
    { step: "its sound is copied out of its Video", kind: "sound", asked: 1, hold: first("copyTracks") },
    { step: "the second of its sources is copied", kind: "sources", asked: 1, hold: first("copyTracks", 2) },
  ];
  const parts = (): string[] => (fs.existsSync(cache.root) ? fs.readdirSync(cache.root).filter((name) => name.startsWith(".part-")) : []);

  for (const { step, kind, asked, hold } of steps) {
    it(`while ${step}: nothing half-made is left, and it is made once nothing pauses it`, async () => {
      const file = recording("Talk.mp4", MIXED);
      edits.set(file, { removed: [[0, 9000]] });
      const held = gate();
      hold(held);
      sharing.prepare(file, kind);
      await held.reached;
      paused = "editing";
      sharing.yield("the edit view opened");
      sharing.yield("a recording is being recovered");
      // The step under way ends by itself first: nothing is removed from under it.
      expect(sharing.working).toBe(true);
      linking = undefined;
      held.go();
      await sharing.idle();
      loadGate = undefined;
      expect([count("cancel"), parts(), sharing.versionStates(file)[kind]]).toEqual([asked, [], preparing(0)]);
      paused = undefined;
      sharing.resume();
      await sharing.idle();
      expect(sharing.versionStates(file)[kind]).toBeUndefined();
      expect(await sharing.handOut(file, kind)).toMatchObject({ file: expect.any(String) });
      expect(parts()).toEqual([]);
    });

    it(`by quit while ${step}: it waits for the clean-up and makes nothing again`, async () => {
      const file = recording("Talk.mp4", MIXED);
      edits.set(file, { removed: [[0, 9000]] });
      const held = gate();
      hold(held);
      sharing.prepare(file, kind);
      await held.reached;
      let over = false;
      const quitting = sharing.shutdown().then(() => { over = true; });
      await tick();
      expect(over).toBe(false);
      paused = "quitting";
      linking = undefined;
      held.go();
      await quitting;
      expect([count("cancel"), parts()]).toEqual([asked, []]);
    });
  }

  it("as it is put into place: it is kept, and not made again", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    const held = gate(), commit = cache.commit.bind(cache);
    vi.spyOn(cache, "commit").mockImplementationOnce((...args) => held.at(() => commit(...args)));
    sharing.prepare(file);
    await held.reached;
    sharing.yield("the edit view opened");
    held.go();
    await sharing.idle();
    expect(sharing.videoState(file)).toBeUndefined();
    expect(await sharing.handOut(file, "video")).toMatchObject({ file: expect.any(String) });
    expect(count("export")).toBe(1);
  });

  it("is not waited for past quit's bound when a volume stops answering", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    const held = gate(), begin = cache.begin.bind(cache);
    vi.spyOn(cache, "begin").mockImplementationOnce((key) => held.at(() => begin(key)));
    sharing.prepare(file);
    await held.reached;
    paused = "quitting";
    await sharing.shutdown(1);
    expect(sharing.working).toBe(true);
    held.go();
    await sharing.idle();
    expect(parts()).toEqual([]);
  });

  it("goes on to the next version when the cards cannot be drawn as one ends", async () => {
    const [one, two] = [recording("One.mp4"), recording("Two.mp4")];
    for (const file of [one, two]) edits.set(file, { removed: [[0, 9000]] });
    let thrown = 0;
    drawing = () => {
      // As the first ends: no longer made, nor waiting.
      if (thrown || sharing.videoState(one)) return;
      thrown++;
      throw new Error("cannot draw");
    };
    sharing.prepare(one);
    sharing.prepare(two);
    await vi.waitFor(() => expect(sharing.working).toBe(false));
    expect(thrown).toBe(1);
    for (const file of [one, two]) expect(await sharing.handOut(file, "video")).toMatchObject({ file: expect.any(String) });
    expect(count("export")).toBe(2);
  });

  it("goes on to the next version when the log cannot be written as one fails", async () => {
    const [one, two] = [recording("One.mp4"), recording("Two.mp4")];
    for (const file of [one, two]) edits.set(file, { removed: [[0, 9000]] });
    vi.spyOn(runner, "export").mockRejectedValueOnce(new ExportFailure("encode_failed", "the encoder refused"));
    vi.spyOn(logs, "push").mockImplementation(() => { throw new Error("the disk is full"); });
    sharing.prepare(one);
    sharing.prepare(two);
    await vi.waitFor(() => expect(sharing.working).toBe(false));
    vi.mocked(logs.push).mockRestore();
    expect(sharing.videoState(one)).toEqual({ state: "failed" });
    expect(await sharing.handOut(two, "video")).toMatchObject({ file: expect.any(String) });
  });

  it("asks nothing of the worker for a recording renamed once it has answered", async () => {
    const from = recording("Meeting.mp4"), to = path.join(dir, "Renamed.mp4");
    edits.set(from, { removed: [[0, 9000]] });
    noLinks = true;
    let finish!: () => void;
    const moving = new Promise<void>((resolve) => { finish = resolve; });
    const render = runner.export.bind(runner);
    let during: Promise<void> | undefined;
    vi.spyOn(runner, "export").mockImplementationOnce(async (...args) => {
      const result = await render(...args);
      // The rename is under way as the worker answers, and the versions hear of it only after.
      during = sharing.during(async () => {
        fs.renameSync(from, to);
        edits.set(to, { removed: [[0, 9000]] });
        await moving;
        await sharing.moved(from, to);
      });
      return result;
    });
    sharing.prepare(from);
    await vi.waitFor(() => expect(during).toBeDefined());
    await tick();
    finish();
    await during;
    await vi.waitFor(() => expect(sharing.working).toBe(false));
    expect([count("cancel"), count("export")]).toEqual([0, 2]);
    expect(await sharing.handOut(to, "video")).toMatchObject({ file: expect.any(String) });
  });

  it("removes only the folder the recording was linked in once it is put into place", async () => {
    const file = recording("Meeting.mp4");
    edits.set(file, { removed: [[0, 9000]] });
    const abandon = vi.spyOn(cache, "abandon");
    expect(await sharing.handOut(file, "original")).toMatchObject({ file: expect.any(String) });
    expect(abandon).toHaveBeenCalledTimes(0);
    sharing.prepare(file);
    await sharing.idle();
    expect(abandon).toHaveBeenCalledTimes(1);
    expect(parts()).toEqual([]);
  });
});
