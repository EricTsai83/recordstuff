/**
 * The Recordings tab's library (docs/system-design/desktop.md#recordings): the
 * videos in the output folder, newest first, with their length and size, and
 * the one way the sandboxed Settings page reaches their bytes.
 *
 * The page only ever holds ids. Each listing maps an id to a file it found
 * directly in the folder; `handle` serves the video (with byte ranges, so the
 * player can seek) or a thumbnail for a listed id and nothing else, and the
 * actions resolve the same way. A recording still being written keeps its
 * `.recording.mp4` name and is not listed. Listing is a read of the folder on
 * request (the window opening or regaining focus, Show last recording, a file
 * moved to the Trash, and while the window is open a recording saved or the
 * folder changed) and, only while RecordStuff's window is open, after the
 * folder's own change events (`watch`); never a timer or a poll.
 *
 * Folders (plan 071, 2026-10-09) are the output folder's own subfolders, one level deep: their direct videos are listed
 * with the folder's name, so Finder and the tab always agree and nothing else is stored. A recording moves between them
 * as a rename does, never replacing another file; new recordings are still saved in the output folder itself.
 *
 * Move to Trash waits `UNDO_TRASH_MS` before the file goes (2026-10-05): the card leaves at once and Undo (or ⌘Z)
 * brings it back meanwhile. A file in the Trash cannot be put back from here (the Trash's new name is not reported,
 * and macOS keeps apps out of `~/.Trash`), so the move itself waits instead; closing or hiding the window and quitting
 * move every waiting file at once.
 */
import { createHash } from "node:crypto";
import { watch as watchFolder, type Dirent, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { mp4Facts } from "./mp4-duration";
import { errnoCode } from "../lib/errors";
import { mapLimited } from "../lib/map-limited";
import { retryWhileHeldOpen } from "../lib/held-open";
import { fileResponse } from "../lib/file-response";
export { parseRange } from "../lib/file-response";
import { fileNameProblem, folderNameProblem, type EditMoveProblem, type FileNameProblem, type FolderProblem } from "../../shared/file-name";
import { moveTarget } from "../lib/move-target";
import { SerialQueue } from "../lib/serial-queue";
import { hasEditableMarker, recordingTitle } from "../../shared/versions";
import { parseEditableDescription } from "../../shared/editable";
import { parseProvenance, type CopyForm, type Provenance } from "../../shared/provenance";

export const MEDIA_SCHEME = "recordstuff-media";
/**
 * What the scheme is registered with before ready, by the app and by the Settings fixture alike: standard and
 * streaming, so <video> can fetch byte ranges, and allowed by the page's CSP as a secure origin. CORS-enabled (plan
 * 087), with every file answered as readable by any page (`fileResponse`), so the edit view's media, fetched with
 * `crossOrigin="anonymous"`, can be played through Web Audio at the volumes the edit sets; a request without CORS, as
 * every other player's, is served as before.
 */
export const MEDIA_SCHEME_PRIVILEGES = { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } as const;
/** `drag` gives the Video, what the card plays; `dragOriginal` (⌥-drag) the recording as made (plan 100). */
export type RecordingFileAction = "reveal" | "open" | "trash" | "drag" | "dragOriginal";
export const RECORDING_FILE_ACTIONS: readonly RecordingFileAction[] = ["reveal", "open", "trash", "drag", "dragOriginal"];

export interface RecordingFile {
  id: string;
  path: string;
  name: string;
  size: number;
  /** When it was recorded: the name's own timestamp for the app's files, otherwise the file's birth time. */
  recordedAt: number;
  /** Seconds, once read; a file whose boxes do not say has none. */
  duration?: number;
  /** An editable recording (plan 087), once its boxes are read. */
  editable?: true;
  /** What an editable recording holds, from its description: whether it has a camera (plan 100's Share…). */
  editableCamera?: boolean;
  /** Changes whenever the file does, so a cached thumbnail is never shown for new content. */
  version: string;
  /** The subfolder it is in, by name; absent for one directly in the output folder. */
  folder?: string;
  /** A copy Save a copy… made (plan 100, D4): the name of the recording it was saved from, listed or as it was then. */
  savedFrom?: string;
  /** The copies saved from it that are in the tab's folders, newest first, found by the provenance in each (D4). */
  copies?: SavedCopy[];
}
/** A copy saved from a recording (plan 100, D4): a video listed beside it, or its sound alone, which is no card. */
export interface SavedCopy {
  path: string;
  name: string;
  form: CopyForm;
  /** When it was saved, in milliseconds since the epoch. */
  saved: number;
}
/** A subfolder of the output folder the tab offers (`isFolderName`): one holding videos, or nothing at all. */
export interface LibraryFolder {
  name: string;
  /** Holds no visible file (a recording waiting for the Trash aside), so it may be deleted. */
  empty: boolean;
}
export interface LibraryState {
  dir: string;
  loading: boolean;
  failed: boolean;
  files: RecordingFile[];
  /** By name, as Finder sorts them; absent until the first listing. */
  folders?: LibraryFolder[];
  /** The last file Move to Trash took off the list, which Undo brings back until it is really moved. */
  trashed?: { name: string };
  /** Name shown in the failure notice until the next action. The file may have disappeared during the Undo delay. */
  trashFailed?: string;
}
/** `made`: whether the picture was made, once settled; `picture`: it, once made. */
interface Thumbnail { version: string; jpeg: Promise<Buffer | undefined>; made?: boolean; picture?: Buffer }
/** Keep the exact file and device IDs through the Undo window. Different 64-bit IDs can round to the same number. */
interface PendingTrash { path: string; name: string; ino: bigint; dev: bigint; timer: ReturnType<typeof setTimeout>; moving?: Promise<void> }
export type { EditMoveProblem };
/** What `beforeMove` rejects with: the problem, and the folder that could not be written. */
export class MoveFailure extends Error {
  constructor(readonly problem: EditMoveProblem, readonly folder: string, readonly code: string | undefined, readonly free?: number) {
    super(`${problem}: ${folder}${code ? ` (${code})` : ""}`);
  }

  /** The failure an edit's write rejected with, by its system code: a full disk, no permission, a read-only disk, else. */
  static of(cause: unknown, folder: string, free?: number): MoveFailure {
    const code = errnoCode(cause);
    const problem: EditMoveProblem = code === "ENOSPC" || code === "EDQUOT" ? "editDiskFull" : code === "EACCES" || code === "EPERM" ? "editNoPermission"
      : code === "EROFS" ? "editReadOnly"
        // The edit store's own refusals (edit-store.ts `prepareMove`): an edit unreadable or made for another file.
        : code === "EBADMSG" || code === "ESTALE" ? "editUnreadable" : "editFailed";
    return new MoveFailure(problem, folder, code, problem === "editDiskFull" ? free : undefined);
  }
}
/** Why a rename did not happen; `fileNameProblem`'s reasons, a name already taken, the file system refusing, or the edit. */
export type RenameProblem = FileNameProblem | "exists" | "missing" | "failed" | EditMoveProblem;
/** Why a move did not happen: a rename's reasons, or the folder it was to go to is no longer offered. */
export type MoveProblem = RenameProblem | "folderMissing";
export interface LibraryDeps {
  dir: () => string;
  /** The listing changed; the UI re-projects. */
  changed: () => void;
  /** A JPEG of the video's picture, or undefined when none can be made. */
  thumbnail: (filePath: string) => Promise<Buffer | undefined>;
  trash: (filePath: string) => Promise<void>;
  /** Resolves to an error message, empty on success, as `shell.openPath` does. */
  open: (filePath: string) => Promise<string>;
  reveal: (filePath: string) => void;
  /** A recording really went to the Trash (its Undo is over): what was made from it goes too (plan 100). */
  trashed?: (filePath: string) => void;
  /**
   * Before a recording (or, with `folder`, every recording of a category) moves from `from` to `to` in the tab: what
   * must follow it is written for the new path first (its edit, plan 100). A rejection keeps the file where it is, and
   * its `MoveFailure` says why.
   */
  beforeMove?: (from: string, to: string, folder?: true) => Promise<void>;
  /** After it moved (`moved`), or did not: what `beforeMove` wrote is finished or taken back. */
  afterMove?: (from: string, to: string, moved: boolean, folder?: true) => Promise<void>;
  log: (message: string) => void;
  /**
   * A recording's identity hash, as its edit and a saved copy's provenance know it (edit-store.ts `sourceIdentity`), to
   * find each saved copy's recording (plan 100, D4); without it a copy only says the name it was saved from.
   */
  identity?: (filePath: string) => Promise<string>;
  /** Milliseconds on a monotonic clock; paces publishing lengths. */
  now?: () => number;
  /** Thumbnails made at once; `THUMBNAILS_AT_ONCE` unless a measurement compares another (`Infinity` for no limit). */
  thumbnailsAtOnce?: number;
}

const VIDEO = /\.(mp4|m4v|mov)$/i;
/** A sound file, which may be a copy saved as Sound only (plan 100). */
const SOUND = /\.m4a$/i;
/**
 * Thumbnails held in memory, a few screens of cards: each is a JPEG of some tens of kilobytes, and a
 * menu bar app stays running for days. The least recently shown goes first and is made again if shown.
 */
export const THUMBNAILS_KEPT = 64;
/**
 * Thumbnails made at once: a fast scroll brings many cards near the view together, and each is a QuickLook read of
 * the video; the rest wait their turn instead of all reading the disk and decoding at the same time. The newest asked
 * goes first (2026-10-08): after a fast scroll those are the cards in view, while the ones asked on the way past wait.
 * Four, measured on an M1 Pro (`pnpm measure:thumbnails`, 2026-10-08): QuickLook made 240 pictures as fast as with no
 * limit, while three left them waiting several times longer.
 */
export const THUMBNAILS_AT_ONCE = 4;
/** How long the folder stays quiet before it is listed again: a save, a copy or a move to the Trash is a burst of events. */
export const WATCH_SETTLE_MS = 250;
/** How often lengths read so far are published while a long folder is still being read. */
export const LENGTHS_PUBLISH_MS = 500;
/** How long a picture that could not be made waits before its one more attempt. */
const THUMBNAIL_RETRY_MS = 300;
/**
 * How long a recording moved to the Trash can be brought back before it is really moved: longer than its toast stays
 * (2026-10-06, formerly 10 s), since ⌘Z still works once the toast has gone, and waiting only keeps the file in place.
 */
export const UNDO_TRASH_MS = 30_000;
/** File-system requests a listing keeps in flight: a large output folder must not hold up main's other reads and writes. */
const LISTING_CONCURRENCY = 16;
/**
 * `2026-10-04 14-02-11.mp4`, or `-2` and on when a name was taken (recording-name.ts formatTimestamp), and either followed by
 * words of the user's or the export's after a space or a bracket: `2026-10-04 14-02-11 Demo.mp4`,
 * `2026-10-04 14-02-11（已編輯）.mp4`, and an editable recording's marker, `2026-10-04 14-02-11.recordstuff.mp4` (plan 100) (2026-10-26: a name lengthened in the tab kept its file's time instead, and a copy's
 * or an old file's could put it on another day, as Codex's computer-use round found).
 */
const STAMPED = /^(\d{4})-(\d{2})-(\d{2}) (\d{2})-(\d{2})-(\d{2})(?:-\d+)?(?:[ \u3000(（].*)?(?:\.recordstuff)?\.mp4$/i;

/** The local time an app-named file was started at, read from the name's start, or undefined for any other name. */
export function stampedTime(name: string): number | undefined {
  const match = STAMPED.exec(name);
  if (!match) return undefined;
  const [, y, mo, d, h, mi, s] = match.map(Number) as number[];
  const time = new Date(y!, mo! - 1, d!, h!, mi!, s!).getTime();
  return Number.isFinite(time) ? time : undefined;
}

/** A video in the folder the library lists: not hidden, not still recording. */
export function isListedName(name: string): boolean {
  return !name.startsWith(".") && VIDEO.test(name) && !name.endsWith(".recording.mp4");
}

/** A name ending in an extension: a package such as `iMovie Library.imovielibrary` or `Foo.app`, or a file. */
const EXTENSION = /\.[a-z][a-z0-9-]*$/i;
/**
 * A subfolder the tab may offer: not hidden and not a package (2026-10-09). An output folder such as `~/Movies` also holds
 * the libraries of other apps, which are folders to the file system; a folder holding files but no video is left out too.
 */
export function isFolderName(name: string): boolean {
  return !name.startsWith(".") && !EXTENSION.test(name);
}

/**
 * Whether a change the recursive watch reports, by its path under the output folder, can change the listing: a listed
 * name in the folder or a direct subfolder, or a possible subfolder of the folder itself. Deeper changes, a recording's
 * growing `.recording.mp4` and other files are not; a change of what an empty folder holds waits for the next focus.
 */
export function listsAgain(name: string): boolean {
  const parts = name.split(/[\\/]/);
  if (parts.length === 1) return watchedName(parts[0]!) || isFolderName(parts[0]!);
  return parts.length === 2 && isFolderName(parts[0]!) && watchedName(parts[1]!);
}

/** A listed video, or a sound file that may be a saved copy listed under its recording (plan 100, Codex F2). */
function watchedName(name: string): boolean {
  return isListedName(name) || (!name.startsWith(".") && SOUND.test(name));
}

/**
 * Whether an event the recursive watch reports, by its path under `dir`, lists the folder again: a listed name in it or a
 * direct subfolder (`listsAgain`), an event with no name, and a possible subfolder only if it is listed (it went or was
 * renamed) or is now a folder (it was made). FSEvents also names the watched folder itself, under its own name, with a type
 * that differs from one macOS to another (2026-10-09 CI): no such folder is inside it, so that event lists nothing, while a
 * subfolder of the same name is still followed (review pass 1, F5).
 */
export async function relists(dir: string, name: string, folders: readonly LibraryFolder[]): Promise<boolean> {
  if (!name) return true;
  if (!listsAgain(name)) return false;
  if (/[\\/]/.test(name) || watchedName(name)) return true;
  if (folders.some(entry => entry.name === name)) return true;
  return fs.stat(path.join(dir, name)).then(stat => stat.isDirectory(), () => false);
}

/** Renames a folder; on Windows, where a file another program holds open in it refuses the rename for a moment, it is tried again. */
function renameHeldFolder(from: string, to: string): Promise<void> {
  return retryWhileHeldOpen(() => fs.rename(from, to));
}

/** Changes whenever the file's bytes do, as far as its size and modification time tell. */
function fileVersion(stat: { size: number; mtimeMs: number }): string {
  return `${stat.size}-${Math.round(stat.mtimeMs)}`;
}

/** Stable for a path, so the page keeps a card, its focus and its thumbnail across refreshes. */
export function fileId(filePath: string): string {
  return createHash("sha256").update(filePath).digest("hex").slice(0, 20);
}

export class RecordingsLibrary {
  private current: LibraryState;
  private durations = new Map<string, { version: string; seconds: number | undefined; editable: boolean; camera?: boolean; provenance?: Provenance }>();
  /**
   * Sound files in the tab's folders (plan 100): no card of their own, but one saved by Save a copy… is listed under its
   * recording.
   */
  private sounds: Array<{ path: string; name: string; version: string }> = [];
  /** A listed recording's identity hash, by path, for the file's version it was read from: what a copy's provenance names. */
  private identities = new Map<string, { version: string; hash: string | undefined }>();
  /** Saved copies found by their provenance: each copy's recording's name, and each recording's copies (D4). */
  private links: { from: Map<string, string>; copies: Map<string, SavedCopy[]> } = { from: new Map(), copies: new Map() };
  /** `made` once the picture exists: only then does it belong to the bytes rather than to a path still to be read. */
  private thumbnails = new Map<string, Thumbnail>();
  /** Thumbnails being made, at most `THUMBNAILS_AT_ONCE`, and the ones waiting their turn, newest last. */
  private thumbnailsMaking = 0;
  private thumbnailsWaiting: Array<() => void> = [];
  private generation = 0;
  /**
   * Paths a rename moved cached lengths and thumbnails to, with the last listing begun by then: that listing, read
   * before the rename, does not list the new name, and must not take its caches away (`forget`).
   */
  private carried = new Map<string, number>();
  /** Bumped as the window closes: lengths still to be read wait for the next listing instead of reading on unseen. */
  private lengthsRun = 0;
  /** The listing being read, and the one requested meanwhile, which every later caller shares. */
  private listing: Promise<void> | undefined;
  private relisting: Promise<void> | undefined;
  /** The folder watched while the window is open, and the listing its last burst of events is waiting for. */
  private watcher: { dir: string; ino: number; handle: FSWatcher; settle?: ReturnType<typeof setTimeout> | undefined } | undefined;
  /** A folder that could not be watched is said once, not on every focus. */
  private unwatchable: string | undefined;
  /** The window wants the folder followed, whether or not a watcher could be attached yet (review pass 1, F2). */
  private watching = false;
  /** The folder `watch` is looking at before it attaches, so a second focus meanwhile does not look again. */
  private attaching: string | undefined;
  /** Settles once the last listing's unknown lengths are read and published, or a newer listing abandoned them. */
  lengths: Promise<void> = Promise.resolve();
  /**
   * Files Move to Trash took off the list, oldest first, each waiting for its timer (or a flush) to be moved. Once its
   * move has begun (`moving`) it can no longer be undone and every later flush waits on that same move.
   */
  private pendingTrash: PendingTrash[] = [];
  /** The last delayed move that failed, until the next action on a file. */
  private trashFailed: string | undefined;

  constructor(private readonly deps: LibraryDeps) {
    this.current = { dir: deps.dir(), loading: true, failed: false, files: [], folders: [] };
  }

  get state(): LibraryState {
    // Only a file whose move has not begun can still be brought back.
    const trashed = this.pendingTrash.findLast(entry => !entry.moving);
    return trashed || this.trashFailed
      ? { ...this.current, ...(trashed ? { trashed: { name: trashed.name } } : {}), ...(this.trashFailed ? { trashFailed: this.trashFailed } : {}) }
      : this.current;
  }

  find(id: string): RecordingFile | undefined {
    return this.current.files.find(file => file.id === id);
  }

  /**
   * Lists the folder and resolves once the listing is published, so an entry can open on it at once.
   * Lengths not yet known are read afterwards in the background, one file at a time, and published as
   * they are read, at most every `LENGTHS_PUBLISH_MS` (`lengths` settles once all are); a newer refresh abandons them.
   *
   * One listing reads the folder at a time. Opening Settings asks twice (the show, then the focus it
   * brings), and a saved recording's entry once more: requests made while a listing runs share one
   * more listing after it, so each still sees the folder as it was when it asked.
   */
  refresh(): Promise<void> {
    if (!this.listing) return this.listing = this.list().finally(() => { this.listing = undefined; });
    const next = (): Promise<void> => { this.relisting = undefined; return this.refresh(); };
    return this.relisting ??= this.listing.then(next, next);
  }

  /**
   * A listing for an open window only. A save or a changed folder asks for one; with the window closed nothing would
   * show it, and the window lists the folder itself when it opens (and Show last recording before it does), so the
   * folder and every new file's boxes are not read for nobody, right as the next recording may start.
   */
  refreshIfWatched(): Promise<void> {
    return this.watching ? this.refresh() : Promise.resolve();
  }

  private async list(): Promise<void> {
    const generation = ++this.generation;
    const run = this.lengthsRun;
    const dir = this.deps.dir();
    if (dir !== this.current.dir) this.current = { dir, loading: true, failed: false, files: [], folders: [] };
    let files: RecordingFile[];
    const folders: LibraryFolder[] = [];
    const soundPaths: string[] = [];
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      // A file waiting to go to the Trash is already gone as far as the tab is concerned.
      const waiting = new Set(this.pendingTrash.map(item => item.path));
      const videos = (inside: string, found: Dirent[], folder?: string): Array<{ name: string; filePath: string; folder?: string }> =>
        found.filter(entry => entry.isFile() && isListedName(entry.name) && !waiting.has(path.join(inside, entry.name)))
          .map(entry => ({ name: entry.name, filePath: path.join(inside, entry.name), ...(folder === undefined ? {} : { folder }) }));
      const candidates = videos(dir, entries);
      // Sounds, for the copies saved as Sound only (plan 100): only beside listed videos, as Save a copy… saves them.
      const sounds = (inside: string, found: Dirent[]): string[] =>
        found.filter(entry => entry.isFile() && SOUND.test(entry.name) && !entry.name.startsWith(".")).map(entry => path.join(inside, entry.name));
      soundPaths.push(...sounds(dir, entries));
      // One level only, and never through a link: a subfolder's own folders are not looked into.
      await mapLimited(entries.filter(entry => entry.isDirectory() && isFolderName(entry.name)), LISTING_CONCURRENCY, async entry => {
        const folderPath = path.join(dir, entry.name);
        let inner: Dirent[];
        try {
          inner = await fs.readdir(folderPath, { withFileTypes: true });
        } catch (cause) {
          this.deps.log(`library: could not list ${folderPath}: ${String(cause)}`);
          return;
        }
        const visible = inner.filter(found => !found.name.startsWith(".") && !waiting.has(path.join(folderPath, found.name)));
        const listed = videos(folderPath, inner, entry.name);
        // A recording waiting for the Trash still counts as the folder's video, so Undo finds its folder there.
        const holdsWaiting = inner.some(found => waiting.has(path.join(folderPath, found.name)));
        if (visible.length && !listed.length && !holdsWaiting) return;
        folders.push({ name: entry.name, empty: !visible.length });
        candidates.push(...listed);
        soundPaths.push(...sounds(folderPath, inner));
      });
      folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      const stats = await mapLimited(candidates, LISTING_CONCURRENCY, async candidate => {
        try {
          const stat = await fs.stat(candidate.filePath);
          return stat.isFile() ? { ...candidate, stat } : undefined;
        } catch { return undefined; }
      });
      files = stats.filter(item => item !== undefined).map(({ name, filePath, folder, stat }) => {
        const version = fileVersion(stat);
        const known = this.durations.get(filePath);
        return {
          id: fileId(filePath), path: filePath, name, size: stat.size, version,
          recordedAt: stampedTime(name) ?? (stat.birthtimeMs || stat.mtimeMs),
          ...(known?.version === version && known.seconds !== undefined ? { duration: known.seconds } : {}),
          ...(known?.version === version && known.editable ? { editable: true as const, ...(known.camera === undefined ? {} : { editableCamera: known.camera }) } : {}),
          ...(folder === undefined ? {} : { folder }),
          ...this.linksOf(filePath),
        };
      }).sort((a, b) => b.recordedAt - a.recordedAt || a.name.localeCompare(b.name) || (a.folder ?? "").localeCompare(b.folder ?? ""));
    } catch (cause) {
      if (generation !== this.generation) return;
      // A watcher on a folder that went away would stay on it even once one is made again at the same path.
      this.detach();
      this.deps.log(`library: could not list ${dir}: ${String(cause)}`);
      this.current = { dir, loading: false, failed: true, files: [], folders: [] };
      this.deps.changed();
      return;
    }
    const sounds = await mapLimited(soundPaths, LISTING_CONCURRENCY, async filePath => {
      try {
        const stat = await fs.stat(filePath);
        return stat.isFile() ? { path: filePath, name: path.basename(filePath), version: fileVersion(stat) } : undefined;
      } catch { return undefined; }
    });
    if (generation !== this.generation) return;
    this.sounds = sounds.filter(sound => sound !== undefined);
    this.current = { dir, loading: false, failed: false, files, folders };
    this.forget(files, generation);
    this.deps.changed();
    this.lengths = this.readLengths(generation, run, files);
    // The output folder changed while the window watches, one that could not be watched now lists, or the folder at
    // this path was replaced (review pass 2, P2-2): follow it. After publishing, so the listing never waits for it.
    if (this.watching) {
      const ino = await fs.stat(dir).then(stat => stat.ino, () => undefined);
      if (generation === this.generation && this.watching && ino !== undefined && (this.watcher?.dir !== dir || ino !== this.watcher.ino)) {
        this.attach(dir, ino);
      }
    }
  }

  /**
   * While RecordStuff's window is open (2026-10-04): a video that appears in the folder, changes or
   * leaves it (deleted or moved in Finder) is listed again a moment later, so the tab follows the folder
   * without waiting for the window to regain focus. Event-driven (FSEvents on macOS), never polled; a
   * recording's growing `.recording.mp4` and other files are ignored. Idempotent; `unwatch` when the
   * window closes or is hidden, so the menu bar app watches nothing while idle. The folder is looked at
   * asynchronously first: it is asked for on every focus, and on a network folder whose server has gone
   * a synchronous look would hold the main process (the tray, the shortcut, a recording's chunks) for its timeout.
   */
  watch(): void {
    this.watching = true;
    const dir = this.deps.dir();
    if (this.watcher?.dir === dir || this.attaching === dir) return;
    this.attaching = dir;
    void fs.stat(dir).then(stat => stat.ino, (cause: unknown) => ({ cause })).then(found => {
      if (this.attaching === dir) this.attaching = undefined;
      if (!this.watching || this.deps.dir() !== dir || this.watcher?.dir === dir) return;
      if (typeof found === "number") this.attach(dir, found);
      else this.cannotWatch(dir, found.cause);
    });
  }

  /** Follows `dir`, whose inode was just read, in place of any folder watched before. */
  private attach(dir: string, ino: number): void {
    this.detach();
    let handle: FSWatcher;
    try {
      // Recursive, for the subfolders' videos (2026-10-09): FSEvents and Windows watch a tree natively, and `listsAgain`
      // drops everything deeper than the tab looks.
      handle = watchFolder(dir, { persistent: false, recursive: true }, (_event, name) => {
        const watcher = this.watcher;
        if (watcher?.handle !== handle) return;
        const settle = (): void => {
          if (this.watcher !== watcher) return;
          clearTimeout(watcher.settle);
          watcher.settle = setTimeout(() => { watcher.settle = undefined; void this.refresh(); }, WATCH_SETTLE_MS);
        };
        void relists(dir, name ? String(name) : "", this.current.folders ?? []).then(again => { if (again) settle(); });
      });
    } catch (cause) {
      this.cannotWatch(dir, cause);
      return;
    }
    this.unwatchable = undefined;
    handle.on("error", (cause: unknown) => {
      this.deps.log(`library: stopped watching ${dir}: ${String(cause)}`);
      if (this.watcher?.handle === handle) this.detach();
    });
    this.watcher = { dir, ino, handle };
  }

  private cannotWatch(dir: string, cause: unknown): void {
    if (this.unwatchable !== dir) this.deps.log(`library: cannot watch ${dir}; it is listed when the window opens or regains focus: ${String(cause)}`);
    this.unwatchable = dir;
  }

  /**
   * The window closed: no watcher and no pending listing remain, and no length is read for a card nobody sees, so a
   * large folder is not still being read while the next recording writes. Lengths already read are kept.
   */
  unwatch(): void {
    this.watching = false;
    this.lengthsRun++;
    this.detach();
  }

  private detach(): void {
    const watcher = this.watcher;
    if (!watcher) return;
    this.watcher = undefined;
    clearTimeout(watcher.settle);
    watcher.handle.close();
  }

  /** Drops the lengths and thumbnails of files no longer listed: trashed, renamed or in a folder left behind. */
  private forget(files: RecordingFile[], generation: number): void {
    // A file waiting for the Trash keeps them, so Undo brings its card back as it was, and a listing begun before a
    // rename keeps what the rename carried to the new name; a later listing sees that name itself.
    for (const [carried, since] of this.carried) if (since < generation) this.carried.delete(carried);
    const listed = new Set([...files.map(file => file.path), ...this.sounds.map(sound => sound.path), ...this.pendingTrash.map(entry => entry.path), ...this.carried.keys()]);
    for (const cache of [this.durations, this.thumbnails]) {
      for (const filePath of cache.keys()) if (!listed.has(filePath)) cache.delete(filePath);
    }
  }

  /**
   * Reads the unknown lengths one file at a time. They are published every `LENGTHS_PUBLISH_MS` while
   * reading and once at the end, so a folder of long recordings fills in as it goes, not only once all are read.
   */
  private async readLengths(generation: number, run: number, files: RecordingFile[]): Promise<void> {
    const missing = [...files, ...this.sounds].filter(file => this.durations.get(file.path)?.version !== file.version);
    if (!missing.length) {
      if (await this.link(generation)) this.publishLengths();
      return;
    }
    const now = this.deps.now ?? (() => performance.now());
    let published = now();
    for (const [index, file] of missing.entries()) {
      if (run !== this.lengthsRun) return;
      const { seconds, editable, description, provenance: text } = await mp4Facts(file.path);
      const parsed = editable ? parseEditableDescription(description) : undefined;
      const camera = parsed ? parsed.camera !== null : undefined;
      const provenance = parseProvenance(text);
      if (generation !== this.generation) return;
      this.durations.set(file.path, { version: file.version, seconds, editable, ...(camera === undefined ? {} : { camera }), ...(provenance ? { provenance } : {}) });
      if (index < missing.length - 1 && now() - published >= LENGTHS_PUBLISH_MS) {
        this.publishLengths();
        published = now();
      }
    }
    await this.link(generation);
    if (generation !== this.generation) return;
    this.publishLengths();
  }

  /** What the saved copies found say of the file at `filePath` (plan 100, D4). */
  private linksOf(filePath: string): Pick<RecordingFile, "savedFrom" | "copies"> {
    const from = this.links.from.get(filePath);
    const copies = this.links.copies.get(filePath);
    return { ...(from === undefined ? {} : { savedFrom: from }), ...(copies?.length ? { copies } : {}) };
  }

  /**
   * Finds each saved copy's recording by the identity its provenance names (plan 100, D4): among the listed recordings
   * of the same size only, so a recording's first and last mebibyte are read only when a copy may be of it, and once per
   * version. A copy whose recording is not listed still says the name it was saved from. Whether anything changed.
   */
  private async link(generation: number): Promise<boolean> {
    const files = this.current.files;
    const from = new Map<string, string>();
    const copies = new Map<string, SavedCopy[]>();
    for (const copy of [...files, ...this.sounds]) {
      const known = this.durations.get(copy.path);
      const provenance = known?.version === copy.version ? known.provenance : undefined;
      if (!provenance) continue;
      let source: RecordingFile | undefined;
      for (const candidate of files) {
        const read = this.deps.identity;
        if (!read || candidate.size !== provenance.size || candidate.path === copy.path) continue;
        let identity = this.identities.get(candidate.path);
        if (identity?.version !== candidate.version) {
          identity = { version: candidate.version, hash: await read(candidate.path).catch(() => undefined) };
          if (generation !== this.generation) return false;
          this.identities.set(candidate.path, identity);
        }
        if (identity.hash === provenance.hash) { source = candidate; break; }
      }
      from.set(copy.path, source?.name ?? provenance.from);
      if (source) copies.set(source.path, [...(copies.get(source.path) ?? []), { path: copy.path, name: copy.name, form: provenance.form, saved: provenance.saved }]);
    }
    for (const list of copies.values()) list.sort((a, b) => b.saved - a.saved || a.name.localeCompare(b.name));
    const listed = new Set(files.map(file => file.path));
    for (const filePath of this.identities.keys()) if (!listed.has(filePath)) this.identities.delete(filePath);
    const changed = JSON.stringify([[...this.links.from], [...this.links.copies]]) !== JSON.stringify([[...from], [...copies]]);
    this.links = { from, copies };
    return changed;
  }

  private publishLengths(): void {
    this.current = { ...this.current, files: this.current.files.map(file => {
      const { savedFrom: _from, copies: _copies, ...rest } = file;
      file = { ...rest, ...this.linksOf(file.path) };
      const known = this.durations.get(file.path);
      if (known?.version !== file.version) return file;
      return { ...file, ...(known.seconds !== undefined ? { duration: known.seconds } : {}),
        ...(known.editable ? { editable: true as const, ...(known.camera === undefined ? {} : { editableCamera: known.camera }) } : {}) };
    }) };
    this.deps.changed();
  }

  /**
   * Runs an offered action on a listed file; false when it is gone or the action failed. Drag is the window's.
   * A failure lists the folder again before answering, so the reply already shows a file that left it: the
   * page then says so instead of offering a retry that cannot work.
   */
  async act(id: string, action: Exclude<RecordingFileAction, "drag" | "dragOriginal">, copy?: number): Promise<boolean> {
    const file = this.find(id);
    if (!file) return false;
    this.trashFailed = undefined;
    try {
      // One of its saved copies (plan 100, D4), as the menu listed them.
      const shown = copy === undefined ? file.path : file.copies?.[copy]?.path;
      if (action === "reveal") { if (!shown) return false; await fs.access(shown); this.deps.reveal(shown); return true; }
      if (action === "open") {
        const error = await this.deps.open(file.path);
        if (!error) return true;
        this.deps.log(`library: open ${file.path} failed: ${error}`);
      } else {
        // Already waiting: a second entry for the same file would still move it after Undo brought the first back.
        const waiting = (): boolean => this.pendingTrash.some(entry => entry.path === file.path);
        if (waiting()) return true;
        // Only a regular file can be listed. Do not follow a link substituted since the listing.
        const selected = await fs.lstat(file.path, { bigint: true });
        if (waiting()) return true;
        if (!selected.isFile()) { await this.refresh(); return false; }
        const { ino, dev } = selected;
        const entry: PendingTrash = { path: file.path, name: file.name, ino, dev, timer: setTimeout(() => void this.commitTrash(entry), UNDO_TRASH_MS) };
        this.pendingTrash.push(entry);
        this.deps.log(`library: ${file.path} goes to the Trash in ${UNDO_TRASH_MS / 1000} s unless undone`);
        await this.refresh();
        return true;
      }
    } catch (cause) {
      this.deps.log(`library: ${action} ${file.path} failed: ${String(cause)}`);
    }
    await this.refresh();
    return false;
  }

  /** Brings back the file Move to Trash took last, while it still waits; false when none does. */
  async undoTrash(): Promise<boolean> {
    const entry = this.pendingTrash.findLast(item => !item.moving);
    if (!entry) return false;
    this.pendingTrash = this.pendingTrash.filter(item => item !== entry);
    clearTimeout(entry.timer);
    this.trashFailed = undefined;
    this.deps.log(`library: kept ${entry.path}; its move to the Trash was undone`);
    await this.refresh();
    return true;
  }

  /** Moves every waiting file to the Trash now: the window closed or hid, or RecordStuff is quitting. Never throws. */
  async flushTrash(): Promise<void> {
    await Promise.all([...this.pendingTrash].map(entry => this.commitTrash(entry)));
  }

  /**
   * Moves one waiting file once: a flush during a move its timer began waits on that move. A failure refreshes the list
   * and reports the failed move. The file stays hidden while the move is pending.
   */
  private commitTrash(entry: PendingTrash): Promise<void> {
    clearTimeout(entry.timer);
    if (entry.moving) return entry.moving;
    // Undone meanwhile.
    if (!this.pendingTrash.includes(entry)) return Promise.resolve();
    entry.moving = this.moveToTrash(entry);
    // Undo is no longer offered for it.
    this.deps.changed();
    return entry.moving;
  }

  private async moveToTrash(entry: PendingTrash): Promise<void> {
    // A folder being renamed rewrites its waiting recordings' paths once it has its new name.
    await this.folderRenaming;
    try {
      // A replacement stays put. If the identity cannot be checked, report the failure without moving anything.
      const now = await fs.lstat(entry.path, { bigint: true });
      if (!now.isFile() || now.ino !== entry.ino || now.dev !== entry.dev) {
        this.deps.log(`library: ${entry.path} is another file now; it was not moved to the Trash`);
        this.pendingTrash = this.pendingTrash.filter(item => item !== entry);
        await this.refresh();
        return;
      }
      await this.deps.trash(entry.path);
      this.deps.log(`library: moved ${entry.path} to the Trash`);
      this.pendingTrash = this.pendingTrash.filter(item => item !== entry);
      this.deps.trashed?.(entry.path);
      // The listing already left it out; only the Undo it offered changes.
      this.deps.changed();
    } catch (cause) {
      this.deps.log(`library: moving ${entry.path} to the Trash failed: ${String(cause)}`);
      this.pendingTrash = this.pendingTrash.filter(item => item !== entry);
      this.trashFailed = entry.name;
      await this.refresh();
    }
  }

  /**
   * Renames a listed file within its folder, keeping its extension: the page's new name, checked as a new recording's
   * name is (file-name.ts). Never replaces another file (`relocate`). Resolves to the file's new id, or why it did not.
   */
  rename(id: string, requested: string): Promise<{ id: string } | { problem: RenameProblem; failure?: MoveFailure }> {
    // In the folder queue as a move is: what follows a recording (`afterMove`) hears of the moves in the order they were
    // made, or one that takes another's old name could be taken for it.
    return this.queuedFor(id, (file) => this.renameListed(file, requested));
  }

  private async renameListed(file: RecordingFile, requested: string): Promise<{ id: string } | { problem: RenameProblem; failure?: MoveFailure }> {
    this.trashFailed = undefined;
    const name = requested.trim();
    const problem = fileNameProblem(name);
    if (problem) return { problem };
    // The page shows an editable recording's title without its marker (plan 100, D3), and the rename keeps it.
    const marker = hasEditableMarker(file.name) ? file.name.slice(recordingTitle(file.name).length, -path.extname(file.name).length) : "";
    const target = path.join(path.dirname(file.path), `${name}${marker}${path.extname(file.name)}`);
    if (target === file.path) return { id: file.id };
    return this.relocate(file, target);
  }

  /**
   * Moves a listed file, under its own name, into a listed folder, or with `null` back into the output folder itself
   * (plan 071). Never replaces another file: a name already taken there is refused, as a rename's is.
   */
  move(id: string, folder: string | null): Promise<{ id: string } | { problem: MoveProblem; failure?: MoveFailure }> {
    // In the folder queue (review pass 2, F1): a recording moved into a folder while it is being deleted would go to the
    // Trash with it.
    return this.queuedFor(id, (file) => this.moveListed(file, folder));
  }

  private async moveListed(file: RecordingFile, folder: string | null): Promise<{ id: string } | { problem: MoveProblem; failure?: MoveFailure }> {
    this.trashFailed = undefined;
    if (folder !== null && !this.current.folders?.some(entry => entry.name === folder)) return { problem: "folderMissing" };
    const target = path.join(folder === null ? this.current.dir : path.join(this.current.dir, folder), file.name);
    if (target === file.path) return { id: file.id };
    return this.relocate(file, target);
  }

  /**
   * Gives a listed file the path `target`, never replacing another file: a hard link takes the new path only when it is
   * free, then the old one goes; a volume without hard links takes the new path with an exclusive create, then moves the
   * file onto it. Its length and thumbnail carry over.
   */
  private async relocate(file: RecordingFile, target: string): Promise<{ id: string } | { problem: RenameProblem; failure?: MoveFailure }> {
    let linked = false, reserved = false;
    // A subfolder replaced by a link since it was listed would take the file out of the output folder, or bring another
    // in (review pass 1, F2): both ends must still be the output folder or a real folder directly in it.
    const real = async (folder: string): Promise<boolean> => folder === this.current.dir ||
      (path.dirname(folder) === this.current.dir && await fs.lstat(folder).then(stat => stat.isDirectory(), () => false));
    if (!await real(path.dirname(file.path)) || !await real(path.dirname(target))) {
      this.deps.log(`library: ${file.path} or ${target} is no longer in a folder of the output folder; not moved`);
      await this.refresh();
      return { problem: "missing" };
    }
    // Its edit is written for the new path first (plan 100): a recording never sits at a path its edit does not follow.
    try {
      await this.deps.beforeMove?.(file.path, target);
    } catch (cause) {
      this.deps.log(`library: ${file.path} was not renamed; its edit could not be written for ${target}: ${String(cause)}`);
      return cause instanceof MoveFailure ? { problem: cause.problem, failure: cause } : { problem: "editFailed" };
    }
    try {
      try {
        await fs.link(file.path, target);
        linked = true;
      } catch (cause) {
        const code = errnoCode(cause);
        if (code === "ENOENT") throw cause;
        const destination = await moveTarget(file.path, target);
        if (destination === "taken") { await this.deps.afterMove?.(file.path, target, false); return { problem: "exists" }; }
        if (destination === "free") {
          // No hard links on this volume: the name is taken first with an exclusive create, which fails if anything
          // holds it, and the file then moves onto that empty placeholder, so no other file is ever replaced.
          this.deps.log(`library: no hard link for ${file.path} (${code ?? String(cause)}); reserving the new name first`);
          try {
            await (await fs.open(target, "wx")).close();
          } catch (reserve) {
            if (errnoCode(reserve) === "EEXIST") { await this.deps.afterMove?.(file.path, target, false); return { problem: "exists" }; }
            throw reserve;
          }
          reserved = true;
        }
        await fs.rename(file.path, target);
        reserved = false;
      }
      if (linked) await fs.unlink(file.path);
    } catch (cause) {
      // The new name was linked but the old one stayed: the new one goes again, so the file is listed once. A
      // placeholder the file did not move onto goes too.
      if (linked || reserved) await fs.unlink(target).catch(() => undefined);
      this.deps.log(`library: renaming ${file.path} to ${target} failed: ${String(cause)}`);
      await this.deps.afterMove?.(file.path, target, false);
      await this.refresh();
      return { problem: errnoCode(cause) === "ENOENT" ? "missing" : "failed" };
    }
    this.deps.log(`library: renamed ${file.path} to ${target}`);
    await this.deps.afterMove?.(file.path, target, true);
    this.carry(file.path, target);
    await this.refresh();
    return { id: fileId(target) };
  }

  /**
   * The same bytes at a new path: its length and thumbnail carry over instead of being read again. A thumbnail not made
   * yet, waiting its turn or being read, would read the old path, so it is made again from the new one instead.
   */
  private carry(from: string, to: string): void {
    const seconds = this.durations.get(from);
    if (seconds !== undefined) { this.durations.delete(from); this.durations.set(to, seconds); }
    const thumbnail = this.thumbnails.get(from);
    this.thumbnails.delete(from);
    if (thumbnail?.made) this.thumbnails.set(to, thumbnail);
    this.carried.set(to, this.generation);
  }

  /**
   * Folder actions, and recordings' renames and moves, run one at a time (review pass 1, F3): two renames to one name
   * cannot both find it free, so the second cannot replace the folder the first just made. Another app making that name
   * in the instant between the look and the rename can still lose an empty folder, which Node offers no exclusive
   * rename to prevent.
   */
  private readonly folderQueue = new SerialQueue();
  /** Settles once a folder rename and its waiting recordings' new paths are done. */
  private folderRenaming: Promise<void> | undefined;
  private queued<T>(run: () => Promise<T>): Promise<T> {
    return this.folderQueue.run(run);
  }
  /**
   * `run` in the folder queue with the recording listed as `id` now. An id names a path, so one that another recording
   * took while this waited is missing: the person asked for the one listed there then.
   */
  private queuedFor<T>(id: string, run: (file: RecordingFile) => Promise<T>): Promise<T | { problem: "missing" }> {
    const asked = this.find(id)?.version;
    return this.queued(async () => {
      const file = this.find(id);
      return file && file.version === asked ? run(file) : { problem: "missing" };
    });
  }

  /** Makes a new, empty subfolder of the output folder (plan 071); never one that is already there. */
  createFolder(requested: string): Promise<{ folder: string } | { problem: FolderProblem }> {
    return this.queued(() => this.makeFolder(requested));
  }

  renameFolder(folder: string, requested: string): Promise<{ folder: string } | { problem: FolderProblem; failure?: MoveFailure }> {
    return this.queued(() => this.renameListedFolder(folder, requested));
  }

  removeFolder(folder: string): Promise<true | { problem: FolderProblem }> {
    return this.queued(() => this.trashFolder(folder));
  }

  private async makeFolder(requested: string): Promise<{ folder: string } | { problem: FolderProblem }> {
    const name = requested.trim();
    const problem = folderNameProblem(name);
    if (problem) return { problem };
    this.trashFailed = undefined;
    const folderPath = path.join(this.current.dir, name);
    try {
      await fs.mkdir(folderPath);
    } catch (cause) {
      this.deps.log(`library: could not make ${folderPath}: ${String(cause)}`);
      return { problem: errnoCode(cause) === "EEXIST" ? "exists" : "failed" };
    }
    this.deps.log(`library: made ${folderPath}`);
    await this.refresh();
    return { folder: name };
  }

  /**
   * Renames a listed folder, never onto another file or folder (a case-only change is allowed). Recordings in it keep
   * their lengths and thumbnails, and one waiting for the Trash keeps its Undo, at the new path.
   */
  private async renameListedFolder(folder: string, requested: string): Promise<{ folder: string } | { problem: FolderProblem; failure?: MoveFailure }> {
    if (!this.current.folders?.some(entry => entry.name === folder)) return { problem: "missing" };
    const name = requested.trim();
    const problem = folderNameProblem(name);
    if (problem) return { problem };
    this.trashFailed = undefined;
    if (name === folder) return { folder };
    const from = path.join(this.current.dir, folder), to = path.join(this.current.dir, name);
    // A recording of the folder already being moved to the Trash finishes at its old path first, and one whose time comes
    // meanwhile, even while the rename waits for those, waits until its path names the folder's new name (review pass 2,
    // F2). The rename is announced before it waits: a move begun after this sees it, so none is in that wait.
    let renamed!: () => void;
    this.folderRenaming = new Promise<void>(resolve => { renamed = resolve; });
    try {
      await Promise.all(this.pendingTrash.filter(entry => path.dirname(entry.path) === from && entry.moving).map(entry => entry.moving));
      return await this.renameFolderNow(name, from, to);
    } finally {
      this.folderRenaming = undefined;
      renamed();
    }
  }

  private async renameFolderNow(name: string, from: string, to: string): Promise<{ folder: string } | { problem: FolderProblem; failure?: MoveFailure }> {
    // The edits of its recordings are written for their new paths first (plan 100), as a recording's are.
    try {
      await this.deps.beforeMove?.(from, to, true);
    } catch (cause) {
      this.deps.log(`library: ${from} was not renamed; the edits in it could not be written for ${to}: ${String(cause)}`);
      return cause instanceof MoveFailure ? { problem: cause.problem, failure: cause } : { problem: "editFailed" };
    }
    try {
      if (await moveTarget(from, to) === "taken") { await this.deps.afterMove?.(from, to, false, true); return { problem: "exists" }; }
      // A folder made at the new name in the instant between that look and the rename, if empty, is the only thing
      // `rename` could replace; anything holding a file fails with ENOTEMPTY, and a file with ENOTDIR.
      await renameHeldFolder(from, to);
    } catch (cause) {
      const code = errnoCode(cause);
      this.deps.log(`library: renaming ${from} to ${to} failed: ${String(cause)}`);
      await this.deps.afterMove?.(from, to, false, true);
      await this.refresh();
      return { problem: code === "ENOENT" ? "missing" : code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR" ? "exists" : "failed" };
    }
    this.deps.log(`library: renamed ${from} to ${to}`);
    await this.deps.afterMove?.(from, to, true, true);
    const inside = (filePath: string): boolean => path.dirname(filePath) === from;
    for (const entry of this.pendingTrash) if (inside(entry.path)) entry.path = path.join(to, path.basename(entry.path));
    for (const file of this.current.files) if (inside(file.path)) this.carry(file.path, path.join(to, file.name));
    await this.refresh();
    return { folder: name };
  }

  /**
   * Moves a listed folder that holds no visible file to the Trash (plan 071). Recordings in it still waiting for the
   * Trash go first, since the folder would take them anyway; their Undo ends. A folder holding anything else is refused
   * before any of them goes (review pass 1, F4).
   */
  private async trashFolder(folder: string): Promise<true | { problem: FolderProblem }> {
    if (!this.current.folders?.some(entry => entry.name === folder)) return { problem: "missing" };
    this.trashFailed = undefined;
    const folderPath = path.join(this.current.dir, folder);
    const waiting = (): PendingTrash[] => this.pendingTrash.filter(entry => path.dirname(entry.path) === folderPath);
    const visible = async (): Promise<boolean> => {
      const left = new Set(waiting().map(entry => path.basename(entry.path)));
      return (await fs.readdir(folderPath)).some(name => !name.startsWith(".") && !left.has(name));
    };
    try {
      if (await visible()) {
        await this.refresh();
        return { problem: "notEmpty" };
      }
      await Promise.all(waiting().map(entry => this.commitTrash(entry)));
      if (await visible() || waiting().length) {
        await this.refresh();
        return { problem: "notEmpty" };
      }
      await this.deps.trash(folderPath);
    } catch (cause) {
      this.deps.log(`library: moving ${folderPath} to the Trash failed: ${String(cause)}`);
      await this.refresh();
      return { problem: errnoCode(cause) === "ENOENT" ? "missing" : "failed" };
    }
    this.deps.log(`library: moved ${folderPath} to the Trash`);
    await this.refresh();
    return true;
  }

  /** A listed file's thumbnail, made once per version of the file while it is among the `THUMBNAILS_KEPT` last shown. */
  thumbnail(file: RecordingFile): Promise<Buffer | undefined> {
    const cached = this.thumbnails.get(file.path);
    // Map order is use order: deleting and setting again makes this one the newest.
    this.thumbnails.delete(file.path);
    // A picture that could not be made is asked for again: the OS's thumbnailer can fail for a moment (Windows).
    if (cached?.version === file.version && cached.made !== false) {
      this.thumbnails.set(file.path, cached);
      return cached.jpeg;
    }
    // The OS's thumbnailer can fail for a moment (Windows Shell, 2026-10-09 on CI): once more after a pause, queued
    // like any other request, so a failure still gives up its turn at once.
    const jpeg = this.makeThumbnail(file.path).then(async made => {
      if (made) return made;
      await new Promise(resolve => setTimeout(resolve, THUMBNAIL_RETRY_MS));
      return this.makeThumbnail(file.path);
    });
    const entry: Thumbnail = { version: file.version, jpeg };
    void jpeg.then(made => { entry.made = made !== undefined; if (made) entry.picture = made; });
    this.thumbnails.set(file.path, entry);
    for (const oldest of this.thumbnails.keys()) {
      if (this.thumbnails.size <= THUMBNAILS_KEPT) break;
      this.thumbnails.delete(oldest);
    }
    return jpeg;
  }

  /**
   * The thumbnail already made for this version of `file`, never making one: for a card's drag, which must start while
   * the pointer is still down rather than wait for the thumbnailer (and its retry) or a queue of pictures being made.
   */
  madeThumbnail(file: RecordingFile): Buffer | undefined {
    const cached = this.thumbnails.get(file.path);
    return cached?.version === file.version ? cached.picture : undefined;
  }

  private async makeThumbnail(filePath: string): Promise<Buffer | undefined> {
    if (this.thumbnailsMaking >= (this.deps.thumbnailsAtOnce ?? THUMBNAILS_AT_ONCE)) await new Promise<void>(resolve => this.thumbnailsWaiting.push(resolve));
    else this.thumbnailsMaking++;
    try {
      return await this.deps.thumbnail(filePath);
    } catch (cause) {
      this.deps.log(`library: no thumbnail for ${filePath}: ${String(cause)}`);
      return undefined;
    } finally {
      // The turn passes straight to the newest waiting, so the count stays as it is; with none waiting it drops.
      const next = this.thumbnailsWaiting.pop();
      if (next) next();
      else this.thumbnailsMaking--;
    }
  }

  /** `recordstuff-media://video/<id>` and `recordstuff-media://thumb/<id>`, for listed ids only. */
  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const file = this.find(url.pathname.replace(/^\//, ""));
    if (!file || request.method !== "GET") return new Response(null, { status: 404 });
    if (url.host === "thumb") {
      const jpeg = await this.thumbnail(file);
      if (!jpeg) return new Response(null, { status: 404 });
      // The address carries the file's version, so the picture for it never changes and the page may keep it. An
      // address from an older listing, or a file changed since it was listed (perhaps while its picture waited its
      // turn), is answered with whatever was read, which must not be kept under that address.
      const current = url.searchParams.get("v") === file.version &&
        await fs.stat(file.path).then(stat => fileVersion(stat) === file.version, () => false);
      return new Response(new Uint8Array(jpeg), {
        headers: { "content-type": "image/jpeg", "cache-control": current ? "max-age=31536000, immutable" : "no-cache" },
      });
    }
    if (url.host !== "video") return new Response(null, { status: 404 });
    return fileResponse(file.path, /\.mov$/i.test(file.name) ? "video/quicktime" : "video/mp4", request);
  }
}
