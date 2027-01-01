import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENGTHS_PUBLISH_MS, MoveFailure, RecordingsLibrary, type LibraryDeps, THUMBNAILS_AT_ONCE, THUMBNAILS_KEPT, UNDO_TRASH_MS, WATCH_SETTLE_MS, fileId, isFolderName, isListedName, listsAgain, parseRange, relists, stampedTime } from "./recordings-library";
import { formatTimestamp } from "../recording/recording-name";
import { sourceIdentity } from "../editing/edit-store";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "recordstuff-library-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function setup(extra: Partial<LibraryDeps> = {}) {
  const changed = vi.fn();
  const deps = {
    ...extra,
    dir: () => dir, changed, log: vi.fn(),
    thumbnail: vi.fn(async (_file: string): Promise<Buffer | undefined> => Buffer.from("jpeg")),
    trash: vi.fn(async (file: string) => fs.rmSync(file)),
    open: vi.fn(async () => ""), reveal: vi.fn(),
  };
  return { library: new RecordingsLibrary(deps), deps, changed };
}
const touch = (name: string, bytes = "0123456789"): string => { const file = path.join(dir, name); fs.writeFileSync(file, bytes); return file; };

describe("names", () => {
  it("lists finished videos only, and reads the app's own timestamp", () => {
    expect(["a.mp4", "B.MOV", "c.m4v", "2026-10-04 14-02-11.mp4"].every(isListedName)).toBe(true);
    expect(["2026-10-04 14-02-11.recording.mp4", ".hidden.mp4", "notes.txt", "clip.webm"].some(isListedName)).toBe(false);
    expect(stampedTime("2026-10-04 14-02-11-2.mp4")).toBe(new Date(2026, 9, 4, 14, 2, 11).getTime());
    expect(stampedTime("Product demo.mp4")).toBeUndefined();
    // An editable recording's marker (plan 100, D3), numbered or not.
    expect(stampedTime("2026-10-04 14-02-11.recordstuff.mp4")).toBe(new Date(2026, 9, 4, 14, 2, 11).getTime());
    expect(stampedTime("2026-10-04 14-02-11-2.recordstuff.mp4")).toBe(new Date(2026, 9, 4, 14, 2, 11).getTime());
    // A name lengthened after its stamp keeps the stamp's time (2026-10-26), an export's ending included; the stamp
    // must stand apart, so a longer number is not read as one.
    const at = new Date(2026, 9, 26, 16, 11, 53).getTime();
    for (const name of ["2026-10-26 16-11-53 UX-test.mp4", "2026-10-26 16-11-53 (edited 2).mp4", "2026-10-26 16-11-53（已編輯）.mp4", "2026-10-26 16-11-53-2 Demo.mp4"])
      expect(stampedTime(name), name).toBe(at);
    for (const name of ["2026-10-26 16-11-534.mp4", "2026-10-26 16-11-53x.mp4", "Demo 2026-10-26 16-11-53.mp4"])
      expect(stampedTime(name), name).toBeUndefined();
    expect(fileId("/a/b.mp4")).toBe(fileId("/a/b.mp4"));
    expect(fileId("/a/b.mp4")).not.toBe(fileId("/a/c.mp4"));
  });
  it("reads back the names the recorder writes, and never lists the one it is still writing (recorder.ts openUniqueWriter)", () => {
    const started = new Date(2026, 0, 2, 3, 4, 5);
    const stamp = formatTimestamp(started);
    for (const name of [`${stamp}.mp4`, `${stamp}-2.mp4`]) {
      expect(isListedName(name)).toBe(true);
      expect(stampedTime(name)).toBe(started.getTime());
    }
    expect(isListedName(`${stamp}.recording.mp4`)).toBe(false);
    expect(isListedName(`${stamp}-2.recording.mp4`)).toBe(false);
  });
  it("serves start-end, open-ended and suffix byte ranges, and refuses one past the end", () => {
    expect([parseRange("bytes=0-1", 10), parseRange("bytes=4-", 10), parseRange("bytes=-3", 10), parseRange("bytes=8-99", 10)])
      .toEqual([{ start: 0, end: 1 }, { start: 4, end: 9 }, { start: 7, end: 9 }, { start: 8, end: 9 }]);
    expect([parseRange("bytes=10-", 10), parseRange("bytes=5-2", 10), parseRange("items=0-1", 10), parseRange("bytes=-", 10)]).toEqual([null, null, null, null]);
    expect([parseRange("bytes=-3", 0), parseRange("bytes=0-", 0)]).toEqual([null, null]);
    expect(parseRange(null, 10)).toBeUndefined();
  });
});

/**
 * Writes `file` until the watched library lists `expected`. On macOS libuv starts the FSEvents stream on its own
 * thread after `fs.watch` returns, so a write right after a watcher is attached can precede the stream and go
 * unseen, more often under load. Each write waits longer than the settle delay, so a retry never keeps resetting it.
 */
async function writeUntilListed(library: RecordingsLibrary, file: string, expected: string[]): Promise<void> {
  const listed = (): boolean => JSON.stringify(library.state.files.map(entry => entry.name)) === JSON.stringify(expected);
  for (let attempt = 0; attempt < 6 && !listed(); attempt++) {
    fs.writeFileSync(file, `x${attempt}`);
    await vi.waitFor(() => { if (!listed()) throw new Error("not listed yet"); }, { timeout: WATCH_SETTLE_MS * 4 }).catch(() => undefined);
  }
  expect(library.state.files.map(entry => entry.name)).toEqual(expected);
}

/** A movie header stating `seconds`, enough for mp4Duration. */
const movieOf = (seconds: number): Buffer => {
  const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const mvhd = Buffer.concat([u32(108), Buffer.from("mvhd"), Buffer.alloc(12), u32(1000), u32(seconds * 1000), Buffer.alloc(80)]);
  return Buffer.concat([u32(mvhd.length + 8), Buffer.from("moov"), mvhd]);
};

describe("RecordingsLibrary", () => {
  it("resolves a refresh with the listing, before any length is read, and publishes the lengths after (review pass 1, F2)", async () => {
    fs.writeFileSync(path.join(dir, "a.mp4"), movieOf(2));
    const { library, changed } = setup();
    await library.refresh();
    expect(library.state.files.map(file => [file.name, file.duration])).toEqual([["a.mp4", undefined]]);
    expect(changed).toHaveBeenCalledTimes(1);
    await library.lengths;
    expect(library.state.files[0]!.duration).toBe(2);
    expect(changed).toHaveBeenCalledTimes(2);
    // Known lengths are kept on the next listing, which then reads nothing.
    await library.refresh(); await library.lengths;
    expect(library.state.files[0]!.duration).toBe(2);
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it("publishes lengths read so far while a long folder is still being read, then the rest at the end", async () => {
    for (const seconds of [1, 2, 3]) fs.writeFileSync(path.join(dir, `2026-10-0${seconds} 09-00-00.mp4`), movieOf(seconds));
    let clock = 0;
    const changed = vi.fn();
    const library = new RecordingsLibrary({
      dir: () => dir, changed, log: vi.fn(), thumbnail: vi.fn(), trash: vi.fn(), open: vi.fn(), reveal: vi.fn(),
      // Each read takes longer than the publishing interval.
      now: () => (clock += LENGTHS_PUBLISH_MS),
    });
    const seen: (number | undefined)[][] = [];
    changed.mockImplementation(() => seen.push(library.state.files.map(file => file.duration).sort()));
    await library.refresh(); await library.lengths;
    // The listing (newest first), then after each of the first two reads, then the last one once at the end.
    expect(seen).toEqual([[undefined, undefined, undefined], [3, undefined, undefined], [2, 3, undefined], [1, 2, 3]]);
  });

  it("stops reading lengths when the window closes, and reads only the rest on the next listing", async () => {
    for (const seconds of [1, 2, 3]) fs.writeFileSync(path.join(dir, `2026-10-0${seconds} 09-00-00.mp4`), movieOf(seconds));
    let clock = 0;
    const changed = vi.fn();
    const library = new RecordingsLibrary({
      dir: () => dir, changed, log: vi.fn(), thumbnail: vi.fn(), trash: vi.fn(), open: vi.fn(), reveal: vi.fn(),
      now: () => (clock += LENGTHS_PUBLISH_MS),
    });
    const seen: (number | undefined)[][] = [];
    // The window closes as the first length is published.
    changed.mockImplementation(() => {
      seen.push(library.state.files.map(file => file.duration).sort());
      if (seen.length === 2) library.unwatch();
    });
    await library.refresh(); await library.lengths;
    expect(seen).toEqual([[undefined, undefined, undefined], [3, undefined, undefined]]);
    await library.refresh(); await library.lengths;
    expect(seen.at(-1)).toEqual([1, 2, 3]);
  });

  it("lists the folder newest first, skipping a recording still being written and anything not a video", async () => {
    touch("2026-10-03 09-00-00.mp4"); touch("2026-10-04 14-02-11.mp4"); touch("2026-10-04 15-00-00.recording.mp4"); touch("notes.txt");
    fs.mkdirSync(path.join(dir, "folder.mp4"));
    const { library, changed } = setup();
    expect(library.state.loading).toBe(true);
    await library.refresh();
    expect(library.state.files.map(file => file.name)).toEqual(["2026-10-04 14-02-11.mp4", "2026-10-03 09-00-00.mp4"]);
    expect(library.state.files[0]).toMatchObject({ size: 10, recordedAt: new Date(2026, 9, 4, 14, 2, 11).getTime() });
    // Not an MP4 inside, so no length; still listed.
    expect(library.state.files[0]).not.toHaveProperty("duration");
    expect(changed).toHaveBeenCalled();
  });
  it("reports an unreadable folder instead of an empty one", async () => {
    const { library } = setup();
    fs.rmSync(dir, { recursive: true });
    await library.refresh();
    expect(library.state).toMatchObject({ failed: true, loading: false, files: [] });
    fs.mkdirSync(dir);
  });
  it("serves a listed video whole or by range, and nothing for an id it did not list", async () => {
    touch("clip.mp4");
    const { library } = setup();
    await library.refresh();
    const id = library.state.files[0]!.id;
    const whole = await library.handle(new Request(`recordstuff-media://video/${id}`));
    expect([whole.status, whole.headers.get("accept-ranges"), await whole.text()]).toEqual([200, "bytes", "0123456789"]);
    const part = await library.handle(new Request(`recordstuff-media://video/${id}`, { headers: { range: "bytes=2-5" } }));
    expect([part.status, part.headers.get("content-range"), await part.text()]).toEqual([206, "bytes 2-5/10", "2345"]);
    expect((await library.handle(new Request(`recordstuff-media://video/${id}`, { headers: { range: "bytes=20-" } }))).status).toBe(416);
    expect((await library.handle(new Request(`recordstuff-media://video/${fileId("/etc/hosts")}`))).status).toBe(404);
    expect((await library.handle(new Request(`recordstuff-media://other/${id}`))).status).toBe(404);
    const thumb = await library.handle(new Request(`recordstuff-media://thumb/${id}`));
    expect([thumb.status, thumb.headers.get("content-type"), await thumb.text()]).toEqual([200, "image/jpeg", "jpeg"]);
  });
  it("lets the page keep a thumbnail only under the address of the file's current version", async () => {
    touch("clip.mp4");
    const { library } = setup();
    await library.refresh();
    const { id, version } = library.state.files[0]!;
    const cacheControl = async (query: string) =>
      (await library.handle(new Request(`recordstuff-media://thumb/${id}${query}`))).headers.get("cache-control");
    expect(await cacheControl(`?v=${version}`)).toBe("max-age=31536000, immutable");
    expect(await cacheControl("?v=10-0")).toBe("no-cache");
    expect(await cacheControl("")).toBe("no-cache");
  });
  it("makes at most a few thumbnails at once, then the newest asked first", async () => {
    for (let index = 0; index < THUMBNAILS_AT_ONCE + 2; index++) touch(`clip-${index}.mp4`);
    const { library, deps } = setup();
    const pending = new Map<string, { resolve: (jpeg: Buffer) => void; reject: (cause: Error) => void }>();
    let making = 0, most = 0;
    deps.thumbnail.mockImplementation(file => new Promise<Buffer | undefined>((resolve, reject) => {
      making++; most = Math.max(most, making);
      const done = () => { making--; pending.delete(file); };
      pending.set(file, { resolve: jpeg => { done(); resolve(jpeg); }, reject: cause => { done(); reject(cause); } });
    }));
    await library.refresh();
    const files = library.state.files;
    const jpegs = files.map(file => library.thumbnail(file));
    await vi.waitFor(() => expect(deps.thumbnail).toHaveBeenCalledTimes(THUMBNAILS_AT_ONCE));
    pending.get(files[1]!.path)!.resolve(Buffer.from("one"));
    await vi.waitFor(() => expect(deps.thumbnail).toHaveBeenCalledTimes(THUMBNAILS_AT_ONCE + 1));
    // After a fast scroll the newest asked are the cards in view; the ones asked on the way past wait.
    expect(deps.thumbnail).toHaveBeenLastCalledWith(files[THUMBNAILS_AT_ONCE + 1]!.path);
    // A failed one gives up its turn as well.
    pending.get(files[0]!.path)!.reject(new Error("unreadable"));
    await vi.waitFor(() => expect(deps.thumbnail).toHaveBeenCalledTimes(THUMBNAILS_AT_ONCE + 2));
    expect(deps.thumbnail).toHaveBeenLastCalledWith(files[THUMBNAILS_AT_ONCE]!.path);
    for (const { resolve } of [...pending.values()]) resolve(Buffer.from("rest"));
    // The failed one is asked once more after a pause, as a request of its own.
    await vi.waitFor(() => expect(pending.has(files[0]!.path)).toBe(true));
    pending.get(files[0]!.path)!.resolve(Buffer.from("retried"));
    expect((await Promise.all(jpegs)).map(jpeg => jpeg?.toString())).toEqual(["retried", "one", ...Array<string>(THUMBNAILS_AT_ONCE).fill("rest")]);
    expect(most).toBe(THUMBNAILS_AT_ONCE);
  });
  it("asks again for a picture the thumbnailer could not make, once after a pause and on the next request", async () => {
    touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh();
    const file = library.state.files[0]!;
    deps.thumbnail.mockResolvedValueOnce(undefined).mockResolvedValueOnce(Buffer.from("second"));
    expect((await library.thumbnail(file))?.toString()).toBe("second");
    expect(deps.thumbnail).toHaveBeenCalledTimes(2);
    // Made: kept, and not made again.
    expect((await library.thumbnail(file))?.toString()).toBe("second");
    expect(deps.thumbnail).toHaveBeenCalledTimes(2);
    // Two failures leave no picture, and the next request tries again rather than keeping the failure.
    touch("other.mp4"); await library.refresh();
    const other = library.state.files.find(item => item.name === "other.mp4")!;
    deps.thumbnail.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce(Buffer.from("later"));
    expect(await library.thumbnail(other)).toBeUndefined();
    expect((await library.thumbnail(other))?.toString()).toBe("later");
  });
  it("offers a drag only a thumbnail already made for the file's version, never making one", async () => {
    touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh();
    const file = library.state.files[0]!;
    expect(library.madeThumbnail(file)).toBeUndefined();
    expect(deps.thumbnail).not.toHaveBeenCalled();
    const making = library.thumbnail(file);
    // Still being made: nothing yet, rather than a wait.
    expect(library.madeThumbnail(file)).toBeUndefined();
    await making;
    expect(library.madeThumbnail(file)?.toString()).toBe("jpeg");
    expect(library.madeThumbnail({ ...file, version: "other" })).toBeUndefined();
    expect(deps.thumbnail).toHaveBeenCalledTimes(1);
  });
  it("does not let the page keep a picture read after the file changed under its address", async () => {
    const file = touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh();
    const { id, version } = library.state.files[0]!;
    // The picture is read once the file has changed, as when it waited its turn meanwhile.
    deps.thumbnail.mockImplementationOnce(async () => { fs.writeFileSync(file, "longer content now"); return Buffer.from("new"); });
    const thumb = await library.handle(new Request(`recordstuff-media://thumb/${id}?v=${version}`));
    expect([thumb.status, thumb.headers.get("cache-control")]).toEqual([200, "no-cache"]);
  });
  it("makes a renamed file's thumbnail from its new name when the old one was not made yet", async () => {
    for (let index = 0; index < THUMBNAILS_AT_ONCE + 1; index++) touch(`clip-${index}.mp4`);
    const { library, deps } = setup();
    // The first few are held until the rename; every later one reads at once.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    deps.thumbnail.mockImplementation(async file => {
      await held;
      return fs.existsSync(file) ? Buffer.from(path.basename(file)) : undefined;
    });
    await library.refresh();
    const waiting = library.state.files[THUMBNAILS_AT_ONCE]!;
    const jpegs = library.state.files.map(file => library.thumbnail(file));
    await vi.waitFor(() => expect(deps.thumbnail).toHaveBeenCalledTimes(THUMBNAILS_AT_ONCE));
    const renamed = await library.rename(waiting.id, "Renamed");
    expect(renamed).toEqual({ id: fileId(path.join(dir, "Renamed.mp4")) });
    release();
    await Promise.all(jpegs);
    const listed = library.state.files.find(file => file.name === "Renamed.mp4")!;
    expect((await library.thumbnail(listed))?.toString()).toBe("Renamed.mp4");
  });
  it("carries a made thumbnail over to a file's new name", async () => {
    touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh();
    await library.thumbnail(library.state.files[0]!);
    await library.rename(library.state.files[0]!.id, "Renamed");
    await library.thumbnail(library.state.files[0]!);
    expect(deps.thumbnail).toHaveBeenCalledTimes(1);
  });
  it("makes a thumbnail once per version of a file", async () => {
    const file = touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh();
    await library.thumbnail(library.state.files[0]!); await library.thumbnail(library.state.files[0]!);
    expect(deps.thumbnail).toHaveBeenCalledTimes(1);
    fs.writeFileSync(file, "longer content now"); await library.refresh();
    await library.thumbnail(library.state.files[0]!);
    expect(deps.thumbnail).toHaveBeenCalledTimes(2);
  });
  it("reads the folder once more for any number of refreshes asked while it is being read", async () => {
    touch("a.mp4");
    const { library } = setup();
    const readdir = vi.spyOn(fs.promises, "readdir");
    try {
      const first = library.refresh();
      touch("b.mp4");
      const later = [library.refresh(), library.refresh()];
      expect(later[0]).toBe(later[1]);
      await Promise.all([first, ...later]);
      expect(readdir).toHaveBeenCalledTimes(2);
      // The shared listing began after the later requests, so it has what they were made for.
      expect(library.state.files.map(file => file.name).sort()).toEqual(["a.mp4", "b.mp4"]);
      await library.refresh();
      expect(readdir).toHaveBeenCalledTimes(3);
    } finally { readdir.mockRestore(); }
  });
  it("while watched, follows videos added or removed in the folder, ignoring a recording still being written", async () => {
    const { library } = setup();
    await library.refresh();
    library.watch();
    try {
      const readdir = vi.spyOn(fs.promises, "readdir");
      touch("2026-10-04 15-00-00.recording.mp4");
      await new Promise(resolve => setTimeout(resolve, WATCH_SETTLE_MS * 3));
      expect(readdir).not.toHaveBeenCalled();
      readdir.mockRestore();
      const added = path.join(dir, "new.mp4");
      await writeUntilListed(library, added, ["new.mp4"]);
      fs.rmSync(added);
      await vi.waitFor(() => expect(library.state.files).toEqual([]), { timeout: 3000 });
    } finally { library.unwatch(); }
  });
  it("stops watching when unwatched, follows a changed folder, and says once that a folder cannot be watched", async () => {
    let folder = dir;
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "recordstuff-library-other-"));
    const log = vi.fn();
    const library = new RecordingsLibrary({ dir: () => folder, changed: vi.fn(), log,
      thumbnail: vi.fn(async () => undefined), trash: vi.fn(async () => {}), open: vi.fn(async () => ""), reveal: vi.fn() });
    try {
      library.watch(); library.unwatch();
      touch("ignored.mp4");
      await new Promise(resolve => setTimeout(resolve, WATCH_SETTLE_MS * 3));
      expect(library.state.loading).toBe(true);
      library.watch();
      folder = other; await library.refresh();
      await writeUntilListed(library, path.join(other, "there.mp4"), ["there.mp4"]);
      library.unwatch();
      folder = path.join(other, "missing");
      library.watch(); library.watch();
      // Looked at asynchronously, so a folder whose server is gone never holds the main process.
      await vi.waitFor(() => expect(log.mock.calls.filter(([line]) => String(line).includes("cannot watch"))).toHaveLength(1));
      library.watch();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(log.mock.calls.filter(([line]) => String(line).includes("cannot watch"))).toHaveLength(1);
      // Still wanted: once the folder lists, it is followed without another activation (review pass 1, F2).
      fs.mkdirSync(folder);
      await library.refresh();
      await writeUntilListed(library, path.join(folder, "later.mp4"), ["later.mp4"]);
    } finally { library.unwatch(); fs.rmSync(other, { recursive: true, force: true }); }
  });
  it("lists a save or a changed folder only while the window follows the folder", async () => {
    touch("a.mp4");
    const { library } = setup();
    const readdir = vi.spyOn(fs.promises, "readdir");
    try {
      await library.refreshIfWatched();
      expect(readdir).not.toHaveBeenCalled();
      library.watch();
      await library.refreshIfWatched();
      expect(readdir).toHaveBeenCalledTimes(1);
      library.unwatch();
      await library.refreshIfWatched();
      expect(readdir).toHaveBeenCalledTimes(1);
    } finally { readdir.mockRestore(); library.unwatch(); }
  });
  it("never reads the folder synchronously when the window asks to follow it", async () => {
    const { library } = setup();
    const statSync = vi.spyOn(fs, "statSync");
    try {
      library.watch();
      await library.refresh();
      await writeUntilListed(library, path.join(dir, "followed.mp4"), ["followed.mp4"]);
      expect(statSync).not.toHaveBeenCalled();
    } finally { statSync.mockRestore(); library.unwatch(); }
  });
  // macOS watches folders by path (FSEvents), so this passes there either way; on Windows and Linux the watcher holds
  // the folder itself, and the library attaches to the replacement (review pass 2, P2-2).
  it("follows a folder replaced at the same path while watched", async () => {
    const { library } = setup();
    await library.refresh();
    library.watch();
    try {
      fs.rmSync(dir, { recursive: true }); fs.mkdirSync(dir);
      await library.refresh();
      await writeUntilListed(library, path.join(dir, "after.mp4"), ["after.mp4"]);
    } finally { library.unwatch(); }
  });
  it("forgets the length and thumbnail of a file that left the folder", async () => {
    const file = touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh(); await library.lengths;
    const listed = library.state.files[0]!;
    await library.thumbnail(listed);
    fs.rmSync(file); await library.refresh();
    // The same name and content again is a new file to the library: its thumbnail is made afresh.
    const mtime = new Date(Number(listed.version.split("-")[1]));
    fs.writeFileSync(file, "0123456789"); fs.utimesSync(file, mtime, mtime);
    await library.refresh();
    expect(library.state.files[0]!.version).toBe(listed.version);
    await library.thumbnail(library.state.files[0]!);
    expect(deps.thumbnail).toHaveBeenCalledTimes(2);
  });
  it("keeps only the thumbnails shown most recently, making an older one again when it is shown", async () => {
    for (let index = 0; index <= THUMBNAILS_KEPT; index++) touch(`clip-${String(index).padStart(3, "0")}.mp4`);
    const { library, deps } = setup();
    await library.refresh();
    const files = [...library.state.files].sort((a, b) => a.name.localeCompare(b.name));
    for (const file of files.slice(0, THUMBNAILS_KEPT)) await library.thumbnail(file);
    // Shown again, the first becomes the newest, so the one past the limit evicts the second instead.
    await library.thumbnail(files[0]!);
    await library.thumbnail(files[THUMBNAILS_KEPT]!);
    expect(deps.thumbnail).toHaveBeenCalledTimes(THUMBNAILS_KEPT + 1);
    await library.thumbnail(files[0]!);
    expect(deps.thumbnail).toHaveBeenCalledTimes(THUMBNAILS_KEPT + 1);
    await library.thumbnail(files[1]!);
    expect(deps.thumbnail).toHaveBeenCalledTimes(THUMBNAILS_KEPT + 2);
    expect(deps.thumbnail).toHaveBeenLastCalledWith(files[1]!.path);
  });
  it("takes a file off the list at once and moves it to the Trash later; opens and reveals only what it listed", async () => {
    const file = touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh();
    const id = library.state.files[0]!.id;
    expect(await library.act(id, "open")).toBe(true);
    expect(deps.open).toHaveBeenCalledWith(file);
    expect(await library.act(id, "reveal")).toBe(true);
    expect(deps.reveal).toHaveBeenCalledWith(file);
    expect(await library.act(id, "trash")).toBe(true);
    // Off the list, with Undo offered, while the file itself waits.
    expect(library.state.files).toEqual([]);
    expect(library.state.trashed).toEqual({ name: "clip.mp4" });
    expect(fs.existsSync(file)).toBe(true);
    expect(deps.trash).not.toHaveBeenCalled();
    await library.flushTrash();
    expect(deps.trash).toHaveBeenCalledWith(file);
    expect(fs.existsSync(file)).toBe(false);
    expect(library.state.trashed).toBeUndefined();
    expect(await library.act(id, "open")).toBe(false);
    deps.open.mockResolvedValueOnce("no application");
    touch("other.mp4"); await library.refresh();
    expect(await library.act(library.state.files[0]!.id, "open")).toBe(false);
  });
  it("moves a waiting file once its time is up, and brings back the newest one first on Undo (2026-10-05)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = touch("first.mp4"), second = touch("second.mp4");
      const { library, deps } = setup();
      await library.refresh();
      const idOf = (file: string): string => library.state.files.find(item => item.path === file)!.id;
      await library.act(idOf(first), "trash");
      await library.act(idOf(second), "trash");
      expect(library.state).toMatchObject({ files: [], trashed: { name: "second.mp4" } });
      expect(await library.undoTrash()).toBe(true);
      expect(library.state.files.map(file => file.name)).toEqual(["second.mp4"]);
      expect(library.state.trashed).toEqual({ name: "first.mp4" });
      await vi.advanceTimersByTimeAsync(UNDO_TRASH_MS);
      // The timer began the move, which reads the file's identity from disk first: a flush waits on that same move.
      await library.flushTrash();
      expect(deps.trash.mock.calls).toEqual([[first]]);
      expect(library.state.trashed).toBeUndefined();
      // Nothing left waiting: Undo has nothing to bring back, and the one brought back stays.
      expect(await library.undoTrash()).toBe(false);
      await vi.advanceTimersByTimeAsync(UNDO_TRASH_MS);
      expect(fs.existsSync(second)).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it("waits once for a file asked to go to the Trash twice, so Undo keeps it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const file = touch("clip.mp4");
      const { library, deps } = setup();
      await library.refresh();
      const id = library.state.files[0]!.id;
      // Two requests overlap: both found the file in the same listing.
      expect(await Promise.all([library.act(id, "trash"), library.act(id, "trash")])).toEqual([true, true]);
      expect(await library.undoTrash()).toBe(true);
      expect(library.state.files.map(item => item.name)).toEqual(["clip.mp4"]);
      await vi.advanceTimersByTimeAsync(UNDO_TRASH_MS);
      await library.flushTrash();
      expect(deps.trash).not.toHaveBeenCalled();
      expect(fs.existsSync(file)).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it("lists a file again and says so when its delayed move to the Trash fails", async () => {
    const file = touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh();
    await library.act(library.state.files[0]!.id, "trash");
    deps.trash.mockRejectedValueOnce(new Error("volume has no Trash"));
    await library.flushTrash();
    expect(library.state.files.map(item => item.path)).toEqual([file]);
    expect(library.state).toMatchObject({ trashFailed: "clip.mp4" });
    expect(library.state.trashed).toBeUndefined();
    // The next action on a file clears it.
    await library.act(library.state.files[0]!.id, "reveal");
    expect(library.state.trashFailed).toBeUndefined();
  });
  it("offers no Undo once a move has begun, and moves a file once however many flushes overlap it (review pass 1, F2)", async () => {
    const file = touch("clip.mp4");
    const trashed = vi.fn();
    const { library, deps } = setup({ trashed });
    await library.refresh();
    await library.act(library.state.files[0]!.id, "trash");
    let finish!: () => void;
    deps.trash.mockImplementationOnce(file => new Promise<void>(resolve => { finish = () => { fs.rmSync(file); resolve(); }; }));
    const first = library.flushTrash();
    // The move is under way: nothing to bring back, and the file stays off the list.
    expect(library.state.trashed).toBeUndefined();
    expect(await library.undoTrash()).toBe(false);
    const second = library.flushTrash();
    await library.refresh();
    expect(library.state.files).toEqual([]);
    // The move reads the file's identity from disk before it calls the Trash.
    await vi.waitFor(() => expect(deps.trash).toHaveBeenCalledTimes(1));
    finish();
    await Promise.all([first, second]);
    expect(deps.trash).toHaveBeenCalledTimes(1);
    expect(trashed).toHaveBeenCalledExactlyOnceWith(file);
    expect([fs.existsSync(file), library.state.trashFailed]).toEqual([false, undefined]);
  });
  it("leaves another file now at a waiting file's path where it is, and lists it (review pass 2, F1)", async () => {
    const file = touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh();
    await library.act(library.state.files[0]!.id, "trash");
    // Renamed in Finder meanwhile, and a different file saved under the old name.
    fs.renameSync(file, path.join(dir, "kept.mp4"));
    touch("clip.mp4", "replacement");
    await library.flushTrash();
    expect(deps.trash).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, "utf8")).toBe("replacement");
    expect(library.state.files.map(item => item.name).sort()).toEqual(["clip.mp4", "kept.mp4"]);
    expect(library.state.trashed).toBeUndefined();
  });
  it.each(["ino", "dev"] as const)("protects a replacement when the %s values round to the same number", async field => {
    const file = touch("clip.mp4");
    const trashed = vi.fn();
    const { library, deps } = setup({ trashed });
    await library.refresh();
    // Model the same path on opposite sides of an ID change, without relying on the volume's ID allocator.
    let id = 2n ** 53n;
    const read = fsPromises.lstat;
    const lookup = vi.spyOn(fsPromises, "lstat").mockImplementation(async (name, options) => {
      const info = await read(name, options);
      if (name === file) info[field] = options?.bigint ? id : Number(id);
      return info;
    });
    try {
      expect(await library.act(fileId(file), "trash")).toBe(true);
      id += 1n;
      await library.flushTrash();
    } finally { lookup.mockRestore(); }
    expect(deps.trash).not.toHaveBeenCalled();
    expect(trashed).not.toHaveBeenCalled();
    expect(library.state.files.map(item => item.path)).toEqual([file]);
    expect(library.state.trashed).toBeUndefined();
  });
  it("keeps the recording and its edit when the final Trash lookup fails", async () => {
    const file = touch("clip.mp4");
    const trashed = vi.fn();
    const { library, deps } = setup({ trashed });
    await library.refresh();
    expect(await library.act(fileId(file), "trash")).toBe(true);
    const lookup = vi.spyOn(fsPromises, "lstat").mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    try {
      await library.flushTrash();
    } finally { lookup.mockRestore(); }
    expect(deps.trash).not.toHaveBeenCalled();
    expect(trashed).not.toHaveBeenCalled();
    expect(library.state.files.map(item => item.path)).toEqual([file]);
    expect(library.state.trashFailed).toBe("clip.mp4");
    expect(library.state.trashed).toBeUndefined();
  });
  it("reports a missing recording without requesting a move or cleanup if it disappears during Undo", async () => {
    const file = touch("clip.mp4");
    const trashed = vi.fn();
    const { library, deps } = setup({ trashed });
    await library.refresh();
    expect(await library.act(fileId(file), "trash")).toBe(true);
    fs.unlinkSync(file);
    await library.flushTrash();
    expect(deps.trash).not.toHaveBeenCalled();
    expect(trashed).not.toHaveBeenCalled();
    expect(library.state.files).toEqual([]);
    expect(library.state.trashFailed).toBe("clip.mp4");
    expect(library.state.trashed).toBeUndefined();
  });
  it.each(["before", "after"])("refuses a link to the original placed %s the Trash request", async when => {
    const file = touch("clip.mp4");
    const kept = path.join(dir, "kept.mp4");
    const trashed = vi.fn();
    const { library, deps } = setup({ trashed });
    await library.refresh();
    if (when === "after") expect(await library.act(fileId(file), "trash")).toBe(true);
    fs.renameSync(file, kept);
    fs.symlinkSync(kept, file);
    if (when === "before") expect(await library.act(fileId(file), "trash")).toBe(false);
    await library.flushTrash();
    expect(deps.trash).not.toHaveBeenCalled();
    expect(trashed).not.toHaveBeenCalled();
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(library.state.files.map(item => item.path)).toEqual([kept]);
    expect(library.state.trashed).toBeUndefined();
  });
  it("refuses to wait on a file that already left the folder", async () => {
    const file = touch("clip.mp4");
    const { library } = setup();
    await library.refresh();
    fs.rmSync(file);
    expect(await library.act(library.state.files[0]!.id, "trash")).toBe(false);
    expect(library.state.trashed).toBeUndefined();
  });
  it("renames within the folder keeping the extension, never over another file, and keeps its cached length", async () => {
    const file = touch("2026-10-04 14-02-11.mp4");
    touch("Taken.mp4");
    const { library, deps } = setup();
    await library.refresh();
    const id = library.state.files.find(item => item.path === file)!.id;
    expect(await library.rename(id, "Taken")).toEqual({ problem: "exists" });
    expect(await library.rename(id, "a/b")).toEqual({ problem: "characters" });
    expect(await library.rename(id, "  ")).toEqual({ problem: "empty" });
    expect(await library.rename(id, ".hidden")).toEqual({ problem: "dot" });
    expect(fs.existsSync(file)).toBe(true);
    const renamed = await library.rename(id, " Product demo ");
    const target = path.join(dir, "Product demo.mp4");
    expect(renamed).toEqual({ id: fileId(target) });
    expect([fs.existsSync(file), fs.readFileSync(target, "utf8")]).toEqual([false, "0123456789"]);
    expect(library.state.files.map(item => item.name).sort()).toEqual(["Product demo.mp4", "Taken.mp4"]);
    expect(await library.rename(id, "Again")).toEqual({ problem: "missing" });
    // The same name changes nothing.
    expect(await library.rename(fileId(target), "Product demo")).toEqual({ id: fileId(target) });
    expect(deps.log).toHaveBeenCalledWith(`library: renamed ${file} to ${target}`);
  });
  it("refuses another hard link to the recording even though both names have exactly the same file ID", async () => {
    const source = touch("Original.mp4");
    fs.linkSync(source, path.join(dir, "Taken.mp4"));
    const afterMove = vi.fn();
    const { library } = setup({ afterMove });
    await library.refresh();
    expect(await library.rename(fileId(source), "Taken")).toEqual({ problem: "exists" });
    expect(afterMove).toHaveBeenCalledWith(source, path.join(dir, "Taken.mp4"), false);
    expect(fs.readdirSync(dir).sort()).toEqual(["Original.mp4", "Taken.mp4"]);
  });
  it.each(["recording", "folder"])("changes only the case of a %s name", async kind => {
    const file = kind === "recording";
    const source = path.join(dir, file ? "talk.mp4" : "talk");
    const target = path.join(dir, file ? "TALK.mp4" : "TALK");
    if (!file) fs.mkdirSync(source);
    fs.writeFileSync(file ? source : path.join(source, "child.mp4"), "original");
    const { library } = setup();
    await library.refresh();
    if (file) expect(await library.rename(fileId(source), "TALK")).toEqual({ id: fileId(target) });
    else expect(await library.renameFolder("talk", "TALK")).toEqual({ folder: "TALK" });
    expect(fs.readdirSync(dir)).toEqual([path.basename(target)]);
    expect(fs.readFileSync(file ? target : path.join(target, "child.mp4"), "utf8")).toBe("original");
  });
  it("refuses a folder rename when the destination cannot be checked", async () => {
    fs.mkdirSync(path.join(dir, "Original"));
    fs.mkdirSync(path.join(dir, "Taken"));
    const { library } = setup();
    await library.refresh();
    const lookup = vi.spyOn(fsPromises, "lstat").mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    try {
      expect(await library.renameFolder("Original", "Taken")).toEqual({ problem: "failed" });
      expect(fs.readdirSync(dir).sort()).toEqual(["Original", "Taken"]);
    } finally { lookup.mockRestore(); }
  });
  it("writes what follows a recording for its new path before it moves, and moves nothing if that fails (plan 100)", async () => {
    const file = touch("Talk.mp4");
    const said: string[] = [];
    let refuse: Error | undefined;
    const { library } = setup({
      beforeMove: async (from, to) => { said.push(`before ${path.basename(from)} → ${path.basename(to)}`); if (refuse) throw refuse; },
      afterMove: async (from, to, moved) => { said.push(`after ${path.basename(from)} → ${path.basename(to)} ${moved}`); },
    });
    await library.refresh();
    const id = library.state.files[0]!.id;
    const full = new MoveFailure("editDiskFull", "/data/edits", "ENOSPC", 1234);
    refuse = full;
    expect(await library.rename(id, "Demo")).toEqual({ problem: "editDiskFull", failure: full });
    expect(fs.existsSync(file)).toBe(true);
    expect(said).toEqual(["before Talk.mp4 → Demo.mp4"]);
    refuse = undefined;
    // A name already taken: what was written for it is taken back.
    touch("Taken.mp4");
    expect(await library.rename(id, "Taken")).toEqual({ problem: "exists" });
    expect(said.slice(1)).toEqual(["before Talk.mp4 → Taken.mp4", "after Talk.mp4 → Taken.mp4 false"]);
    expect(await library.rename(id, "Demo")).toEqual({ id: fileId(path.join(dir, "Demo.mp4")) });
    expect(said.slice(3)).toEqual(["before Talk.mp4 → Demo.mp4", "after Talk.mp4 → Demo.mp4 true"]);
    // Any other refusal is the edit's own failure, said as such.
    refuse = new Error("odd");
    expect(await library.rename(fileId(path.join(dir, "Demo.mp4")), "Again")).toEqual({ problem: "editFailed" });
  });

  it("tells what follows a recording of each rename in the order they were made (2027-01-01)", async () => {
    touch("Talk.mp4");
    touch("Other.mp4");
    const said: string[] = [];
    const { library } = setup({ afterMove: async (from, to) => { said.push(`${path.basename(from)} → ${path.basename(to)}`); } });
    await library.refresh();
    const id = (name: string): string => fileId(path.join(dir, name));
    const unlink = fsPromises.unlink.bind(fsPromises);
    let second: Promise<unknown> | undefined;
    const spy = vi.spyOn(fsPromises, "unlink").mockImplementation(async (file) => {
      await unlink(file);
      // The old name is free, but the first rename hears of it late: another recording is given that name meanwhile.
      if (!second) await Promise.race([second = library.rename(id("Other.mp4"), "Talk"), new Promise((resolve) => setTimeout(resolve, 100))]);
    });
    try {
      expect(await library.rename(id("Talk.mp4"), "Demo")).toEqual({ id: id("Demo.mp4") });
      expect(await second).toEqual({ id: id("Talk.mp4") });
    } finally { spy.mockRestore(); }
    expect(said).toEqual(["Talk.mp4 → Demo.mp4", "Other.mp4 → Talk.mp4"]);
  });

  it.each(["rename", "move"])("never makes a %s asked for one recording on another that took its name while it waited (2027-01-01)", async (action) => {
    fs.writeFileSync(path.join(dir, "Talk.mp4"), "the talk");
    fs.writeFileSync(path.join(dir, "Other.mp4"), "the other recording");
    fs.mkdirSync(path.join(dir, "Lessons"));
    const { library } = setup();
    await library.refresh();
    const id = (name: string): string => fileId(path.join(dir, name));
    const outcomes = await Promise.all([
      library.rename(id("Talk.mp4"), "Demo"),
      library.rename(id("Other.mp4"), "Talk"),
      action === "rename" ? library.rename(id("Talk.mp4"), "Final") : library.move(id("Talk.mp4"), "Lessons"),
    ]);
    expect(outcomes).toEqual([{ id: id("Demo.mp4") }, { id: id("Talk.mp4") }, { problem: "missing" }]);
    expect(fs.readFileSync(path.join(dir, "Demo.mp4"), "utf8")).toBe("the talk");
    expect(fs.readFileSync(path.join(dir, "Talk.mp4"), "utf8")).toBe("the other recording");
  });

  it("names why an edit could not be written by the system's code", () => {
    const of = (code: string) => MoveFailure.of(Object.assign(new Error(code), { code }), "/data/edits", 99);
    expect(of("ENOSPC")).toMatchObject({ problem: "editDiskFull", free: 99, folder: "/data/edits" });
    expect(of("EACCES").problem).toBe("editNoPermission");
    expect(of("EPERM").problem).toBe("editNoPermission");
    expect(of("EROFS").problem).toBe("editReadOnly");
    // The edit store's own refusals: an edit it cannot read, or one made for another file at that path.
    expect(of("EBADMSG").problem).toBe("editUnreadable");
    expect(of("ESTALE").problem).toBe("editUnreadable");
    expect(of("EIO")).toMatchObject({ problem: "editFailed", code: "EIO", free: undefined });
  });

  it("keeps an editable recording's marker through a rename (plan 100, D3)", async () => {
    const file = touch("2026-10-04 14-02-11.recordstuff.mp4");
    const { library } = setup();
    await library.refresh();
    const id = library.state.files.find(item => item.path === file)!.id;
    const target = path.join(dir, "Talk.recordstuff.mp4");
    expect(await library.rename(id, "Talk")).toEqual({ id: fileId(target) });
    expect(fs.existsSync(target)).toBe(true);
    // The same title changes nothing.
    expect(await library.rename(fileId(target), "Talk")).toEqual({ id: fileId(target) });
  });
  it("keeps a renamed file's length and thumbnail through a listing that began before the rename", async () => {
    const file = touch("clip.mp4");
    fs.writeFileSync(file, movieOf(2));
    const { library, deps } = setup();
    await library.refresh(); await library.lengths;
    await library.thumbnail(library.state.files[0]!);
    expect(deps.thumbnail).toHaveBeenCalledTimes(1);
    // A listing (a focus, a folder event) reads the folder just before the rename, and finishes after it.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const readdir = fsPromises.readdir;
    vi.spyOn(fsPromises, "readdir").mockImplementationOnce((async (...args: Parameters<typeof readdir>) => {
      const entries = await readdir(...args);
      await gate;
      return entries;
    }) as typeof readdir);
    const stale = library.refresh();
    const target = path.join(dir, "Demo.mp4");
    const renaming = library.rename(library.state.files[0]!.id, "Demo");
    await vi.waitFor(() => expect([fs.existsSync(file), fs.existsSync(target)]).toEqual([false, true]));
    release();
    await stale;
    expect(await renaming).toEqual({ id: fileId(target) });
    const renamed = library.state.files.find(item => item.path === target)!;
    expect(renamed.duration).toBe(2);
    await library.thumbnail(renamed);
    expect(deps.thumbnail).toHaveBeenCalledTimes(1);
  });
  it("never replaces another file on a volume without hard links, reserving the new name first (review pass 1, F1)", async () => {
    const file = touch("clip.mp4");
    const { library } = setup();
    await library.refresh();
    const id = library.state.files[0]!.id;
    const unsupported = Object.assign(new Error("not supported"), { code: "ENOTSUP" });
    const link = vi.spyOn(fsPromises, "link").mockRejectedValue(unsupported);
    try {
      // Another file takes the name after the check: the exclusive create finds it, and it is kept as it was.
      const lstat = vi.spyOn(fsPromises, "lstat").mockImplementationOnce(async target => {
        fs.writeFileSync(String(target), "someone else's");
        throw Object.assign(new Error("absent when checked"), { code: "ENOENT" });
      });
      expect(await library.rename(id, "Taken")).toEqual({ problem: "exists" });
      expect(fs.readFileSync(path.join(dir, "Taken.mp4"), "utf8")).toBe("someone else's");
      expect(fs.existsSync(file)).toBe(true);
      lstat.mockRestore();
      // A free name: the file moves onto its placeholder, with nothing left behind.
      const renamed = await library.rename(id, "Demo");
      expect(renamed).toEqual({ id: fileId(path.join(dir, "Demo.mp4")) });
      expect(fs.readdirSync(dir).sort()).toEqual(["Demo.mp4", "Taken.mp4"]);
      expect(fs.readFileSync(path.join(dir, "Demo.mp4"), "utf8")).toBe("0123456789");
    } finally { link.mockRestore(); }
  });
  it("says a reveal failed when the file left the folder since the listing", async () => {
    const file = touch("clip.mp4");
    const { library, deps } = setup();
    await library.refresh();
    fs.rmSync(file);
    expect(await library.act(library.state.files[0]!.id, "reveal")).toBe(false);
    expect(deps.reveal).not.toHaveBeenCalled();
    // The answer's listing no longer has it, so the page can say it left rather than "try again".
    expect(library.state.files).toEqual([]);
  });
  it("lists the folder again before answering a failed open, keeping a file that is still there", async () => {
    const kept = touch("kept.mp4"), gone = touch("gone.mp4");
    const { library, deps } = setup();
    await library.refresh();
    const idOf = (file: string): string => library.state.files.find(item => item.path === file)!.id;
    const goneId = idOf(gone);
    fs.rmSync(gone);
    deps.open.mockResolvedValue("The file could not be opened");
    expect(await library.act(goneId, "open")).toBe(false);
    expect(library.state.files.map(item => item.path)).toEqual([kept]);
    expect(await library.act(idOf(kept), "open")).toBe(false);
    expect(library.state.files.map(item => item.path)).toEqual([kept]);
  });
});

describe("folders (plan 071)", () => {
  const folder = (name: string, ...files: string[]): string => {
    const at = path.join(dir, name);
    fs.mkdirSync(at, { recursive: true });
    for (const file of files) fs.writeFileSync(path.join(at, file), "0123456789");
    return at;
  };
  const listing = (library: RecordingsLibrary) => ({
    files: library.state.files.map(file => [file.folder ?? "", file.name]).sort((a, b) => a.join("/").localeCompare(b.join("/"))),
    folders: library.state.folders,
  });

  it("offers subfolders holding videos or nothing, one level deep, never packages, hidden folders, links or other folders", async () => {
    touch("root.mp4");
    folder("Demos", "a.mp4", "notes.txt", ".hidden.mp4", "b.recording.mp4");
    folder("Demos/Deeper", "deep.mp4");
    folder("Empty");
    folder("Only hidden", ".DS_Store");
    folder("Documents", "notes.txt");
    folder("iMovie Library.imovielibrary", "clip.mov");
    folder(".hidden", "c.mp4");
    fs.symlinkSync(folder("../outside-" + path.basename(dir), "linked.mp4"), path.join(dir, "Linked"));
    try {
      const { library } = setup();
      await library.refresh();
      expect(listing(library)).toEqual({
        files: [["", "root.mp4"], ["Demos", "a.mp4"]],
        folders: [{ name: "Demos", empty: false }, { name: "Empty", empty: true }, { name: "Only hidden", empty: true }],
      });
      // Ids differ by folder, so the same name in two folders is two cards.
      folder("Other", "root.mp4");
      await library.refresh();
      const ids = library.state.files.filter(file => file.name === "root.mp4").map(file => file.id);
      expect(new Set(ids).size).toBe(2);
    } finally { fs.rmSync(path.join(dir, "..", "outside-" + path.basename(dir)), { recursive: true, force: true }); }
  });
  it("tells which watched changes can change the listing", () => {
    expect(["a.mp4", "Demos", "Demos/a.mp4", "Demos\\a.mp4"].every(listsAgain)).toBe(true);
    expect(["a.recording.mp4", "notes.txt", ".hidden", "Demos/notes.txt", "Demos/Deeper/a.mp4", "Lib.imovielibrary/a.mp4", ".x/a.mp4"].some(listsAgain)).toBe(false);
    // A sound file may be a saved copy listed under its recording (plan 100, Codex F2); a hidden or deeper one is not.
    expect(["a (sound).m4a", "Demos/a (sound).m4a"].every(listsAgain)).toBe(true);
    expect(["._a.m4a", "Demos/Deeper/a.m4a"].some(listsAgain)).toBe(false);
    expect(["Demos", "Project v1.2", "Mr. Smith"].every(isFolderName)).toBe(true);
    expect([".hidden", "Foo.app", "iMovie Library.imovielibrary"].some(isFolderName)).toBe(false);
  });
  it("lists again for a change that can change the listing, never for the watched folder's own name (2026-10-09 CI)", async () => {
    folder("Demos");
    const own = path.basename(dir);
    expect(await Promise.all([
      relists(dir, "", []), relists(dir, "a.mp4", []), relists(dir, "Demos/a.mp4", []), relists(dir, "Demos", []),
      // A listed category that went is listed again; one that never existed, or the folder's own name, is not.
      relists(dir, "Gone", [{ name: "Gone", empty: true }]), relists(dir, "Nothing", []), relists(dir, own, []),
      relists(dir, "a.recording.mp4", []), relists(dir, "Demos/Deeper/a.mp4", []),
    ])).toEqual([true, true, true, true, true, false, false, false, false]);
    // A subfolder of the same name as the folder itself is still followed (review pass 1, F5).
    folder(own);
    expect(await relists(dir, own, [])).toBe(true);
  });
  it("while watched, follows a video added in a subfolder", async () => {
    folder("Demos");
    const { library } = setup();
    await library.refresh();
    library.watch();
    try {
      await writeUntilListed(library, path.join(dir, "Demos", "new.mp4"), ["new.mp4"]);
      expect(library.state.files[0]!.folder).toBe("Demos");
    } finally { library.unwatch(); }
  });
  it("moves a recording into a folder and back, never over another file, keeping its cached length", async () => {
    const file = touch("clip.mp4");
    folder("Demos", "taken.mp4");
    folder("Empty");
    const { library, deps } = setup();
    await library.refresh();
    await library.lengths;
    const id = library.state.files.find(item => item.path === file)!.id;
    expect(await library.move(id, "Nowhere")).toEqual({ problem: "folderMissing" });
    expect(await library.move(id, null)).toEqual({ id });
    const moved = await library.move(id, "Empty");
    const target = path.join(dir, "Empty", "clip.mp4");
    expect(moved).toEqual({ id: fileId(target) });
    expect([fs.existsSync(file), fs.readFileSync(target, "utf8")]).toEqual([false, "0123456789"]);
    expect(library.state.folders).toEqual([{ name: "Demos", empty: false }, { name: "Empty", empty: false }]);
    expect(await library.move(id, "Demos")).toEqual({ problem: "missing" });
    // A name already taken in the folder it goes to is refused, and nothing moves.
    touch("taken.mp4", "other");
    await library.refresh();
    const taken = library.state.files.find(item => item.path === path.join(dir, "taken.mp4"))!.id;
    expect(await library.move(taken, "Demos")).toEqual({ problem: "exists" });
    expect([fs.readFileSync(path.join(dir, "taken.mp4"), "utf8"), fs.readFileSync(path.join(dir, "Demos", "taken.mp4"), "utf8")]).toEqual(["other", "0123456789"]);
    const back = await library.move(fileId(target), null);
    expect(back).toEqual({ id: fileId(file) });
    expect(deps.log).toHaveBeenCalledWith(`library: renamed ${target} to ${file}`);
  });
  it("makes a folder once, refusing names it would not offer", async () => {
    const { library } = setup();
    await library.refresh();
    expect(await library.createFolder(" Demos ")).toEqual({ folder: "Demos" });
    expect(library.state.folders).toEqual([{ name: "Demos", empty: true }]);
    expect(await library.createFolder("Demos")).toEqual({ problem: "exists" });
    expect(await library.createFolder("Foo.app")).toEqual({ problem: "extension" });
    expect(await library.createFolder(".hidden")).toEqual({ problem: "dot" });
    expect(await library.createFolder("a/b")).toEqual({ problem: "characters" });
    expect(await library.createFolder("")).toEqual({ problem: "empty" });
    touch("file");
    expect(await library.createFolder("file")).toEqual({ problem: "exists" });
  });
  it("renames a folder, never over another, and keeps its waiting recording's Undo", async () => {
    folder("Demos", "a.mp4", "b.mp4");
    folder("Taken", "x.mp4");
    const { library, deps } = setup();
    await library.refresh();
    expect(await library.renameFolder("Nowhere", "New")).toEqual({ problem: "missing" });
    expect(await library.renameFolder("Demos", "Taken")).toEqual({ problem: "exists" });
    expect(await library.renameFolder("Demos", "Foo.app")).toEqual({ problem: "extension" });
    expect(await library.renameFolder("Demos", "Demos")).toEqual({ folder: "Demos" });
    const waiting = library.state.files.find(file => file.name === "a.mp4")!;
    expect(await library.act(waiting.id, "trash")).toBe(true);
    expect(await library.renameFolder("Demos", "Talks")).toEqual({ folder: "Talks" });
    expect(listing(library).files).toEqual([["Taken", "x.mp4"], ["Talks", "b.mp4"]]);
    expect(await library.undoTrash()).toBe(true);
    expect(listing(library).files).toEqual([["Taken", "x.mp4"], ["Talks", "a.mp4"], ["Talks", "b.mp4"]]);
    const again = library.state.files.find(file => file.name === "b.mp4")!;
    expect(await library.act(again.id, "trash")).toBe(true);
    expect(await library.renameFolder("Talks", "Final")).toEqual({ folder: "Final" });
    await library.flushTrash();
    expect(deps.trash).toHaveBeenCalledWith(path.join(dir, "Final", "b.mp4"));
  });
  it("renames a folder on Windows once a file held open in it is let go", async () => {
    folder("Demos", "a.mp4");
    const { library } = setup();
    await library.refresh();
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const held = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    const rename = vi.spyOn(fsPromises, "rename").mockRejectedValueOnce(held).mockRejectedValueOnce(held);
    try {
      expect(await library.renameFolder("Demos", "Talks")).toEqual({ folder: "Talks" });
      expect(rename).toHaveBeenCalledTimes(3);
      expect(listing(library).files).toEqual([["Talks", "a.mp4"]]);
    } finally {
      rename.mockRestore();
      platform.mockRestore();
    }
  });
  it("moves only a folder with no visible file to the Trash, after the recordings in it still waiting for the Trash", async () => {
    folder("Demos", "a.mp4");
    folder("Hidden only", ".DS_Store");
    folder("Kept", "k.mp4");
    const { library, deps } = setup();
    deps.trash.mockImplementation(async (file: string) => fs.rmSync(file, { recursive: true }));
    await library.refresh();
    expect(await library.removeFolder("Kept")).toEqual({ problem: "notEmpty" });
    expect(await library.removeFolder("Nowhere")).toEqual({ problem: "missing" });
    expect(await library.removeFolder("Hidden only")).toBe(true);
    expect(deps.trash).toHaveBeenCalledWith(path.join(dir, "Hidden only"));
    const a = library.state.files.find(file => file.name === "a.mp4")!;
    expect(await library.act(a.id, "trash")).toBe(true);
    expect(library.state.folders?.find(entry => entry.name === "Demos")).toEqual({ name: "Demos", empty: true });
    expect(await library.removeFolder("Demos")).toBe(true);
    expect(deps.trash.mock.calls.map(call => call[0])).toEqual([path.join(dir, "Hidden only"), path.join(dir, "Demos", "a.mp4"), path.join(dir, "Demos")]);
    expect(library.state.trashed).toBeUndefined();
    expect(library.state.folders).toEqual([{ name: "Kept", empty: false }]);
  });
  it("keeps the folder when a pending recording inside it cannot be verified", async () => {
    const file = path.join(folder("Demos", "a.mp4"), "a.mp4");
    const trashed = vi.fn();
    const { library, deps } = setup({ trashed });
    await library.refresh();
    expect(await library.act(fileId(file), "trash")).toBe(true);
    const lookup = vi.spyOn(fsPromises, "lstat").mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    try {
      expect(await library.removeFolder("Demos")).toEqual({ problem: "notEmpty" });
    } finally { lookup.mockRestore(); }
    expect(deps.trash).not.toHaveBeenCalled();
    expect(trashed).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(true);
    expect(library.state.folders).toEqual([{ name: "Demos", empty: false }]);
  });
  it("refuses a delete before any waiting recording goes when the folder holds anything else (review pass 1, F4)", async () => {
    folder("Demos", "a.mp4", "notes.txt");
    const { library, deps } = setup();
    await library.refresh();
    const a = library.state.files.find(file => file.name === "a.mp4")!;
    expect(await library.act(a.id, "trash")).toBe(true);
    expect(await library.removeFolder("Demos")).toEqual({ problem: "notEmpty" });
    expect(deps.trash).not.toHaveBeenCalled();
    expect(await library.undoTrash()).toBe(true);
    expect(library.state.files.map(file => file.name)).toEqual(["a.mp4"]);
  });
  it("moves nothing through a folder replaced by a link since it was listed (review pass 1, F2)", async () => {
    touch("clip.mp4");
    folder("Demos");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "recordstuff-outside-"));
    try {
      const { library } = setup();
      await library.refresh();
      fs.rmdirSync(path.join(dir, "Demos"));
      fs.symlinkSync(outside, path.join(dir, "Demos"));
      expect(await library.move(library.state.files[0]!.id, "Demos")).toEqual({ problem: "missing" });
      expect([fs.existsSync(path.join(dir, "clip.mp4")), fs.readdirSync(outside)]).toEqual([true, []]);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });
  it("runs folder actions one at a time, so two renames to one name never replace the first (review pass 1, F3)", async () => {
    folder("A");
    folder("B");
    const { library } = setup();
    await library.refresh();
    const [first, second] = await Promise.all([library.renameFolder("A", "X"), library.renameFolder("B", "X")]);
    expect([first, second]).toEqual([{ folder: "X" }, { problem: "exists" }]);
    expect(fs.readdirSync(dir).sort()).toEqual(["B", "X"]);
  });
  it("follows a subfolder named as the output folder itself (review pass 1, F5)", async () => {
    const { library } = setup();
    await library.refresh();
    library.watch();
    const same = path.join(dir, path.basename(dir));
    try {
      for (let attempt = 0; attempt < 6 && !library.state.folders?.length; attempt++) {
        fs.mkdirSync(same);
        await vi.waitFor(() => { if (!library.state.folders?.length) throw new Error("not listed yet"); }, { timeout: WATCH_SETTLE_MS * 4 }).catch(() => undefined);
        if (!library.state.folders?.length) fs.rmdirSync(same);
      }
      expect(library.state.folders).toEqual([{ name: path.basename(dir), empty: true }]);
    } finally { library.unwatch(); }
  });
  it("never trashes a recording moved into a folder being deleted (review pass 2, F1)", async () => {
    touch("clip.mp4");
    folder("Empty");
    const { library, deps } = setup();
    deps.trash.mockImplementation(async (file: string) => fs.rmSync(file, { recursive: true }));
    await library.refresh();
    const id = library.state.files[0]!.id;
    const [removed, moved] = await Promise.all([library.removeFolder("Empty"), library.move(id, "Empty")]);
    expect([removed, moved]).toEqual([true, { problem: "folderMissing" }]);
    expect(fs.existsSync(path.join(dir, "clip.mp4"))).toBe(true);
  });
  it("moves a waiting recording to the Trash wherever its folder is renamed meanwhile (review pass 2, F2)", async () => {
    // Every interleaving of the rename and the commit: the Trash always gets a path that still names the file.
    for (let ticks = 0; ticks < 12; ticks++) {
      const name = `Demos${ticks}`, renamed = `Talks${ticks}`;
      folder(name, "a.mp4");
      const { library, deps } = setup();
      // A slow Trash, as macOS's is: a rename landing while it works would take the file from under it.
      deps.trash.mockImplementation(async (file: string) => {
        await new Promise(resolve => setTimeout(resolve, 20));
        if (!fs.existsSync(file)) throw new Error(`gone: ${file}`);
        fs.rmSync(file);
      });
      await library.refresh();
      expect(await library.act(library.state.files.find(file => file.folder === name)!.id, "trash")).toBe(true);
      const renaming = library.renameFolder(name, renamed);
      for (let tick = 0; tick < ticks; tick++) await new Promise(resolve => setImmediate(resolve));
      await Promise.all([renaming, library.flushTrash()]);
      expect([await renaming, library.state.trashFailed, fs.readdirSync(path.join(dir, renamed))]).toEqual([{ folder: renamed }, undefined, []]);
    }
  });

  it("holds a recording whose time comes while a rename waits for another's move until the folder has its new name", async () => {
    folder("Demos", "a.mp4", "b.mp4");
    const { library, deps } = setup();
    // b's Trash is slower than a's, so a rename landing while it works takes b from under it.
    deps.trash.mockImplementation(async (file: string) => {
      await new Promise(resolve => setTimeout(resolve, file.endsWith("b.mp4") ? 80 : 20));
      if (!fs.existsSync(file)) throw new Error(`gone: ${file}`);
      fs.rmSync(file);
    });
    await library.refresh();
    const id = (name: string) => library.state.files.find(file => file.name === name)!.id;
    expect(await library.act(id("a.mp4"), "trash")).toBe(true);
    // a's move begins, then b waits for the Trash; the rename waits for a's move, and b's time comes meanwhile.
    const first = library.flushTrash();
    expect(await library.act(id("b.mp4"), "trash")).toBe(true);
    const renaming = library.renameFolder("Demos", "Talks");
    // The rename is waiting for a's move by now; b's time comes only then.
    await new Promise(resolve => setImmediate(resolve));
    const second = library.flushTrash();
    await Promise.all([first, renaming, second]);
    expect([await renaming, library.state.trashFailed, fs.readdirSync(path.join(dir, "Talks"))]).toEqual([{ folder: "Talks" }, undefined, []]);
  });
});

describe("saved copies (plan 100, D4)", () => {
  const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const box = (type: string, ...parts: Buffer[]): Buffer => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type, "latin1"), body]); };
  /** A copy as Save a copy… leaves one: a plain movie whose udta says where it came from. */
  const copy = (name: string, provenance: object): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.concat([box("mdat", Buffer.alloc(16)), box("moov", box("udta", box("rsfm", Buffer.from(JSON.stringify(provenance)))))]));
    return file;
  };

  it("lists a recording's copies by the identity in each, newest first, its sound alone too, and says where each came from", async () => {
    // Two recordings of the same size: only the one whose bytes match is the copies' recording.
    const source = touch("Meeting.recordstuff.mp4", "a".repeat(3000));
    touch("Other.mp4", "b".repeat(3000));
    const { hash, size } = await sourceIdentity(source);
    const base = { version: 1, from: "Meeting.recordstuff.mp4", size, hash, revision: 2 };
    copy("Meeting.mp4", { ...base, form: "video", saved: 1000 });
    copy("Meeting (sound).m4a", { ...base, form: "sound", saved: 2000 });
    // Its recording deleted: it still says the name it was saved from.
    copy("Lost.mp4", { ...base, from: "Lost.mp4", hash: "c".repeat(64), form: "video", saved: 500 });
    copy("Not one.mp4", { version: 9 });
    const { library, deps } = setup({ identity: async (file) => (await sourceIdentity(file)).hash });
    await library.refresh();
    await library.lengths;
    const byName = new Map(library.state.files.map(file => [file.name, file]));
    expect(byName.get("Meeting.recordstuff.mp4")?.copies).toEqual([
      { path: path.join(dir, "Meeting (sound).m4a"), name: "Meeting (sound).m4a", form: "sound", saved: 2000 },
      { path: path.join(dir, "Meeting.mp4"), name: "Meeting.mp4", form: "video", saved: 1000 },
    ]);
    expect(byName.get("Meeting.mp4")?.savedFrom).toBe("Meeting.recordstuff.mp4");
    expect(byName.get("Lost.mp4")?.savedFrom).toBe("Lost.mp4");
    expect(byName.get("Other.mp4")).not.toHaveProperty("copies");
    expect(byName.get("Not one.mp4")).not.toHaveProperty("savedFrom");
    // A sound file has no card of its own.
    expect(byName.has("Meeting (sound).m4a")).toBe(false);

    // The recording renamed in Finder: its copies follow it by its bytes.
    fs.renameSync(source, path.join(dir, "Renamed.recordstuff.mp4"));
    await library.refresh();
    await library.lengths;
    const renamed = library.state.files.find(file => file.name === "Renamed.recordstuff.mp4");
    expect(renamed?.copies?.map(item => item.name)).toEqual(["Meeting (sound).m4a", "Meeting.mp4"]);
    expect(library.state.files.find(file => file.name === "Meeting.mp4")?.savedFrom).toBe("Renamed.recordstuff.mp4");

    // Its menu's Saved copies shows one in Finder, by its place in the list; a place past it shows nothing.
    expect(await library.act(renamed!.id, "reveal", 0)).toBe(true);
    expect(deps.reveal).toHaveBeenLastCalledWith(path.join(dir, "Meeting (sound).m4a"));
    expect(await library.act(renamed!.id, "reveal", 5)).toBe(false);
  });
});
