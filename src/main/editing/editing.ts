/**
 * The edit view's owner in main (plan 085): which recording is being edited, its saved edit, the engine's plan for
 * it, and the export: admission, the owned temporary file, publication and clean-up.
 *
 * **The recording is never written.** It is opened only to read its identity (edit-store.ts); the engine opens it
 * read-only. The export goes to an owned temporary file in the same folder (`.<name>.recordstuff-export-<id>.part`,
 * hidden, so the Recordings tab does not list it), whose path is journalled in userData before the worker creates it.
 * It is published under a name nothing holds (`<name> (edited).mp4`, 「<name>（已編輯）.mp4」 in Traditional Chinese,
 * numbered past taken ones) only once the worker
 * finished and synced it, by a hard link that fails rather than replaces (or, on a volume without hard links, an
 * exclusive placeholder renamed over). Cancel, a worker crash, a full disk, a refused rename and quit remove only that
 * temporary file; one left by a crash is removed at the next launch, by its journalled path and owned name.
 *
 * **Admission.** One export at a time, and none while a recording or a Live preview runs, or one is being saved;
 * a session that starts during an export (the recording always wins) cancels it, and quit cancels it within the
 * worker's cancel bound.
 *
 * **An editable recording (plan 087)** describes itself through the engine's plan: its edit also holds a scene (the
 * camera's place and size, when it is shown, each input's volume), and its export is rendered rather than
 * remuxed, so it can be exported with no cut at all. While its view is open, its camera and second sound (with a mix,
 * plan 098, both inputs' own sounds) are copied into files of their own in userData (`edits/preview`) for the page to
 * play beside the recording; they are removed when the view closes, and any left by a crash at the next launch.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../lib/atomic-file";
import { translate, type Language, type PlainMessageKey } from "../../shared/i18n";
import { MAX_EDIT_RANGES, normalizeRanges, type CopyTracksRequest, type EditorChoice, type EditorCopy, type EditorExport, type EditorView, type EditRange, type ExportPlan, type ExportRequest, type ExtractTrack, PREVIEW_TRACKS, type PreviewTrack } from "../../shared/editing";
import { provenanceText, type CopyForm } from "../../shared/provenance";
import { recordingTitle, versionName, type VersionSubject } from "../../shared/versions";
import type { PlaybackEdit } from "../../shared/video-player";
import { defaultScene, exportRender, fitScene, parseEditableDescription, sameScene, type EditableDescription, type EditScene } from "../../shared/editable";
import { fileResponse } from "../lib/file-response";
import { editRecord, sameSource, sourceIdentity, type EditRecord, type EditStore, type SourceIdentity } from "./edit-store";
import { ExportFailure } from "./export-host";
import { SerialQueue } from "../lib/serial-queue";
import { writeProvenance } from "./provenance";

/** Why an export cannot start now. */
export type ExportBlock = "recording" | "preview" | "saving" | "quitting";

/** What the export needs of the worker's supervisor (export-host.ts). */
export interface ExportRunner {
  inspect(request: { source: string; removed: Array<{ from: number; to: number }> }): Promise<ExportPlan>;
  export(request: ExportRequest & { output: string }, progress: (fraction: number) => void): Promise<{ plan: ExportPlan; bytes: number }>;
  /** Plan 087: an editable recording's camera or second sound copied into `output` for the preview. */
  extract(request: { source: string; track: ExtractTrack; output: string }): Promise<number>;
  /** Plan 100: tracks copied into a file of their own, for Save a copy…'s Sound only. */
  copyTracks(request: CopyTracksRequest, progress: (fraction: number) => void): Promise<number>;
  /** A recording cut short copied whole (2026-12-03): the bytes, and whether the copy is an editable recording. */
  copyWhole(request: { source: string; output: string }, progress: (fraction: number) => void): Promise<{ bytes: number; editable: boolean }>;
  cancel(): void;
  closeIdle(): void;
  close(): void;
}

export interface EditingDeps {
  store: EditStore;
  runner: ExportRunner;
  /** A listed recording's path and name, by id. */
  find(id: string): { path: string; name: string } | undefined;
  /** Why an export cannot start now, if it cannot. */
  blocked(): ExportBlock | undefined;
  language(): Language;
  /** The view changed: Settings draws it again. */
  changed(): void;
  /** An export was published at `file`: the Recordings tab lists it. */
  published(file: string): void;
  reveal(file: string): void;
  /** In userData: the paths of exports in flight, removed at the next launch if a crash left them. */
  journal: string;
  /** In userData: the folder of an editable recording's preview tracks (plan 087), which only this class writes. */
  previewDir: string;
  log(message: string): void;
  /** File operations, for fault injection in tests. */
  files?: Partial<PublicationFiles>;
  /** A view is opening: versions prepared in the same worker step aside (plan 100). */
  opening?(): void;
  /** A recovery is about to use the worker: a version being prepared gives it up rather than hold it (2026-12-03). */
  recovering?(): void;
  /** The view of the recording at `file` closed: its Video is prepared for sharing (plan 100, D2). */
  closed?(file: string): void;
  /** Save a copy…'s Change… (plan 100): the folder the person picks, starting at `from`, or undefined if they cancel. */
  chooseFolder?(from: string): Promise<string | undefined>;
  /** The time, for a copy's provenance; tests fix it. */
  now?(): number;
}

/** The file operations publication uses. */
export interface PublicationFiles {
  link(from: string, to: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(file: string): Promise<void>;
  exists(file: string): Promise<boolean>;
  /** Creates `file` empty, failing with EEXIST when anything holds the name; its inode, to know it again. */
  reserve(file: string): Promise<FileMark>;
  /** A file's inode and size, or none when nothing is there. */
  mark(file: string): Promise<FileMark | undefined>;
}

/** Which file a name holds, and how large it is. */
export interface FileMark { ino: number; dev: number; size: number; /** When its content last changed: a link or a rename keeps it. */ mtimeMs?: number }

const markOf = (stat: fs.Stats): FileMark => ({ ino: stat.ino, dev: stat.dev, size: stat.size, mtimeMs: stat.mtimeMs });

const defaultFiles: PublicationFiles = {
  link: (from, to) => fs.promises.link(from, to),
  rename: (from, to) => fs.promises.rename(from, to),
  unlink: (file) => fs.promises.unlink(file),
  exists: (file) => fs.promises.lstat(file).then(() => true, () => false),
  reserve: async (file) => {
    const handle = await fs.promises.open(file, "wx");
    try { return markOf(await handle.stat()); } finally { await handle.close(); }
  },
  // Nothing there only when the system says so: any other failure is thrown, so nothing is taken as gone that is not.
  mark: (file) => fs.promises.lstat(file).then(markOf, (cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return undefined;
    throw cause;
  }),
};

/** Removes `file` only while it is still the empty placeholder `mark` names: never a file someone put there since. */
async function removePlaceholder(file: string, mark: FileMark, files: PublicationFiles, log: (message: string) => void): Promise<void> {
  let now: FileMark | undefined;
  try {
    now = await files.mark(file);
  } catch (cause) {
    log(`editing: could not check the placeholder ${file}; left for the next launch: ${String(cause)}`);
    return;
  }
  if (!now) return;
  if (now.ino !== mark.ino || now.dev !== mark.dev || now.size !== 0) {
    log(`editing: ${file} is no longer the placeholder this export reserved; left alone`);
    return;
  }
  await files.unlink(file).catch((cause: unknown) => log(`editing: could not remove the placeholder ${file}: ${String(cause)}`));
}

/** An export's temporary file: hidden, in the recording's folder, named so only RecordStuff's own are ever removed. */
export const OWNED_PART = /^\..*\.recordstuff-export-[0-9a-f]{12}\.part$/;

/** What a volume without hard links answers a link with. */
const NO_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/** A recovery that cannot start now: a recording, a Live preview, a save, quit, or another copy being saved. */
export class RecoveryRefused extends Error {}

export function partName(title: string): string {
  return `.${title}.recordstuff-export-${randomBytes(6).toString("hex")}.part`;
}

/**
 * An earlier export's ending, in either language: 「（剪輯版）」, 「（剪輯版 2）」, " (edited)", " (edited 2)", and the
 * 「（已編輯）」 Traditional Chinese exports were named before plan 100's D9.
 */
const EDITED_ENDING = new RegExp(`(?:${[...(["en", "zh-TW"] as const).flatMap((language) => [
  translate("{title} (edited)", language, { title: "" }),
  translate("{title} (edited {number})", language, { title: "", number: "\u0001" }),
]), "（已編輯）", "（已編輯 \u0001）"].map((ending) => ending.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("\u0001", "\\d+")).join("|")})$`);

/**
 * `<title> (edited).mp4`, then `<title> (edited 2).mp4` and on, in the app's language: 「<title>（已編輯）.mp4」. An
 * export edited again counts on from its source's title (2026-10-26): 「Talk（已編輯）」 exports as 「Talk（已編輯 2）」, not
 * 「Talk（已編輯）（已編輯）」.
 */
export function editedName(title: string, attempt: number, language?: Language): string {
  title = title.replace(EDITED_ENDING, "") || title;
  return `${attempt <= 1 ? translate("{title} (edited)", language, { title }) : translate("{title} (edited {number})", language, { title, number: attempt })}.mp4`;
}

/** A saved Video is labelled as edited even when its editable source has a different on-disk extension.
 * Collisions use a separate parenthesized number, regardless of form or destination folder.
 */
export function copyName(form: CopyForm, subject: VersionSubject, _beside: boolean, attempt: number, language?: Language): string {
  const title = recordingTitle(subject.fileName);
  const withoutNumber = title.replace(/ \(\d+\)$/, "");
  const name = form === "video"
    ? editedName(EDITED_ENDING.test(withoutNumber) ? withoutNumber : title, 1, language)
    : versionName(form, { ...subject, edited: true }, language);
  if (attempt <= 1) return name;
  const extension = path.extname(name);
  return `${name.slice(0, name.length - extension.length)} (${attempt})${extension}`;
}

const PUBLISH_ATTEMPTS = 100;
/** How long quit waits for a cancelled export to end: the worker's 1 s cancel bound and its clean-up. */
export const SHUTDOWN_BOUND_MS = 2000;

/**
 * Publishes `part` as the first free `<title> (edited…).mp4` beside it, never replacing a file: a hard link takes the
 * name only if it is free; a volume without hard links takes it with an exclusive create, then the file is renamed
 * over that empty placeholder. Returns the published path; on failure `part` is left for the caller to remove.
 */
export async function publish(
  part: string,
  /** The `attempt`th name tried, from 1: `title` alone takes `editedName`'s. */
  named: string | ((attempt: number) => string),
  files: PublicationFiles,
  log: (message: string) => void,
  /** Called with a placeholder's path before it is made, then with the inode made, so a crash's leftover can be found. */
  reserving: (target: string, mark?: FileMark) => Promise<void> = async () => undefined,
  /** Whether the export was cancelled meanwhile: nothing is published then. */
  cancelled: () => boolean = () => false,
  language?: Language,
  /**
   * Publish only by a hard link, which never replaces anything: a volume without them refuses (`ENOLINKS`) instead of
   * the reserved-name move, whose last instant could replace a file (a recovery, 2026-12-03).
   */
  linksOnly = false,
): Promise<string> {
  const dir = path.dirname(part);
  const nameFor = typeof named === "string" ? (attempt: number): string => editedName(named, attempt, language) : named;
  const stop = (): never => { throw Object.assign(new Error("the export was cancelled before it was published"), { code: "ECANCELED" }); };
  for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt++) {
    const target = path.join(dir, nameFor(attempt));
    if (await files.exists(target)) continue;
    if (cancelled()) stop();
    try {
      await files.link(part, target);
      await files.unlink(part).catch((cause: unknown) => log(`editing: ${part} stays beside ${target}: ${String(cause)}`));
      return target;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      if (code === "ENOENT") throw cause;
      // Only a volume that has no hard links is refused as such; any other error (permissions, I/O) fails as it is.
      if (linksOnly) {
        if (code && NO_LINKS.has(code)) throw Object.assign(new Error(`no hard link for ${target} (${code})`), { code: "ENOLINKS" });
        throw cause;
      }
      // No hard links on this volume (exFAT, some network shares): reserve the name, then move onto it.
      // Node has no rename that refuses to replace; the placeholder narrows the name's exposure to the instant between
      // the two calls, and only a file this export made is ever removed again.
      log(`editing: no hard link for ${part} (${code ?? String(cause)}); reserving ${target} first`);
      await reserving(target);
      let mark: FileMark;
      try {
        mark = await files.reserve(target);
      } catch (reserve) {
        if ((reserve as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw reserve;
      }
      try {
        await reserving(target, mark);
        if (cancelled()) stop();
        // Still the empty file reserved, as the journal wait may have been long: one put there meanwhile is never
        // replaced, and the next name is tried (council review, 2026-12-03).
        const now = await files.mark(target);
        if (!now || now.ino !== mark.ino || now.dev !== mark.dev || now.size !== 0) {
          log(`editing: ${target} changed after it was reserved; it is left as it is`);
          continue;
        }
        if (cancelled()) stop();
        await files.rename(part, target);
        return target;
      } catch (move) {
        await removePlaceholder(target, mark, files, log);
        throw move;
      }
    }
  }
  throw Object.assign(new Error(`no free name for ${nameFor(1)} after ${PUBLISH_ATTEMPTS} tries`), { code: "EEXIST" });
}

/**
 * One thing an export in flight may leave: its temporary file (a path), or a placeholder it reserved on a volume without
 * hard links, with the inode it made once known. A placeholder whose inode is not recorded is never removed: it may be
 * someone else's file.
 */
export type JournalEntry = string | { placeholder: string; ino?: number; dev?: number };

const entryPath = (entry: JournalEntry): string => (typeof entry === "string" ? entry : entry.placeholder);

/** The journal of exports in flight. */
async function readJournal(file: string): Promise<JournalEntry[]> {
  try {
    const text = await fs.promises.readFile(file, "utf8");
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is JournalEntry => typeof entry === "string"
      || (typeof entry === "object" && entry !== null && typeof (entry as { placeholder?: unknown }).placeholder === "string")).slice(0, 64);
  } catch {
    return [];
  }
}

/**
 * At launch: removes what an export in flight left when RecordStuff ended (a crash or a forced quit), by the journal's
 * paths: a temporary file with an export's own name, or an empty placeholder (`<name> (edited…).mp4`) an export reserved
 * on a volume without hard links. Anything else is left alone. A path that could not be removed now (a drive away) stays
 * in the journal for the next launch; the rest leave it.
 */
export async function removeLeftovers(journal: string, log: (message: string) => void, files: Pick<PublicationFiles, "unlink" | "mark"> = defaultFiles): Promise<number> {
  const listed = await readJournal(journal);
  let removed = 0;
  const kept: JournalEntry[] = [];
  for (const entry of listed) {
    const file = entryPath(entry);
    if (!path.isAbsolute(file) || (typeof entry === "string" && !OWNED_PART.test(path.basename(file)))) {
      log(`editing: the journal names ${file}, which is not an export's own file; left alone`);
      continue;
    }
    if (typeof entry !== "string") {
      if (entry.ino === undefined || entry.dev === undefined) {
        log(`editing: ${file} was to be reserved when RecordStuff ended, so whose it is cannot be known; left alone`);
        continue;
      }
      let mark: FileMark | undefined;
      try {
        mark = await files.mark(file);
      } catch (cause) {
        log(`editing: could not check ${file} now; it stays in the journal for the next launch: ${String(cause)}`);
        kept.push(entry);
        continue;
      }
      // Published (it holds the export), gone, or another file now: nothing to do.
      if (!mark || mark.size !== 0 || mark.ino !== entry.ino || mark.dev !== entry.dev) continue;
    }
    try {
      await files.unlink(file);
      removed++;
      log(`editing: removed ${file}, left by an export that did not finish`);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
      log(`editing: could not remove ${file} now; it stays in the journal for the next launch: ${String(cause)}`);
      kept.push(entry);
    }
  }
  if (listed.length) {
    await writeFileAtomic(journal, `${JSON.stringify(kept)}\n`).catch((cause: unknown) => log(`editing: could not write the export journal: ${String(cause)}`));
  }
  return removed;
}

/** What the export leaves out, as the engine planned it: the requested ranges, and what fell back or was dropped. */
export function skippedRanges(plan: ExportPlan): EditRange[] {
  const out: EditRange[] = [];
  let at = 0;
  for (const part of [...plan.parts].sort((a, b) => a.start - b.start)) {
    if (part.start > at) out.push([at, part.start]);
    at = Math.max(at, part.stop);
  }
  if (at < plan.duration) out.push([at, plan.duration]);
  return out;
}

interface Open {
  id: string;
  path: string;
  name: string;
  state: EditorView["state"];
  reason?: string;
  identity?: SourceIdentity;
  /** The saved edit, or a stale or unreadable one kept as found. */
  record?: EditRecord;
  plan?: ExportPlan;
  saveFailure?: string;
  export: EditorExport;
  /** Save a copy…'s folder when the person changed it (plan 100); the recording's own otherwise. */
  copyFolder?: string;
  /** An editable recording's description, and its preview tracks once copied (plan 087). */
  editable?: { description: EditableDescription; preview: Partial<Record<PreviewTrack, string>> };
  /** The preview tracks being copied, which the full-screen viewer waits for: it hears of no later ones. */
  previewing?: Promise<void>;
}

/** The preview tracks' URLs: `recordstuff-media://preview/<generation>/<track>`, served by `previewResponse`. */
const PREVIEW_HOST = "preview";

/**
 * The track the worker copies for each preview track of a recording `description` describes, or none: the camera; the
 * second input's own sound, the file's first disabled one; and with a mix (plan 098) each input's own, both disabled.
 */
function extractTrack(track: PreviewTrack, description: EditableDescription): ExtractTrack | undefined {
  switch (track) {
    case "camera": return description.camera ? "camera" : undefined;
    case "firstSound": return description.mix ? "sound1" : undefined;
    case "secondSound": return description.sounds.length < 2 ? undefined : description.mix ? "sound2" : "sound1";
  }
}

/** An export from Export to its end: `started` once the worker has it; until then a cancel only stops it starting. */
interface ExportRun { part: string; promise: Promise<void>; cancelled: boolean; started: boolean; /** Why a recovery stopped, shown on its row. */ stopped?: string }

export class Editing {
  private open: Open | undefined;
  /** Increases with each open, so an answer for an earlier one is dropped. */
  private generation = 0;
  private exportRun: ExportRun | undefined;
  /**
   * A recovery (2026-12-03): beside an export, never with one, as both need the worker; it holds nothing of the edit
   * view, which opens, saves and closes while it runs.
   */
  private recoveryRun: ExportRun | undefined;
  private saving: Promise<void> = Promise.resolve();
  private readonly files: PublicationFiles;

  constructor(private readonly deps: EditingDeps) {
    this.files = { ...defaultFiles, ...deps.files };
  }

  /** Whether an export, or a recovery, runs. */
  get exporting(): boolean {
    return this.exportRun !== undefined || this.recoveryRun !== undefined;
  }

  /** The edit view, while a recording is being edited. */
  view(): EditorView | undefined {
    const open = this.open;
    if (!open) return undefined;
    const language = this.deps.language();
    const plan = open.plan;
    const timescale = plan?.timescale ?? open.record?.timescale ?? 90_000;
    const duration = plan?.duration ?? 0;
    const block = this.blockReason();
    const message = open.state === "stale" ? translate("This recording has changed since it was edited, so its edit no longer fits it. Discard the edit to start again.", language)
      : open.state === "unreadable" ? translate("This recording's edit could not be read, or was saved by a newer version of RecordStuff. It is kept as it is; discard it to start again.", language)
        : open.state === "unsupported" ? translate("This recording cannot be cut: {reason}", language, { reason: open.reason ?? "" })
          : open.state === "missing" ? translate("This recording is no longer in the output folder.", language) : undefined;
    const seconds = (ticks: number): string => (ticks / timescale).toFixed(1);
    const notes: EditorView["notes"] = [];
    for (const part of plan?.parts ?? []) {
      if (part.fellBack) notes.push({ at: part.start / timescale, text: translate("Resumes {seconds} s later than marked, at the next key frame.", language, { seconds: seconds(part.start - part.requested) }) });
    }
    for (const dropped of plan?.dropped ?? []) {
      notes.push({ at: dropped.from / timescale, text: translate("A kept part of {seconds} s has no key frame to resume at and is left out.", language, { seconds: seconds(dropped.to - dropped.from) }) });
    }
    return {
      id: open.id,
      state: open.state,
      ...(message ? { message } : {}),
      timescale,
      duration,
      seconds: duration / timescale,
      frameRate: plan && duration > 0 ? plan.frames / (duration / timescale) : 30,
      removed: open.record && open.state === "ready" ? open.record.removed : [],
      skipped: open.state === "ready" && plan ? skippedRanges(plan) : [],
      revision: open.record?.revision ?? 0,
      notes,
      outputSeconds: (plan?.outputDuration ?? 0) / timescale,
      exportable: open.state === "ready" && !block && !this.exportRun && !this.recoveryRun && this.exportableEdit(open),
      ...(block ? { blocked: block } : this.recoveryRun ? { blocked: translate("Save as… is unavailable while a recording is being recovered.", this.deps.language()) } : {}),
      export: open.export,
      ...(open.state === "ready" && open.record ? { copy: this.copyView(open) } : {}),
      ...(open.saveFailure ? { saveFailure: open.saveFailure } : {}),
      ...(open.editable && open.state === "ready" ? { editable: this.editableView(open, open.editable) } : {}),
    };
  }

  /**
   * The open edit as the full-screen viewer plays it (2026-10-27): what the preview plays, from main's own edit, for
   * the recording `id` only while its view is open and ready, once its preview tracks are made; undefined otherwise.
   */
  async playback(id: string): Promise<PlaybackEdit | undefined> {
    // An editable recording's preview tracks first, if they are still being copied: the viewer is told once only
    // (Codex's review), so it would play without the camera or the second sound the edit view gains a moment later.
    const pending = this.open?.id === id ? this.open.previewing : undefined;
    if (pending) await pending.catch(() => undefined);
    const editor = this.view();
    if (!editor || editor.id !== id || editor.state !== "ready" || editor.duration <= 0) return undefined;
    const { timescale, duration, frameRate, skipped, editable } = editor;
    return {
      timescale, duration, frameRate, skipped,
      ...(editable ? { editable: { sounds: editable.sounds, ...(editable.mix ? { mix: true as const } : {}), ...(editable.camera ? { camera: editable.camera } : {}), scene: editable.scene, preview: editable.preview } } : {}),
    };
  }

  /** The recording as Save a copy… names its copies. */
  private subjectOf(open: Open): VersionSubject {
    const description = open.editable?.description;
    return { fileName: open.name, edited: true, ...(description ? { editable: { camera: description.camera !== null, sounds: description.sounds, ...(description.mix ? { mix: true as const } : {}) } } : {}) };
  }

  /** The forms the open recording can be saved in: the Video, without the camera when it has one, and its sound when it has any. */
  private copyForms(open: Open): CopyForm[] {
    const description = open.editable?.description;
    const sound = description ? description.sounds.some((input) => input !== "silent") : open.plan?.hasAudio !== false;
    return ["video", ...(description?.camera ? ["screenOnly" as const] : []), ...(sound ? ["sound" as const] : [])];
  }

  private copyView(open: Open): EditorCopy {
    const language = this.deps.language();
    const folder = open.copyFolder ?? path.dirname(open.path);
    const beside = open.copyFolder === undefined || path.resolve(open.copyFolder) === path.resolve(path.dirname(open.path));
    const labels: Record<CopyForm, [PlainMessageKey, PlainMessageKey]> = {
      video: ["Video file", "As it plays here"], screenOnly: ["No camera", "Screen and sound"], sound: ["Sound only", "The mixed sound"],
    };
    return {
      forms: this.copyForms(open).map((form) => ({ form, label: translate(labels[form][0], language), detail: translate(labels[form][1], language),
        fileName: copyName(form, this.subjectOf(open), beside, 1, language) })),
      folder: path.basename(folder) || folder,
      beside,
    };
  }

  /** Save a copy…'s Change…: the folder the person picks becomes where copies of this recording are saved while its view is open. */
  private async chooseCopyFolder(id: string): Promise<boolean> {
    const open = this.open;
    if (!open || open.id !== id || !this.deps.chooseFolder) return false;
    const chosen = await this.deps.chooseFolder(open.copyFolder ?? path.dirname(open.path));
    if (!chosen || this.open !== open) return false;
    if (path.resolve(chosen) === path.resolve(path.dirname(open.path))) delete open.copyFolder;
    else open.copyFolder = chosen;
    this.deps.changed();
    return true;
  }

  private editableView(open: Open, editable: NonNullable<Open["editable"]>): NonNullable<EditorView["editable"]> {
    const { description, preview } = editable;
    const urls: Partial<Record<PreviewTrack, string>> = {};
    for (const track of PREVIEW_TRACKS) if (preview[track]) urls[track] = `recordstuff-media://${PREVIEW_HOST}/${this.generation}/${track}`;
    return {
      sounds: description.sounds,
      ...(description.mix ? { mix: true as const } : {}),
      ...(description.camera ? { camera: { rounding: description.camera.rounding, mirror: description.camera.mirror } } : {}),
      scene: this.sceneOf(open, description),
      recorded: defaultScene(description),
      preview: urls,
    };
  }

  /** The open editable recording's scene: as saved, or where the recording left everything. */
  private sceneOf(open: Open, description: EditableDescription): EditScene {
    return open.record?.scene ? fitScene(open.record.scene, description) : defaultScene(description);
  }

  /**
   * The open view's preview track a page asks for (plan 087), as a media response; undefined for any other address,
   * which the recordings library answers. Only the tracks of the view open now, by its generation, are served.
   */
  previewResponse(request: Request): Promise<Response> | undefined {
    const url = new URL(request.url);
    if (url.host !== PREVIEW_HOST) return undefined;
    const [generation, track] = url.pathname.replace(/^\//, "").split("/");
    const file = this.open?.editable?.preview[track as PreviewTrack];
    if (request.method !== "GET" || generation !== String(this.generation) || !file) return Promise.resolve(new Response(null, { status: 404 }));
    return fileResponse(file, track === "camera" ? "video/mp4" : "audio/mp4", request);
  }

  /**
   * Copies the open editable recording's camera and second sound (with a mix, both inputs' own sounds) for its
   * preview, each told when it is ready. Once it
   * ends, however it ends, a worker it kept busy for a view since closed goes (Codex's review of plan 087).
   */
  private async preparePreview(open: Open, generation: number): Promise<void> {
    try {
      await this.copyPreviewTracks(open, generation);
    } finally {
      if (!this.open && !this.exporting) this.deps.runner.closeIdle();
    }
  }

  private async copyPreviewTracks(open: Open, generation: number): Promise<void> {
    const editable = open.editable;
    if (!editable) return;
    const tracks = PREVIEW_TRACKS.flatMap((track) => {
      const extract = extractTrack(track, editable.description);
      return extract ? [{ track, extract }] : [];
    });
    if (!tracks.length) return;
    try { await fs.promises.mkdir(this.deps.previewDir, { recursive: true }); } catch (cause) {
      this.deps.log(`editing: no preview folder: ${String(cause)}`);
      return;
    }
    const stem = createHash("sha256").update(open.path).digest("hex").slice(0, 16);
    for (const { track, extract } of tracks) {
      const file = path.join(this.deps.previewDir, `${stem}-${generation}-${track}.mp4`);
      try {
        await fs.promises.rm(file, { force: true });
        await this.deps.runner.extract({ source: open.path, track: extract, output: file });
      } catch (cause) {
        this.deps.log(`editing: the preview's ${track} of ${open.path} could not be made: ${String(cause)}`);
        await fs.promises.rm(file, { force: true }).catch(() => undefined);
        // A recording that ended before its camera wrote anything has none to place (the engine's reader leaves the
        // empty track out): the view offers no bubble rather than waiting for one.
        if (track === "camera" && cause instanceof ExportFailure && cause.code === "unsupported" && this.open === open) {
          editable.description = { ...editable.description, camera: null };
          this.deps.changed();
        }
        continue;
      }
      // Closed or opened again meanwhile: the file is this view's no longer.
      if (this.open !== open || this.generation !== generation) {
        await fs.promises.rm(file, { force: true }).catch(() => undefined);
        return;
      }
      editable.preview[track] = file;
      this.deps.log(`editing: the preview's ${track} of ${open.path} is ready (the file's ${extract})`);
      this.deps.changed();
    }
  }

  /** Removes the preview tracks of a view that closed. */
  private dropPreview(open: Open | undefined): void {
    for (const file of Object.values(open?.editable?.preview ?? {})) {
      void fs.promises.rm(file, { force: true }).catch((cause: unknown) => this.deps.log(`editing: could not remove ${file}: ${String(cause)}`));
    }
    if (open?.editable) open.editable.preview = {};
  }

  /** At launch: preview tracks a crash left, removed with their folder, which holds nothing else. */
  async removePreviews(): Promise<void> {
    await fs.promises.rm(this.deps.previewDir, { recursive: true, force: true }).catch((cause: unknown) => this.deps.log(`editing: preview tracks not removed: ${String(cause)}`));
  }

  /** Whether the open edit has anything to export: a cut, or for an editable recording always (it is rendered). */
  private exportableEdit(open: Open): boolean {
    return open.editable !== undefined || (open.record?.removed.length ?? 0) > 0;
  }

  private blockReason(): string | undefined {
    const language = this.deps.language();
    switch (this.deps.blocked()) {
      case "recording": return translate("Save as… is unavailable while recording.", language);
      case "preview": return translate("Save as… is unavailable while the Recording Studio's Live preview runs.", language);
      case "saving": return translate("Save as… is unavailable while a recording is being saved.", language);
      case "quitting": return translate("RecordStuff is quitting.", language);
      default: return undefined;
    }
  }

  /** An edit view action for the recording `id`. */
  async choose(id: string, choice: EditorChoice): Promise<boolean> {
    switch (choice.action) {
      case "open": return this.openEditor(id);
      case "close": this.close(id); return true;
      case "save": return this.save(id, choice.removed, choice.revision, choice.scene);
      case "export": return this.startExport(id, choice.form ?? "video");
      case "copyFolder": return this.chooseCopyFolder(id);
      case "cancelExport": return this.cancelExport(id);
      case "discard": return this.discard(id);
      case "reveal": return this.revealExport(id);
    }
  }

  private async openEditor(id: string): Promise<boolean> {
    const file = this.deps.find(id);
    if (!file) return false;
    if (this.exportRun && this.open?.id !== id) return false;
    if (this.open?.id === id) return true;
    this.deps.opening?.();
    // The view the person opened wins over a recovery, which would hold the worker it needs.
    this.cancelRecovery("the edit view opened", translate("Recovery stopped because the edit view opened. Close it, then try again.", this.deps.language()));
    const generation = ++this.generation;
    this.open = { id, path: file.path, name: file.name, state: "loading", export: { phase: "idle" } };
    this.deps.changed();
    const current = (): Open | undefined => (generation === this.generation && this.open?.id === id ? this.open : undefined);
    let identity: SourceIdentity;
    try {
      identity = await sourceIdentity(file.path);
    } catch (cause) {
      const open = current();
      if (!open) return false;
      open.state = (cause as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsupported";
      open.reason = String((cause as Error).message ?? cause);
      this.deps.changed();
      return true;
    }
    const loaded = await this.deps.store.load(file.path, identity);
    let open = current();
    if (!open) return this.abandoned();
    open.identity = identity;
    if (loaded.kind === "stale" || loaded.kind === "unreadable") {
      open.state = loaded.kind;
      if (loaded.kind === "stale") open.record = loaded.record;
      else this.deps.log(`editing: the edit of ${file.path} is unreadable: ${loaded.reason}`);
      this.deps.changed();
      return true;
    }
    const removed = loaded.kind === "ok" ? loaded.record.removed : [];
    // A recovery this view stopped ends first, as long as quit would wait for it: its cancel may end the worker, and the
    // view asks a fresh one; its clean-up on a volume that stops answering is not waited for longer.
    const stopping = this.recoveryRun?.promise;
    if (stopping) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([stopping, new Promise<void>((resolve) => { timer = setTimeout(resolve, SHUTDOWN_BOUND_MS); })]);
      clearTimeout(timer);
    }
    if (!current()) return this.abandoned();
    try {
      const plan = await this.deps.runner.inspect({ source: file.path, removed: removed.map(([from, to]) => ({ from, to })) });
      open = current();
      if (!open) return this.abandoned();
      open.plan = plan;
      open.record = loaded.kind === "ok" ? loaded.record : editRecord({ source: identity, timescale: plan.timescale, removed: [], revision: 0 });
      if (plan.editable !== undefined && plan.editable !== null) {
        const description = parseEditableDescription(plan.editable);
        if (!description) throw new ExportFailure("malformed", `its editable description could not be read: ${plan.editable.slice(0, 200)}`);
        open.editable = { description, preview: {} };
        open.previewing = this.preparePreview(open, generation);
      }
      open.state = "ready";
    } catch (cause) {
      open = current();
      if (!open) return this.abandoned();
      const failure = cause instanceof ExportFailure ? cause : undefined;
      open.state = "unsupported";
      open.reason = this.failureText(failure, "inspect");
      this.deps.log(`editing: ${file.path} cannot be edited: ${String(cause)}`);
    }
    this.deps.changed();
    return true;
  }

  /** An answer for a view closed meanwhile: the worker it kept busy goes, unless something else uses it. */
  private abandoned(): false {
    if (!this.open && !this.exporting) this.deps.runner.closeIdle();
    return false;
  }

  /**
   * Whether the open recording is still the file its edit was made for; when it is not, the view shows its edit as
   * stale (offering Discard) and nothing is saved or exported against it.
   */
  private async stillSame(open: Open): Promise<boolean> {
    const now = await sourceIdentity(open.path).catch(() => undefined);
    if (now && open.identity && sameSource(now, open.identity)) return true;
    if (this.open === open) {
      this.deps.log(`editing: ${open.path} changed while its edit view was open`);
      open.state = now ? "stale" : "missing";
      this.deps.changed();
    }
    return false;
  }

  private close(id: string): void {
    if (this.open?.id !== id) return;
    // An export goes on to its end with the view closed; its outcome is in the log and the listing.
    if (this.exportRun) return;
    const closed = this.open;
    this.dropPreview(closed);
    this.open = undefined;
    this.generation++;
    this.deps.runner.closeIdle();
    this.deps.changed();
    if (closed.state === "ready") this.deps.closed?.(closed.path);
  }

  private save(id: string, requested: EditRange[], revision: number, scene?: EditScene): Promise<boolean> {
    // A save asked for after Export would change the edit the export takes: refused. One asked for before it runs
    // first, and the export waits for it.
    if (this.exportRun) return Promise.resolve(false);
    const run = this.saving.then(() => this.saveNow(id, requested, revision, scene));
    this.saving = run.then(() => undefined, () => undefined);
    return run;
  }

  private async saveNow(id: string, requested: EditRange[], revision: number, scene?: EditScene): Promise<boolean> {
    const open = this.open;
    if (!open || open.id !== id || open.state !== "ready" || !open.record || !open.identity || this.exportRun?.started) return false;
    if (revision !== open.record.revision) return false;
    if (!(await this.stillSame(open))) return false;
    const language = this.deps.language();
    const removed = normalizeRanges(requested).slice(0, MAX_EDIT_RANGES);
    let plan: ExportPlan;
    try {
      plan = await this.deps.runner.inspect({ source: open.path, removed: removed.map(([from, to]) => ({ from, to })) });
    } catch (cause) {
      if (this.open !== open) return this.abandoned();
      open.saveFailure = cause instanceof ExportFailure && cause.code === "nothing_kept"
        ? translate("At least one part of the recording must be kept.", language)
        : this.failureText(cause instanceof ExportFailure ? cause : undefined, "inspect");
      this.deps.changed();
      return false;
    }
    if (this.open !== open) return this.abandoned();
    const snapped: EditRange[] = plan.removed.map(({ from, to }) => [from, to]);
    // An editable recording's scene: the one given, else the one saved, else where the recording left everything. The
    // camera's hidden stretches are kept within the recording, sorted and merged.
    const description = open.editable?.description;
    const nextScene = description ? (scene ? fitScene(scene, description, plan.duration) : this.sceneOf(open, description)) : undefined;
    const record = editRecord({ source: open.identity, timescale: plan.timescale, removed: snapped, revision: open.record.revision + 1, scene: nextScene });
    // Nothing removed and the scene the recording's own: no edit is left, so its record goes rather than stay as an
    // edit that changes nothing (2026-10-26: the Recordings tab marks a recording that holds one). The revision goes
    // on in the view, so Undo saves it again.
    const original = snapped.length === 0 && (!description || !nextScene || sameScene(nextScene, fitScene(defaultScene(description), description, plan.duration)));
    try {
      await (original ? this.deps.store.discard(open.path) : this.deps.store.save(record));
    } catch (cause) {
      this.deps.log(`editing: the edit of ${open.path} could not be saved: ${String(cause)}`);
      if (this.open !== open) return false;
      open.saveFailure = translate("The edit could not be saved. Check free disk space, then try again.", language);
      this.deps.changed();
      return false;
    }
    if (this.open !== open) return true;
    open.record = record;
    open.plan = plan;
    delete open.saveFailure;
    if (open.export.phase !== "exporting") open.export = { phase: "idle" };
    this.deps.changed();
    return true;
  }

  private async discard(id: string): Promise<boolean> {
    const open = this.open;
    if (!open || open.id !== id || this.exportRun) return false;
    try {
      await this.deps.store.discard(open.path);
    } catch (cause) {
      this.deps.log(`editing: the edit of ${open.path} could not be discarded: ${String(cause)}`);
      return false;
    }
    this.deps.log(`editing: discarded the edit of ${open.path}`);
    // Closed, or another recording opened, while the record was being removed: that view stays as it is.
    if (this.open?.id !== id) return true;
    // Opened again from nothing.
    this.dropPreview(this.open);
    this.open = undefined;
    return this.openEditor(id);
  }

  private async startExport(id: string, form: CopyForm): Promise<boolean> {
    const open = this.open;
    if (!open || open.id !== id || open.state !== "ready" || !open.record || this.exportRun || this.recoveryRun) return false;
    if (this.deps.blocked() || !this.exportableEdit(open) || !this.copyForms(open).includes(form)) return false;
    const title = open.name.replace(/\.[^.]+$/, "");
    // Save a copy… (plan 100): into the folder chosen, the recording's own by default.
    const folder = open.copyFolder ?? path.dirname(open.path);
    const beside = open.copyFolder === undefined;
    const part = path.join(folder, partName(title));
    // Sound only is the Video's sound: the Video is made first, beside it, and its sound copied out of it.
    const videoPart = form === "sound" ? path.join(folder, partName(title)) : undefined;
    const subject = this.subjectOf(open);
    // Claimed before the first wait, so a second Export, a starting recording or quit all see it.
    const run: ExportRun = { part, cancelled: false, started: false, promise: Promise.resolve() };
    this.exportRun = run;
    const refuse = (): false => {
      if (this.exportRun === run) this.exportRun = undefined;
      this.deps.changed();
      return false;
    };
    // After the saves already asked for: the export takes the edit as saved, never one a save is replacing.
    await this.saving;
    if (this.open !== open || open.state !== "ready" || !open.record || run.cancelled || this.deps.blocked() || !this.exportableEdit(open)) return refuse();
    if (!(await this.stillSame(open))) return refuse();
    if (run.cancelled || this.deps.blocked()) return refuse();
    const removed = open.record.removed.map(([from, to]) => ({ from, to }));
    const revision = open.record.revision;
    const identity = open.identity;
    const description = open.editable?.description;
    const scene = description ? this.sceneOf(open, description) : undefined;
    const shown = scene?.camera && form === "screenOnly" ? { ...scene, camera: { ...scene.camera, shown: false } } : scene;
    const render = description && shown ? exportRender(description, shown) : undefined;
    const parts = [part, ...(videoPart ? [videoPart] : [])];
    try {
      await this.journal((entries) => [...entries, ...parts]);
    } catch (cause) {
      this.deps.log(`editing: the export journal could not be written: ${String(cause)}`);
      open.export = { phase: "failed", message: translate("The copy could not be started. Check free disk space, then try again.", this.deps.language()) };
      return refuse();
    }
    if (run.cancelled) {
      await this.journal((entries) => entries.filter((entry) => !parts.includes(entryPath(entry)))).catch(() => undefined);
      return refuse();
    }
    run.started = true;
    open.export = { phase: "exporting", progress: 0, cancelling: false };
    const hiddenNote = (render?.cameraHidden ? `, the camera hidden over ${render.cameraHidden.length} stretch(es)` : "")
      + (render?.volumeStretchesDb ? `, volume stretches ${render.volumeStretchesDb.map((list) => list.length).join("/")}` : "")
      + (render?.soundTracks ? `, sound tracks ${render.soundTracks.join("/")}` : "");
    this.deps.log(`editing: ${render ? "rendering" : "exporting"} ${open.path} without ${removed.length} range(s) into ${videoPart ?? part} as a copy (${form})${hiddenNote}${render ? ` (camera ${render.camera ? "shown" : "left out"}, volumes ${render.volumesDb.map((db) => db.toFixed(1)).join("/")} dB)` : ""}`);
    this.deps.changed();
    let lastShown = 0;
    const reserved: string[] = [];
    run.promise = (async () => {
      let outcome: EditorExport;
      let settledPaths: string[] = [];
      try {
        const shownProgress = (fraction: number): void => {
          // Forward only, except back to the start: the engine starts a failed render again in software (Windows).
          const restarted = fraction === 0 && lastShown > 0;
          if (open.export.phase !== "exporting" || (!restarted && fraction - lastShown < 0.01)) return;
          lastShown = fraction;
          open.export = { ...open.export, progress: fraction };
          this.deps.changed();
        };
        const result = await this.deps.runner.export({ source: open.path, output: videoPart ?? part, removed, ...(render ? { render } : {}) },
          (fraction) => shownProgress(videoPart ? fraction * 0.95 : fraction));
        if (videoPart) {
          if (run.cancelled) throw new ExportFailure("cancelled", "the export was cancelled before it was published");
          await this.deps.runner.copyTracks({ source: videoPart, tracks: ["sound0"], output: part }, (fraction) => shownProgress(0.95 + fraction * 0.05));
          await this.files.unlink(videoPart).catch((cause: unknown) => this.deps.log(`editing: could not remove ${videoPart} now: ${String(cause)}`));
        }
        // Cancelled after the worker finished (a recording starting, quit): nothing is published.
        if (run.cancelled) throw new ExportFailure("cancelled", "the export was cancelled before it was published");
        // Where it came from, inside the copy (D4): kept without it when its index cannot take it, as a copy saved before.
        if (identity) {
          const unwritten = await writeProvenance(part, provenanceText({ version: 1, from: open.name, size: identity.size, hash: identity.hash, revision, form, saved: (this.deps.now ?? Date.now)() }));
          if (unwritten) this.deps.log(`editing: ${part} is saved without where it came from: ${unwritten}`);
        }
        const language = this.deps.language();
        const published = await publish(part, (attempt) => copyName(form, subject, beside, attempt, language), this.files, this.deps.log, async (target, mark) => {
          if (!reserved.includes(target)) reserved.push(target);
          const entry: JournalEntry = mark ? { placeholder: target, ino: mark.ino, dev: mark.dev } : { placeholder: target };
          await this.journal((entries) => [...entries.filter((e) => entryPath(e) !== target), entry]);
        }, () => run.cancelled, this.deps.language());
        this.deps.log(`editing: exported ${open.path} as ${published} (${result.bytes} bytes)`);
        this.lastExport = published;
        this.deps.published(published);
        const name = path.basename(published);
        outcome = { phase: "done", name, message: translate("Saved as {name}.", this.deps.language(), { name }), ...(beside && form !== "sound" ? { playable: true as const } : {}) };
        // The temporary name went with the link, unless its removal failed: then it stays journalled for the next launch.
        settledPaths = [...reserved];
        for (const file of parts) if (!(await this.files.exists(file))) settledPaths.push(file);
      } catch (cause) {
        settledPaths = await this.leftBehind(parts, reserved);
        const failure = cause instanceof ExportFailure ? cause : undefined;
        this.deps.log(`editing: the export of ${open.path} ${failure?.code === "cancelled" ? "was cancelled" : `failed: ${String(cause)}`}`);
        const stopped = failure?.code === "cancelled" || run.cancelled || (cause as NodeJS.ErrnoException).code === "ECANCELED";
        outcome = stopped ? { phase: "idle" } : { phase: "failed", message: this.failureText(failure, "export", Boolean(render)) };
      }
      await this.journal((entries) => entries.filter((entry) => !settledPaths.includes(entryPath(entry)))).catch((cause: unknown) => this.deps.log(`editing: the export journal could not be written: ${String(cause)}`));
      this.exportRun = undefined;
      if (this.open === open) open.export = outcome;
      else this.deps.runner.closeIdle();
      this.deps.changed();
    })();
    return true;
  }

  /**
   * After a failed or cancelled export: its temporary files are removed, and the paths the journal can forget returned. A
   * placeholder was removed by publish, or holds someone else's file now: the journal forgets it either way only when it
   * is not an empty file this export left.
   */
  private async leftBehind(parts: string[], reserved: string[]): Promise<string[]> {
    const settled: string[] = [];
    for (const file of parts) {
      let gone = true;
      await this.files.unlink(file).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        gone = false;
        this.deps.log(`editing: could not remove ${file} now; it stays in the journal for the next launch: ${String(error)}`);
      });
      if (gone) settled.push(file);
    }
    for (const target of reserved) {
      const mark = await this.files.mark(target).catch(() => ({ size: 0 }) as FileMark);
      if (mark?.size !== 0) settled.push(target);
    }
    return settled;
  }

  /**
   * A recording cut short (a crash, a failure, the app ending), kept as its fragmented temporary file, written again as a
   * plain MP4 beside it under the name it would have been saved as, every track and its description kept, so an
   * editable recording stays editable (the maintainer's decision, 2026-12-03). It runs as an export does: one at a time,
   * journalled, published without replacing anything, and cancelled by a recording, a Live preview or quit. The path
   * published; throws `RecoveryRefused` when it cannot start now, an `ExportFailure` when the worker failed.
   */
  async recover(partial: string, named: (attempt: number, editable: boolean) => string, progress: (fraction: number) => void): Promise<{ file: string; mark: FileMark }> {
    const block = this.blockReason();
    if (block) throw new RecoveryRefused(block);
    if (this.exportRun || this.recoveryRun) throw new RecoveryRefused(translate("Another copy is being saved. Try again when it finishes.", this.deps.language()));
    // The worker does one thing at a time: an edit view open would wait for the copy, so neither waits for the other.
    if (this.open) throw new RecoveryRefused(translate("Close the edit view, then try again.", this.deps.language()));
    const part = path.join(path.dirname(partial), partName(path.basename(partial, ".recording.mp4")));
    const run: ExportRun = { part, cancelled: false, started: false, promise: Promise.resolve() };
    this.recoveryRun = run;
    const reserved: string[] = [];
    let settled: string[] = [];
    let published: string | undefined;
    let staged: FileMark | undefined;
    let failure: unknown;
    const done = (async () => {
      try {
        await this.journal((entries) => [...entries, part]);
        if (run.cancelled) throw new ExportFailure("cancelled", "the recovery was cancelled before it began");
        run.started = true;
        this.deps.recovering?.();
        this.deps.log(`editing: recovering ${partial} into ${part}`);
        // The engine says whether the copy it wrote is editable: its name takes the marker without reading it again.
        const { bytes, editable } = await this.deps.runner.copyWhole({ source: partial, output: part }, progress);
        if (run.cancelled) throw new ExportFailure("cancelled", "the recovery was cancelled before it was published");
        // The copy as written, known again by its inode wherever it is published (a link or a rename keeps it).
        staged = await this.files.mark(part);
        if (!staged) throw new ExportFailure("output_write_failed", "the copy was gone before it was published");
        published = await publish(part, (attempt) => named(attempt, editable), this.files, this.deps.log, async (target, mark) => {
          if (!reserved.includes(target)) reserved.push(target);
          const entry: JournalEntry = mark ? { placeholder: target, ino: mark.ino, dev: mark.dev } : { placeholder: target };
          await this.journal((entries) => [...entries.filter((e) => entryPath(e) !== target), entry]);
        }, () => run.cancelled, this.deps.language(), true);
        this.deps.log(`editing: recovered ${partial} as ${published} (${bytes} bytes)`);
        settled = [...reserved];
        if (!(await this.files.exists(part))) settled.push(part);
      } catch (cause) {
        // Cancelled while publishing is a cancel too; one the edit view caused says so.
        failure = run.stopped ? new RecoveryRefused(run.stopped)
          : (cause as NodeJS.ErrnoException).code === "ENOLINKS"
            ? new RecoveryRefused(translate("Recovery is not available on this disk, which cannot take the copy without risk to other files. The partial recording is kept as it is.", this.deps.language()))
          : run.cancelled || (cause as NodeJS.ErrnoException).code === "ECANCELED" ? new ExportFailure("cancelled", String(cause)) : cause;
        this.deps.log(`editing: the recovery of ${partial} ${run.cancelled ? "was cancelled" : `failed: ${String(cause)}`}`);
        settled = await this.leftBehind([part], reserved);
      }
      await this.journal((entries) => entries.filter((entry) => !settled.includes(entryPath(entry)))).catch((cause: unknown) => this.deps.log(`editing: the export journal could not be written: ${String(cause)}`));
      if (this.recoveryRun === run) this.recoveryRun = undefined;
      if (!this.open && !this.exportRun) this.deps.runner.closeIdle();
      this.deps.changed();
    })();
    run.promise = done;
    await done;
    if (published === undefined || !staged) throw failure instanceof Error ? failure : new Error(String(failure));
    this.deps.published(published);
    return { file: published, mark: staged };
  }

  private lastExport: string | undefined;

  private revealExport(id: string): boolean {
    if (this.open?.id !== id || !this.lastExport) return false;
    this.deps.reveal(this.lastExport);
    return true;
  }

  private cancelExport(id: string): boolean {
    const open = this.open;
    if (!this.exportRun || open?.id !== id || open.export.phase !== "exporting") return false;
    this.cancelRunning("the edit view");
    return true;
  }

  private cancelRunning(why: string): void {
    const run = this.exportRun;
    if (!run || run.cancelled) return;
    run.cancelled = true;
    this.deps.log(`editing: cancelling the export (${why})`);
    if (this.open?.export.phase === "exporting") this.open.export = { ...this.open.export, cancelling: true };
    if (run.started) this.deps.runner.cancel();
    this.deps.changed();
  }

  private cancelRecovery(why: string, shown?: string): void {
    const run = this.recoveryRun;
    if (!run || run.cancelled) return;
    run.cancelled = true;
    if (shown) run.stopped = shown;
    this.deps.log(`editing: cancelling the recovery (${why})`);
    if (run.started) this.deps.runner.cancel();
  }

  /** A recording or a Live preview is starting: it wins, and a running export or recovery is cancelled. */
  yieldToCapture(): void {
    this.cancelRunning("a recording or Live preview started");
    this.cancelRecovery("a recording or Live preview started");
  }

  /** Quit: cancels a running export or recovery and waits for it to end (the worker's cancel bound), then ends the worker. */
  async shutdown(): Promise<void> {
    const run = this.exportRun ?? this.recoveryRun;
    if (run) {
      this.cancelRunning("quitting");
      this.cancelRecovery("quitting");
      // The worker ends within its own bound; a publication held up by a slow volume is not waited for longer than
      // this: its temporary file stays journalled, and the next launch removes it.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, SHUTDOWN_BOUND_MS); });
      await Promise.race([run.promise, bound]);
      if (timer) clearTimeout(timer);
    }
    this.deps.runner.close();
  }

  /** Reads which recordings hold an edit, once at launch (EditStore `scan`). */
  scanEdits(): Promise<void> {
    return this.deps.store.scan();
  }

  /** The recordings that hold an edit, by path, with the size their record was made for. */
  edited(): ReadonlyMap<string, number> {
    return this.deps.store.edited();
  }

  private readonly journalling = new SerialQueue();

  /**
   * At launch, before anything else touches the journal: what a crash left is removed, in the journal's own queue, so
   * an export started meanwhile is journalled after it and never lost from it.
   */
  removeLeftovers(): Promise<void> {
    return this.journalling.run(async () => { await removeLeftovers(this.deps.journal, this.deps.log, this.files); })
      .catch((cause: unknown) => this.deps.log(`editing: leftover exports not checked: ${String(cause)}`));
  }

  private journal(change: (entries: JournalEntry[]) => JournalEntry[]): Promise<void> {
    return this.journalling.run(async () => {
      const entries = change(await readJournal(this.deps.journal));
      await writeFileAtomic(this.deps.journal, `${JSON.stringify(entries)}\n`, { syncDirectory: true });
    });
  }

  /** What the view says about a failed inspection or export, by its code. */
  private failureText(failure: ExportFailure | undefined, during: "inspect" | "export", rendered = false): string {
    const language = this.deps.language();
    const t = (key: PlainMessageKey): string => translate(key, language);
    switch (failure?.code) {
      case "unsupported": return t("only recordings made by this version of RecordStuff can be cut.");
      case "malformed": return t("its index is damaged.");
      case "read_failed": return t("it could not be read.");
      case "disk_full": return t("Saving stopped: the disk is full. Free some space, then save the copy again.");
      case "output_write_failed": return t("The copy could not be written to its folder. Check the folder and the drive, then save it again.");
      case "output_exists": return t("The copy's file name was taken. Save it again.");
      case "export_worker_crashed": case "export_worker_unresponsive":
        return during === "inspect" ? t("the video process stopped. Close the edit view and try again.") : t("The video process stopped. The recording is unchanged; save the copy again.");
      case "export_engine_missing": return t("the video engine could not be loaded.");
      case "encode_failed": return t(rendered ? "Saving failed while encoding. The recording is unchanged; save the copy again." : "Saving failed while encoding a join. The recording is unchanged; save the copy again.");
      default: return during === "inspect" ? t("it could not be read.") : t("Saving failed. The recording is unchanged; save the copy again.");
    }
  }
}
