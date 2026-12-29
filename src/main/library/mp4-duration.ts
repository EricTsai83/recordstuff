/**
 * How long an MP4 plays, read from its boxes rather than by decoding it, for the
 * Recordings tab (docs/system-design/desktop.md#recordings). The capture host
 * writes fragmented MP4, whose `mvhd` says 0: the length is the last fragment's
 * start (`tfdt`) plus its samples' durations (`trun`, or the defaults in `tfhd`
 * and `trex`), in its track's `mdhd` timescale. A plain MP4 keeps its length
 * in `mvhd`. Only box headers are read on the way, so a long recording costs
 * one small read per fragment, never its media.
 */
import fs from "node:fs/promises";
import { PROVENANCE_BOX, PROVENANCE_LIMIT } from "../../shared/provenance";

interface Box { type: string; start: number; size: number; header: number }

/**
 * The boxes inside `data` from `from` to `to`, inside a movie or fragment box; a truncated last box is left out, as is one of
 * size 0, which means "to the end of the file" only at the top of one, as the worker's reader takes it.
 */
function children(data: Buffer, from = 0, to = data.length): Box[] {
  const boxes: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = data.readUInt32BE(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) break;
      size = Number(data.readBigUInt64BE(at + 8)); header = 16;
    }
    if (size < header || at + size > to) break;
    boxes.push({ type: data.toString("latin1", at + 4, at + 8), start: at, size, header });
    at += size;
  }
  return boxes;
}
/**
 * Whether `boxes` run from `from` to `to`: a box that overran, was cut short or had size 0 ends them early. Fewer than
 * eight zero bytes may follow them (QuickTime ends a `udta` with a zero word); `zero` says whether bytes are zero.
 */
const covers = (boxes: Box[], from: number, to: number, zero: (at: number, length: number) => boolean): boolean => {
  const last = boxes[boxes.length - 1];
  const end = last ? last.start + last.size : from;
  return end === to || (to - end < 8 && to > end && zero(end, to - end));
};
const zeroIn = (data: Buffer) => (at: number, length: number): boolean => data.subarray(at, at + length).every((byte) => byte === 0);
const inside = (data: Buffer, box: Box): Box[] => children(data, box.start + box.header, box.start + box.size);
const find = (boxes: Box[], type: string): Box | undefined => boxes.find(b => b.type === type);
/** A full box's version, then the offset its fields start at. */
const full = (data: Buffer, box: Box): { version: number; flags: number; at: number } => {
  const at = box.start + box.header;
  return { version: data[at]!, flags: data.readUIntBE(at + 1, 3), at: at + 4 };
};
const uint = (data: Buffer, at: number, wide: boolean): number => wide ? Number(data.readBigUInt64BE(at)) : data.readUInt32BE(at);

interface Track { timescale: number; defaultDuration: number }

/**
 * Each track's timescale and fragment default duration, the movie's own length when it states one, and whether it is
 * an editable recording (plan 087): its `udta` holds RecordStuff's `rsed` description.
 */
function movie(data: Buffer): { tracks: Map<number, Track>; seconds?: number; editable: boolean; description?: string; provenance?: string; intact: boolean } {
  const top = children(data);
  const udta = find(top, "udta");
  const marks = udta !== undefined ? inside(data, udta) : [];
  const rsed = find(marks, "rsed");
  const editable = rsed !== undefined;
  // A `udta` whose boxes do not add up may hide the mark: plain is then not known.
  // A movie box whose boxes do not add up may hide a `udta` and its mark the same way (council review, 2026-12-03).
  const intact = covers(top, 0, data.length, zeroIn(data))
    && (udta === undefined || covers(marks, udta.start + udta.header, udta.start + udta.size, zeroIn(data)));
  // The description itself (at most 4 KiB, as the engine writes it), for what the recording holds (plan 100).
  const length = rsed ? rsed.size - rsed.header : 0;
  const description = rsed && length > 0 && length <= 4096 ? data.toString("utf8", rsed.start + rsed.header, rsed.start + rsed.size) : undefined;
  // A saved copy's provenance (plan 100, D4): where it came from, at most 4 KiB as Save a copy… writes it.
  const rsfm = udta !== undefined ? find(inside(data, udta), PROVENANCE_BOX) : undefined;
  const provenanceLength = rsfm ? rsfm.size - rsfm.header : 0;
  const provenance = rsfm && provenanceLength > 0 && provenanceLength <= PROVENANCE_LIMIT ? data.toString("utf8", rsfm.start + rsfm.header, rsfm.start + rsfm.size) : undefined;
  const tracks = new Map<number, Track>();
  let seconds: number | undefined;
  const mvhd = find(top, "mvhd");
  if (mvhd) {
    const { version, at } = full(data, mvhd);
    const wide = version === 1;
    const timescale = data.readUInt32BE(at + (wide ? 16 : 8));
    // All ones means unknown, in either width; the 64-bit value is compared before it loses precision.
    const unknown = wide ? data.readBigUInt64BE(at + 20) === 0xffffffffffffffffn : data.readUInt32BE(at + 12) === 0xffffffff;
    const duration = uint(data, at + (wide ? 20 : 12), wide);
    if (timescale > 0 && duration > 0 && !unknown) seconds = duration / timescale;
  }
  for (const trak of top.filter(b => b.type === "trak")) {
    const parts = inside(data, trak);
    const tkhd = find(parts, "tkhd");
    const mdia = find(parts, "mdia");
    const mdhd = mdia && find(inside(data, mdia), "mdhd");
    if (!tkhd || !mdhd) continue;
    const head = full(data, tkhd);
    const id = data.readUInt32BE(head.at + (head.version === 1 ? 16 : 8));
    const media = full(data, mdhd);
    tracks.set(id, { timescale: data.readUInt32BE(media.at + (media.version === 1 ? 16 : 8)), defaultDuration: 0 });
  }
  const mvex = find(top, "mvex");
  for (const trex of mvex ? inside(data, mvex).filter(b => b.type === "trex") : []) {
    const { at } = full(data, trex);
    const track = tracks.get(data.readUInt32BE(at));
    if (track) track.defaultDuration = data.readUInt32BE(at + 8);
  }
  return { tracks, editable, intact, ...(seconds === undefined ? {} : { seconds }), ...(description === undefined ? {} : { description }),
    ...(provenance === undefined ? {} : { provenance }) };
}

/** Where a fragment ends, in seconds: the longest of its tracks. */
function fragmentEnd(data: Buffer, tracks: Map<number, Track>): number | undefined {
  let end: number | undefined;
  for (const traf of children(data).filter(b => b.type === "traf")) {
    const parts = inside(data, traf);
    const tfhd = find(parts, "tfhd");
    const tfdt = find(parts, "tfdt");
    if (!tfhd || !tfdt) continue;
    const head = full(data, tfhd);
    const track = tracks.get(data.readUInt32BE(head.at));
    if (!track?.timescale) continue;
    let field = head.at + 4;
    if (head.flags & 0x1) field += 8;
    if (head.flags & 0x2) field += 4;
    const defaultDuration = head.flags & 0x8 ? data.readUInt32BE(field) : track.defaultDuration;
    const decode = full(data, tfdt);
    let ticks = uint(data, decode.at, decode.version === 1);
    for (const trun of parts.filter(b => b.type === "trun")) {
      const run = full(data, trun);
      const count = data.readUInt32BE(run.at);
      let at = run.at + 4 + (run.flags & 0x1 ? 4 : 0) + (run.flags & 0x4 ? 4 : 0);
      const stride = [0x100, 0x200, 0x400, 0x800].filter(flag => run.flags & flag).length * 4;
      if (!(run.flags & 0x100)) { ticks += count * defaultDuration; continue; }
      for (let sample = 0; sample < count && at + 4 <= trun.start + trun.size; sample++, at += stride) ticks += data.readUInt32BE(at);
    }
    const seconds = ticks / track.timescale;
    end = Math.max(end ?? 0, seconds);
  }
  return end;
}

/**
 * A `moov` up to this size is read whole; a larger one holds a long plain recording's sample tables, and no more than
 * this is read of it either.
 */
const MOOV_LIMIT = 16 << 20;
/** What a read counts for at least, so a `moov` of countless tiny boxes reaches the limit too. */
const READ_COST = 4096;
/** A box this module reads whole inside a large `moov`: a movie header, a description, the fragment defaults. */
const SMALL_BOX = 1 << 20;

type Read = (at: number, length: number) => Promise<Buffer>;

/**
 * The headers of the boxes from `from` to `to` in the file, read one by one, and whether they run to `to`: a box that
 * overruns it, or a read cut short, ends them early.
 */
async function scan(read: Read, from: number, to: number): Promise<{ boxes: Box[]; intact: boolean }> {
  const boxes: Box[] = [];
  for (let at = from; at + 8 <= to;) {
    const head = await read(at, 16);
    if (head.length < 8) break;
    let size = head.readUInt32BE(0);
    let header = 8;
    if (size === 1) { if (head.length < 16) break; size = Number(head.readBigUInt64BE(8)); header = 16; }
    if (size < header || at + size > to) break;
    boxes.push({ type: head.toString("latin1", 4, 8), start: at, size, header });
    at += size;
  }
  const last = boxes[boxes.length - 1];
  const end = last ? last.start + last.size : from;
  const tail = end < to && to - end < 8 ? await read(end, to - end) : undefined;
  return { boxes, intact: covers(boxes, from, to, () => tail !== undefined && tail.length === to - end && tail.every((byte) => byte === 0)) };
}

const wrap = (type: string, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};

/**
 * A `moov` too large to read whole, rebuilt from what this module reads of it, by offset and never its sample tables:
 * the movie header, `udta`'s small children, `mvex`, and each track's `tkhd` and `mdhd`. Without it a long editable
 * recording read as plain, and its Video was handed out as the original with the camera and every sound (council
 * review, 2026-12-03). `complete` is false when the boxes that could hold the mark could not all be read. Throws past
 * `MOOV_LIMIT`: a real one takes some dozens of small reads.
 */
async function summary(readAny: Read, readExact: Read, from: number, to: number): Promise<{ data: Buffer; complete: boolean }> {
  let left = MOOV_LIMIT;
  const limited = (inner: Read): Read => async (at, length) => {
    left -= Math.max(length, READ_COST);
    if (left < 0) throw new Error("more than a recording's movie box holds");
    return inner(at, length);
  };
  const read = limited(readAny), exact = limited(readExact);
  const parts: Buffer[] = [];
  // Only what can hide the mark counts: the movie box's and `udta`'s own boxes, and the mark itself. A large or broken
  // box elsewhere costs the length or the provenance, never whether the recording is editable.
  let complete = true;
  const whole = async (box: Box, mark = false): Promise<Buffer | undefined> => {
    if (box.size <= SMALL_BOX) return exact(box.start, box.size);
    if (mark) complete = false;
    return undefined;
  };
  const within = async (box: Box, mark = false): Promise<Box[]> => {
    const { boxes, intact } = await scan(read, box.start + box.header, box.start + box.size);
    if (!intact && mark) complete = false;
    return boxes;
  };
  for (const box of await within({ type: "moov", start: from, size: to - from, header: 0 }, true)) {
    if (box.type === "mvhd" || box.type === "mvex") {
      const data = await whole(box);
      if (data) parts.push(data);
    } else if (box.type === "udta") {
      // Only RecordStuff's description and provenance are read; any other child is passed over by its header.
      const kept: Buffer[] = [];
      for (const child of await within(box, true)) {
        if (child.type !== "rsed" && child.type !== PROVENANCE_BOX) continue;
        const data = await whole(child, child.type === "rsed");
        if (data) kept.push(data);
      }
      parts.push(wrap("udta", ...kept));
    } else if (box.type === "trak") {
      const inner = await within(box);
      const tkhd = inner.find(b => b.type === "tkhd");
      const mdia = inner.find(b => b.type === "mdia");
      const mdhd = mdia && (await within(mdia)).find(b => b.type === "mdhd");
      const head = tkhd && await whole(tkhd);
      const media = mdhd && await whole(mdhd);
      if (head && media) parts.push(wrap("trak", head, wrap("mdia", media)));
    }
  }
  return { data: Buffer.concat(parts), complete };
}

/** The playing time in seconds, or undefined for a file whose boxes do not say. Never throws. */
export async function mp4Duration(filePath: string): Promise<number | undefined> {
  return (await mp4Facts(filePath)).seconds;
}

/**
 * What the Recordings tab reads of a file's boxes: its playing time, if they say, whether it is editable, and a saved
 * copy's provenance (plan 100), unparsed. `unread` says the movie box could not be read, so `editable` is a guess.
 */
export async function mp4Facts(filePath: string): Promise<{ seconds?: number; editable: boolean; description?: string; provenance?: string; unread?: true }> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const { size } = await handle.stat();
    const header = Buffer.alloc(16);
    const read = async (at: number, length: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle!.read(buffer, 0, length, at);
      return buffer.subarray(0, bytesRead);
    };
    // A box read whole must be read whole: one cut short throws, and what the file holds is then unread (council review).
    const exact = async (at: number, length: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length);
      for (let done = 0; done < length;) {
        const { bytesRead } = await handle!.read(buffer, done, length - done, at + done);
        if (bytesRead === 0) throw new Error(`read ${done} of ${length} bytes at ${at}`);
        done += bytesRead;
      }
      return buffer;
    };
    let moov: Buffer | undefined;
    let moovComplete = true;
    let lastMoof: { at: number; size: number } | undefined;
    // Box headers only, from the start: every fragment is a moof and an mdat.
    for (let at = 0; at + 8 <= size;) {
      const { bytesRead } = await handle.read(header, 0, 16, at);
      if (bytesRead < 8) break;
      let boxSize = header.readUInt32BE(0);
      let headerSize = 8;
      if (boxSize === 1) { if (bytesRead < 16) break; boxSize = Number(header.readBigUInt64BE(8)); headerSize = 16; }
      else if (boxSize === 0) boxSize = size - at;
      if (boxSize < headerSize || at + boxSize > size) break;
      const type = header.toString("latin1", 4, 8);
      // Both stay small: a movie header and one second's fragment index, never the media.
      // The first movie box, as the worker reads it: a later one never overrides what the first one says.
      if (type === "moov" && !moov) {
        if (boxSize <= MOOV_LIMIT) moov = await exact(at + headerSize, boxSize - headerSize);
        else ({ data: moov, complete: moovComplete } = await summary(read, exact, at + headerSize, at + boxSize));
      }
      if (type === "moof" && boxSize <= 16 << 20) lastMoof = { at: at + headerSize, size: boxSize - headerSize };
      at += boxSize;
    }
    // No movie box read: whether it is editable is not known, which a caller handing the file out must not take as plain.
    if (!moov) return { editable: false, unread: true };
    const { tracks, seconds, editable, description, provenance, intact } = movie(moov);
    const fragment = lastMoof ? fragmentEnd(await read(lastMoof.at, lastMoof.size), tracks) : undefined;
    const result = fragment ?? seconds;
    const facts = { editable, ...(description === undefined ? {} : { description }), ...(provenance === undefined ? {} : { provenance }),
      ...(!editable && !(moovComplete && intact) ? { unread: true as const } : {}) };
    return result !== undefined && Number.isFinite(result) && result > 0 ? { seconds: result, ...facts } : facts;
  } catch {
    return { editable: false, unread: true };
  } finally {
    await handle?.close().catch(() => {});
  }
}
