import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import { afterAll, describe, expect, it, vi } from "vitest";
import { mp4Duration, mp4Facts } from "./mp4-duration";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recordstuff-mp4-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const box = (type: string, ...parts: Buffer[]): Buffer => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type, "latin1"), body]); };
const fullBox = (type: string, version: number, flags: number, ...parts: Buffer[]): Buffer =>
  box(type, Buffer.from([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
const zeros = (n: number): Buffer => Buffer.alloc(n);
/** A movie with one track of `timescale`, whose fragments default to `defaultDuration` ticks (trex), and `extra` boxes. */
const moov = (timescale: number, defaultDuration = 0, ...extra: Buffer[]): Buffer => box("moov",
  fullBox("mvhd", 0, 0, zeros(8), u32(1000), u32(0), zeros(80)),
  box("trak", fullBox("tkhd", 0, 3, zeros(8), u32(1), zeros(68)), box("mdia", fullBox("mdhd", 0, 0, zeros(8), u32(timescale), u32(0), zeros(4)))),
  box("mvex", fullBox("trex", 0, 0, u32(1), u32(1), u32(defaultDuration), u32(0), u32(0))), ...extra);
/** A fragment starting at `base` ticks: per-sample durations in trun, or `count` samples of the default. */
const fragment = (base: number, samples: number[] | { count: number; tfhdDefault?: number }): Buffer => {
  const tfhd = Array.isArray(samples) || samples.tfhdDefault === undefined ? fullBox("tfhd", 0, 0, u32(1)) : fullBox("tfhd", 0, 0x8, u32(1), u32(samples.tfhdDefault));
  const trun = Array.isArray(samples)
    ? fullBox("trun", 0, 0x100 | 0x200, u32(samples.length), ...samples.flatMap(d => [u32(d), u32(10)]))
    : fullBox("trun", 0, 0x200, u32(samples.count), ...Array.from({ length: samples.count }, () => u32(10)));
  return Buffer.concat([box("moof", fullBox("mfhd", 0, 0, u32(1)), box("traf", tfhd, fullBox("tfdt", 1, 0, Buffer.alloc(4), u32(base)), trun)), box("mdat", zeros(64))]);
};
const write = (name: string, ...parts: Buffer[]): string => { const file = path.join(dir, name); fs.writeFileSync(file, Buffer.concat(parts)); return file; };

describe("an editable recording's mark (plan 087)", () => {
  it("is RecordStuff's description in the movie's udta, and nothing else", async () => {
    const description = box("udta", box("rsed", Buffer.from('{"version":1,"sounds":["system"],"camera":null}')));
    expect(await mp4Facts(write("editable.mp4", box("ftyp", zeros(8)), moov(90000, 0, description), fragment(0, [3000, 3000]))))
      .toEqual({ seconds: expect.closeTo(6000 / 90000, 6), editable: true, description: '{"version":1,"sounds":["system"],"camera":null}' });
    expect(await mp4Facts(write("other-udta.mp4", moov(90000, 0, box("udta", box("meta", zeros(4)))), fragment(0, [3000])))).toMatchObject({ editable: false });
    expect(await mp4Facts(write("plain.mp4", moov(90000), fragment(0, [3000])))).toMatchObject({ editable: false });
    expect(await mp4Facts(write("nothing.mp4", Buffer.from("no movie")))).toEqual({ editable: false, unread: true });
  });

  it("is read from a movie box too large to read whole, without its sample tables", async () => {
    // A long recording saved plain: its sample tables pass the 16 MiB a movie box is read whole up to.
    const tables = box("minf", box("stbl", zeros(17 << 20)));
    const large = box("moov",
      fullBox("mvhd", 0, 0, zeros(8), u32(1000), u32(5000), zeros(80)),
      box("trak", fullBox("tkhd", 0, 3, zeros(8), u32(1), zeros(68)), box("mdia", fullBox("mdhd", 0, 0, zeros(8), u32(90000), u32(0), zeros(4)), tables)),
      box("udta", box("rsed", Buffer.from('{"version":1,"sounds":["system"],"camera":{}}'))));
    expect(await mp4Facts(write("long-editable.mp4", box("ftyp", zeros(8)), large)))
      .toEqual({ seconds: 5, editable: true, description: '{"version":1,"sounds":["system"],"camera":{}}' });
  });

  it("finds the description beside a large udta child, which it passes over unread", async () => {
    const tables = box("minf", box("stbl", zeros(17 << 20)));
    const track = box("trak", fullBox("tkhd", 0, 3, zeros(8), u32(1), zeros(68)), box("mdia", fullBox("mdhd", 0, 0, zeros(8), u32(90000), u32(0), zeros(4)), tables));
    const header = fullBox("mvhd", 0, 0, zeros(8), u32(1000), u32(5000), zeros(80));
    const beside = box("moov", header, track, box("udta", box("blob", zeros(2 << 20)), box("rsed", Buffer.from('{"version":1,"sounds":[],"camera":null}'))));
    expect(await mp4Facts(write("beside.mp4", beside))).toMatchObject({ editable: true });
    const hidden = box("moov", header, track, box("udta", box("blob", zeros(2 << 20))));
    // Its header says it is not the mark, so the movie is known to be plain without reading it.
    expect(await mp4Facts(write("hidden.mp4", hidden))).toEqual({ seconds: 5, editable: false });
    const plain = box("moov", header, track);
    expect(await mp4Facts(write("long-plain.mp4", plain))).toEqual({ seconds: 5, editable: false });
    // A large box that cannot hold the mark costs what it says, never whether the movie is known to be plain.
    const padded = box("moov", header, track, box("mvex", zeros(2 << 20)));
    expect(await mp4Facts(write("padded-mvex.mp4", padded))).toEqual({ seconds: 5, editable: false });
  });

  it("says it could not read a udta whose mark overruns it, in a movie box of any size", async () => {
    // An `rsed` declaring more bytes than its `udta` holds: the mark is cut off, so plain is not known.
    const overrun = (): Buffer => { const mark = box("rsed", Buffer.from("{}")); mark.writeUInt32BE(64, 0); return box("udta", mark); };
    expect(await mp4Facts(write("small-overrun.mp4", moov(90000, 0, overrun())))).toMatchObject({ editable: false, unread: true });
    const track = box("trak", fullBox("tkhd", 0, 3, zeros(8), u32(1), zeros(68)), box("mdia", fullBox("mdhd", 0, 0, zeros(8), u32(90000), u32(0), zeros(4)), box("minf", zeros(17 << 20))));
    const large = box("moov", fullBox("mvhd", 0, 0, zeros(8), u32(1000), u32(5000), zeros(80)), track, overrun());
    expect(await mp4Facts(write("large-overrun.mp4", large))).toMatchObject({ editable: false, unread: true });
    // A udta overrunning the movie box itself, in a small one.
    const outer = box("udta", box("rsed", Buffer.from("{}")));
    outer.writeUInt32BE(outer.length + 32, 0);
    expect(await mp4Facts(write("udta-overrun.mp4", moov(90000, 0, outer)))).toMatchObject({ editable: false, unread: true });
    // A track of size 0 ("to the end") that would swallow the udta after it, in a large one.
    const swallowing = box("trak", zeros(8));
    swallowing.writeUInt32BE(0, 0);
    const swallowed = box("moov", fullBox("mvhd", 0, 0, zeros(8), u32(1000), u32(5000), zeros(80)), track, swallowing,
      box("udta", box("rsed", Buffer.from("{}"))));
    expect(await mp4Facts(write("zero-size.mp4", swallowed))).toMatchObject({ editable: false, unread: true });
  });

  it("gives up on a movie box too large to read whole that is cut into countless small ones", async () => {
    const countless = box("moov", Buffer.alloc(17 << 20, box("free")));
    expect(await mp4Facts(write("countless.mp4", box("ftyp", zeros(8)), countless))).toEqual({ editable: false, unread: true });
  });

  it("says it could not read a movie box whose read came back short", async () => {
    const file = write("short-read.mp4", moov(90000, 0, box("udta", box("rsed", Buffer.from("{}")))));
    const open = fsp.open.bind(fsp);
    // The file changes under the read: the movie box's bytes stop after its first child.
    const spy = vi.spyOn(fsp, "open").mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number; buffer: Buffer }>;
      return Object.assign(handle, { read: async (buffer: Buffer, offset: number, length: number, position: number) =>
        length > 16 ? { bytesRead: 0, buffer } : read(buffer, offset, length, position) });
    });
    try {
      expect(await mp4Facts(file)).toEqual({ editable: false, unread: true });
    } finally {
      spy.mockRestore();
    }
  });

  it("reads the first movie box, and takes a udta's closing zero word as its end", async () => {
    const editable = moov(90000, 0, box("udta", box("rsed", Buffer.from('{"version":1,"sounds":[],"camera":null}'))));
    expect(await mp4Facts(write("two-moov.mp4", editable, moov(90000)))).toMatchObject({ editable: true });
    const closed = moov(90000, 0, box("udta", box("name", Buffer.from("A")), zeros(4)));
    expect(await mp4Facts(write("zero-word.mp4", closed))).toEqual({ editable: false });
  });
});

describe("mp4Duration", () => {
  it("ends at the last fragment's start plus its samples, from per-sample, tfhd or trex durations", async () => {
    expect(await mp4Duration(write("samples.mp4", box("ftyp", zeros(8)), moov(90000), fragment(0, [3000, 3000]), fragment(90000, [3000, 3000, 3000])))).toBeCloseTo(1.1);
    expect(await mp4Duration(write("tfhd.mp4", moov(1000), fragment(0, { count: 30, tfhdDefault: 40 }), fragment(1200, { count: 30, tfhdDefault: 40 })))).toBeCloseTo(2.4);
    expect(await mp4Duration(write("trex.mp4", moov(48000, 1024), fragment(0, { count: 47 })))).toBeCloseTo(47 * 1024 / 48000);
  });
  it("keeps the last complete fragment of a file cut short, and says nothing for what is not an MP4", async () => {
    const head = Buffer.concat([moov(1000), fragment(0, { count: 10, tfhdDefault: 100 })]);
    // Cut inside the second fragment's moof: the first is the last one complete.
    expect(await mp4Duration(write("cut.mp4", head, fragment(1000, { count: 10, tfhdDefault: 100 }).subarray(0, 30)))).toBeCloseTo(1);
    expect(await mp4Duration(write("text.mp4", Buffer.from("not a movie at all")))).toBeUndefined();
    // A 64-bit movie header whose length is all ones says "unknown", not 1.8e19 / timescale seconds (review pass 1, F5).
    const unknown = box("moov", fullBox("mvhd", 1, 0, zeros(16), u32(1000), Buffer.alloc(8, 0xff), zeros(80)));
    expect(await mp4Duration(write("unknown64.mp4", unknown))).toBeUndefined();
    const known = box("moov", fullBox("mvhd", 1, 0, zeros(16), u32(1000), Buffer.from([0, 0, 0, 0, 0, 0, 0x0b, 0xb8]), zeros(80)));
    expect(await mp4Duration(write("known64.mp4", known))).toBe(3);
    expect(await mp4Duration(write("empty.mp4"))).toBeUndefined();
    expect(await mp4Duration(path.join(dir, "missing.mp4"))).toBeUndefined();
  });
  const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
  it.skipIf(!ffmpeg)("matches ffprobe on a fragmented MP4 like the capture host's, and on a plain one", async () => {
    const make = (name: string, movflags: string[]): string => {
      const file = path.join(dir, name);
      spawnSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30", "-f", "lavfi", "-i", "sine=sample_rate=48000",
        "-t", "3.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", "-c:a", "aac", ...movflags, file]);
      return file;
    };
    const probe = (file: string): number => Number(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).stdout.toString());
    for (const file of [make("frag.mp4", ["-movflags", "frag_keyframe+empty_moov+default_base_moof"]), make("plain.mp4", [])])
      expect(await mp4Duration(file)).toBeCloseTo(probe(file), 2);
  });
});
