import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CACHE_LIMIT_BYTES, HOLD_MS, VersionCache, versionKey } from "./version-cache";

let root: string;
let now: number;
let free: number;
let held: Set<string>;
const logs: string[] = [];

function cache(): VersionCache {
  return new VersionCache({ root, log: (line) => logs.push(line), now: () => now, freeSpace: async () => free, held: (key) => held.has(key) });
}

async function made(versions: VersionCache, source: string, kind: "video" | "sound", bytes: number, edit = ""): Promise<string> {
  const key = versionKey({ size: 1, mtimeMs: 2, hash: source, edit, kind });
  const pending = await versions.begin(key);
  await fs.promises.writeFile(path.join(pending.dir, "content.mp4"), Buffer.alloc(bytes));
  await versions.commit(pending, { source, kind, content: "content.mp4" });
  return key;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "versions-"));
  now = 1_000_000;
  free = 500 * 1024 ** 3;
  held = new Set();
  logs.length = 0;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("the version cache (plan 100)", () => {
  it("keys a version by the recording's bytes, its edit and the version", () => {
    const base = { size: 10, mtimeMs: 20, hash: "a", edit: "", kind: "video" as const };
    expect(versionKey(base)).toMatch(/^[0-9a-f]{32}$/);
    expect(versionKey(base)).toBe(versionKey({ ...base }));
    for (const change of [{ size: 11 }, { mtimeMs: 21 }, { hash: "b" }, { edit: "cut" }, { kind: "sound" as const }]) {
      expect(versionKey({ ...base, ...change }), JSON.stringify(change)).not.toBe(versionKey(base));
    }
  });

  it("puts an entry into place whole and finds it again after a launch, removing what a crash left", async () => {
    const versions = cache();
    const source = path.join(root, "..", `${path.basename(root)}-a.mp4`);
    fs.writeFileSync(source, "a recording");
    const key = await made(versions, source, "video", 10);
    const gone = await made(versions, "/r/gone.mp4", "video", 5);
    expect(versions.get(key)).toMatchObject({ source, kind: "video", bytes: 10, made: now });
    fs.mkdirSync(path.join(root, ".part-0123456789ab"));
    fs.mkdirSync(path.join(root, "f".repeat(32)));
    fs.writeFileSync(path.join(root, "f".repeat(32), "entry.json"), "{ not json");
    const again = cache();
    await again.scan();
    expect(again.get(key)).toMatchObject({ source, bytes: 10 });
    // A recording deleted while RecordStuff was not following the folder takes its entries at the next launch (Codex F4).
    expect(again.get(gone)).toBeUndefined();
    expect(fs.readdirSync(root)).toEqual([key]);
    expect(again.size()).toBe(10);
    fs.rmSync(source);
  });

  it("hands a version out as a hard link under its outgoing name, and holds it for 24 hours", async () => {
    const versions = cache();
    const key = await made(versions, "/r/a.mp4", "video", 10);
    const file = await versions.handOut(versions.get(key)!, "Meeting.mp4");
    expect(path.basename(file)).toBe("Meeting.mp4");
    expect(fs.statSync(file).ino).toBe(fs.statSync(versions.contentPath(versions.get(key)!)).ino);
    // Another language's name is added; the earlier one stays, since a page may still be reading it (Codex F5).
    const renamed = await versions.handOut(versions.get(key)!, "會議.mp4");
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(renamed)).toBe(true);
    expect(await versions.handOut(versions.get(key)!, "Meeting.mp4"), "the same name again").toBe(file);
    expect(versions.isHeld(versions.get(key)!)).toBe(true);
    now += HOLD_MS;
    expect(versions.isHeld(versions.get(key)!)).toBe(false);
  });

  it("lets a recording's older entry of a version go once it is edited again, unless it is held", async () => {
    const versions = cache();
    const first = await made(versions, "/r/a.mp4", "video", 10, "one");
    await versions.handOut(versions.get(first)!, "a.mp4");
    const second = await made(versions, "/r/a.mp4", "video", 10, "two");
    expect(versions.get(first), "held: handed out within a day").toBeDefined();
    now += HOLD_MS;
    const third = await made(versions, "/r/a.mp4", "video", 10, "three");
    expect(versions.get(first)).toBeUndefined();
    expect(versions.get(second)).toBeUndefined();
    expect(versions.get(third)).toBeDefined();
    // Another version of it, and another recording's, are not touched.
    const sound = await made(versions, "/r/a.mp4", "sound", 1);
    await made(versions, "/r/b.mp4", "video", 1);
    expect(versions.get(sound)).toBeDefined();
  });

  it("keeps within 10 GB or 10% of the free space, oldest first, never what is held", async () => {
    const versions = cache();
    free = 1000;
    expect(await versions.limit()).toBe(100);
    free = 500 * 1024 ** 3;
    expect(await versions.limit()).toBe(CACHE_LIMIT_BYTES);
    free = 1000;
    const oldest = await made(versions, "/r/1.mp4", "video", 40);
    now += 1;
    const handed = await made(versions, "/r/2.mp4", "video", 40);
    await versions.handOut(versions.get(handed)!, "2.mp4");
    now += 1;
    const clipboard = await made(versions, "/r/3.mp4", "video", 40);
    held.add(clipboard);
    now += 1;
    // 160 bytes against a limit of 100: the oldest goes, the two held stay though still over, and the one just made
    // stays until it is handed out (Codex F6).
    const newest = await made(versions, "/r/4.mp4", "video", 40);
    expect(versions.get(oldest)).toBeUndefined();
    expect(versions.get(handed)).toBeDefined();
    expect(versions.get(clipboard)).toBeDefined();
    expect(versions.get(newest)).toBeDefined();
    expect(versions.size()).toBe(120);
    // One larger than the limit on its own is still kept once made.
    const huge = await made(versions, "/r/5.mp4", "video", 500);
    expect(versions.get(huge)).toBeDefined();
    expect(versions.get(newest), "not held, older: it goes now").toBeUndefined();
  });

  it("never trims an entry while it is being handed out (Codex pass 2)", async () => {
    const versions = cache();
    free = 1000;
    const ready = await made(versions, "/r/1.mp4", "video", 80);
    now += 1;
    // A hand-out begins; another version is made meanwhile and takes the cache over its limit.
    const link = fs.promises.link;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let begun!: () => void;
    const started = new Promise<void>((resolve) => { begun = resolve; });
    (fs.promises as { link: typeof link }).link = async (...args) => { begun(); await gate; return link(...args); };
    const given = versions.handOut(versions.get(ready)!, "1.mp4");
    await started;
    (fs.promises as { link: typeof link }).link = link;
    await made(versions, "/r/2.mp4", "video", 80);
    expect(versions.get(ready), "pinned while it is handed out").toBeDefined();
    release();
    expect(fs.existsSync(await given)).toBe(true);
    expect(versions.isHeld(versions.get(ready)!)).toBe(true);
  });

  it("never trims an entry handed out while an earlier one is being removed", async () => {
    const versions = cache();
    free = 2000;
    const [oldest, older] = [await made(versions, "/r/1.mp4", "video", 80), (now += 1, await made(versions, "/r/2.mp4", "video", 80))];
    now += 1;
    // Neither fits any longer.
    free = 500;
    const remove = versions.remove.bind(versions);
    let given: string | undefined;
    versions.remove = async (key, why) => {
      if (key === oldest) given = await versions.handOut(versions.get(older)!, "2.mp4");
      await remove(key, why);
    };
    await versions.trim();
    expect(versions.get(oldest)).toBeUndefined();
    expect(given && fs.existsSync(given)).toBe(true);
  });

  it("removes a recording's entries at once when it is deleted or leaves the folder, held or not", async () => {
    const versions = cache();
    const a = await made(versions, "/r/a.mp4", "video", 1);
    await versions.handOut(versions.get(a)!, "a.mp4");
    const b = await made(versions, "/r/b.mp4", "video", 1);
    await versions.removeSource("/r/a.mp4", "deleted");
    expect(versions.get(a)).toBeUndefined();
    expect(fs.existsSync(path.join(root, a))).toBe(false);
    expect(versions.sources()).toEqual(new Set(["/r/b.mp4"]));
    expect(versions.get(b)).toBeDefined();
  });

  it("follows a recording renamed in the tab, and clears all but what is held for another reason", async () => {
    const versions = cache();
    const a = await made(versions, "/r/a.mp4", "video", 1);
    const b = await made(versions, "/r/b.mp4", "video", 1);
    const c = await made(versions, "/r/c.mp4", "video", 1);
    await versions.handOut(versions.get(a)!, "a.mp4");
    held.add(b);
    await versions.moved([["/r/a.mp4", "/r/x/a.mp4"]]);
    expect(versions.get(a)?.source).toBe("/r/x/a.mp4");
    expect(JSON.parse(fs.readFileSync(path.join(root, a, "entry.json"), "utf8"))).toMatchObject({ source: "/r/x/a.mp4" });
    fs.mkdirSync(path.join(root, ".copied", "abc"), { recursive: true });
    fs.writeFileSync(path.join(root, ".copied", "abc", "b.mp4"), "a clone");
    await versions.clear();
    expect(versions.get(a), "handed out within a day still goes: the person asked").toBeUndefined();
    expect(versions.get(b), "held for another reason stays").toBeDefined();
    expect(versions.get(c)).toBeUndefined();
    expect(fs.existsSync(path.join(root, ".copied")), "the last copy's clones go too").toBe(false);
  });

  it.each([
    ["renamed and back while its version is put into place", ["b", "a"]],
    ["renamed again while the version's first rename is still being written", ["b", "c"]],
  ])("finds the version of a recording %s at the next launch (2027-01-01)", async (_what, [first, second]) => {
    const at = (name: string): string => path.join(root, `${name}.mp4`);
    const versions = cache();
    const { open, rename, stat } = fs.promises;
    let moves = 0;
    let last: Promise<void> | undefined;
    const back = second === "a";
    const sized = vi.spyOn(fs.promises, "stat").mockImplementation((async (file: string) => {
      if (back && path.basename(file) === "content.mp4" && !moves++) await versions.moved([[at("a"), at(first!)]]);
      return stat(file);
    }) as typeof stat);
    const placed = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      const entry = path.basename(String(from)).startsWith(".part-");
      if (entry && back) await versions.moved([[at(first!), at(second!)]]);
      else if (entry) await versions.moved([[at("a"), at(first!)]]);
      return rename(from, to);
    });
    const written = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      if (!back && !String(args[0]).includes(".part-") && !last) {
        // The first rename's write is slow to start: a later one that does not wait for it is done before it.
        last = versions.moved([[at(first!), at(second!)]]);
        await Promise.race([last, new Promise((resolve) => setTimeout(resolve, 200))]);
      }
      return open(...args);
    });
    let key: string;
    try { key = await made(versions, at("a"), "video", 1); await last; } finally { for (const spy of [sized, placed, written]) spy.mockRestore(); }
    fs.writeFileSync(at(second!), "the recording");
    expect(versions.get(key)?.source).toBe(at(second!));
    const next = cache();
    await next.scan();
    expect(next.get(key)?.source).toBe(at(second!));
  });

  it("keeps an older version handed out while the newer one's rename is being written (2027-01-01)", async () => {
    const versions = cache();
    const old = await made(versions, "/r/a.mp4", "video", 1, "first");
    const { link, open, rename } = fs.promises;
    let letGo!: () => void;
    const released = new Promise<void>((resolve) => { letGo = resolve; });
    const linked = vi.spyOn(fs.promises, "link").mockImplementation(async (from, to) => { await released; return link(from, to); });
    const handed = versions.handOut(versions.get(old)!, "a.mp4");
    const placed = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (path.basename(String(from)).startsWith(".part-")) await versions.moved([["/r/a.mp4", "/r/b.mp4"]]);
      return rename(from, to);
    });
    const written = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      // The drag ends as the new version's entry is written for its new name.
      if (!String(args[0]).includes(".part-") && !String(args[0]).includes(old)) { letGo(); await handed; }
      return open(...args);
    });
    try { await made(versions, "/r/a.mp4", "video", 1, "second"); } finally { for (const spy of [linked, placed, written]) spy.mockRestore(); }
    expect(fs.existsSync(await handed), "a page may still be reading it").toBe(true);
  });

  it("keeps a version made again while its removal waits for an earlier write (2027-01-01)", async () => {
    const versions = cache();
    // Two recordings of the same bytes and edit are one version.
    const key = await made(versions, "/r/a.mp4", "video", 1);
    const { open } = fs.promises;
    let letGo!: () => void;
    let writing = false;
    const released = new Promise<void>((resolve) => { letGo = resolve; });
    const written = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      if (!String(args[0]).includes(".part-")) { writing = true; await released; }
      return open(...args);
    });
    try {
      const moved = versions.moved([["/r/a.mp4", "/r/b.mp4"]]);
      await vi.waitFor(() => expect(writing).toBe(true));
      const removed = versions.removeSource("/r/b.mp4", "deleted");
      const pending = await versions.begin(key);
      await fs.promises.writeFile(path.join(pending.dir, "content.mp4"), "x");
      const again = versions.commit(pending, { source: "/r/c.mp4", kind: "video", content: "content.mp4" });
      // One that does not wait for the removal is in place by now.
      await Promise.race([again, new Promise((resolve) => setTimeout(resolve, 500))]);
      letGo();
      await Promise.all([moved, removed, again]);
    } finally { written.mockRestore(); }
    expect(versions.get(key)?.source).toBe("/r/c.mp4");
    expect(fs.existsSync(await versions.handOut(versions.get(key)!, "c.mp4"))).toBe(true);
  });

  it.each(["its recording is deleted", "the cache is cleared"])("keeps a version made again when the one it replaces goes meanwhile: %s (2027-01-01)", async (why) => {
    const versions = cache();
    const key = await made(versions, "/r/a.mp4", "video", 1);
    const { rename } = fs.promises;
    let going: Promise<void> | undefined;
    const placed = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (path.basename(String(from)).startsWith(".part-")) going = why.includes("cleared") ? versions.clear() : versions.removeSource("/r/a.mp4", "deleted");
    });
    const pending = await versions.begin(key);
    await fs.promises.writeFile(path.join(pending.dir, "content.mp4"), "x");
    try { await versions.commit(pending, { source: "/r/b.mp4", kind: "video", content: "content.mp4" }); await going; } finally { placed.mockRestore(); }
    expect(versions.get(key)?.source).toBe("/r/b.mp4");
    expect(fs.existsSync(await versions.handOut(versions.get(key)!, "b.mp4"))).toBe(true);
  });

  it("does not put back a version removed while it is handed out (2027-01-01)", async () => {
    const versions = cache();
    const key = await made(versions, "/r/a.mp4", "video", 1);
    const { link } = fs.promises;
    const linked = vi.spyOn(fs.promises, "link").mockImplementation(async (from, to) => { await link(from, to); await versions.removeSource("/r/a.mp4", "deleted"); });
    try { await versions.handOut(versions.get(key)!, "a.mp4"); } finally { linked.mockRestore(); }
    expect(versions.get(key)).toBeUndefined();
    expect(fs.existsSync(path.join(root, key))).toBe(false);
  });

  it("lists no version whose folder went with another put into its place and given up (2027-01-01)", async () => {
    const versions = cache();
    const key = await made(versions, "/r/a.mp4", "video", 1);
    const { rename } = fs.promises;
    const placed = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      if (path.basename(String(from)).startsWith(".part-")) await versions.removeSource("/r/b.mp4", "deleted");
      await rename(from, to);
    });
    const pending = await versions.begin(key);
    await fs.promises.writeFile(path.join(pending.dir, "content.mp4"), "x");
    try { await expect(versions.commit(pending, { source: "/r/b.mp4", kind: "video", content: "content.mp4" })).rejects.toThrow("went while"); } finally { placed.mockRestore(); }
    expect(versions.get(key), "asked for again, it is made again").toBeUndefined();
    expect(fs.existsSync(path.join(root, key))).toBe(false);
  });
});
