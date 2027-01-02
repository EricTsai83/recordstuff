/**
 * The edit view's owner in main: which recording is being edited, its saved edit, the engine's plan for
 * it, and the export: when one may start, and what the view shows of it.
 *
 * **The recording is never written.** It is opened only to read its identity (edit-store.ts); the engine opens it
 * read-only. An export is written beside it, published without replacing anything and cleaned up however it ends, by
 * owned-copy.ts, as `<name> (edited).mp4`, 「<name>（剪輯版）.mp4」 in Traditional Chinese (copy-names.ts).
 *
 * **Admission.** One export at a time, and none while a recording or a Live preview runs, or one is being saved;
 * a session that starts during an export (the recording always wins) cancels it, and quit cancels it within the
 * worker's cancel bound.
 *
 * **An editable recording** describes itself through the engine's plan: its edit also holds a scene (the
 * camera's place and size, when it is shown, each input's volume), and its export is rendered rather than
 * remuxed, so it can be exported with no cut at all. While its view is open, its camera and second sound (with its
 * inputs mixed, both inputs' own sounds) are copied into files of their own in userData (`edits/preview`) for the page to
 * play beside the recording; they are removed when the view closes, and any left by a crash at the next launch.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cause, Data, Effect, type Scope } from "effect";
import { translate, type Language, type PlainMessageKey } from "../../shared/i18n";
import { MAX_EDIT_RANGES, normalizeRanges, type CopyTracksRequest, type EditorChoice, type EditorCopy, type EditorExport, type EditorView, type EditRange, type ExportPlan, type ExportRequest, type ExtractTrack, PREVIEW_TRACKS, type PreviewTrack } from "../../shared/editing";
import { provenanceText, type CopyForm } from "../../shared/provenance";
import type { VersionSubject } from "../../shared/versions";
import { defaultScene, exportRender, fitScene, parseEditableDescription, sameScene, type EditableDescription, type EditScene } from "../../shared/editable";
import { fileResponse } from "../lib/file-response";
import { editRecord, sameSource, sourceIdentity, type EditRecord, type EditStore, type SourceIdentity } from "./edit-store";
import { copyName } from "./copy-names";
import { ExportFailure } from "./export-host";
import { CopyFailure, CopyRun, OwnedCopies, defaultFiles, partName, stopIfCancelled, workerStep, type FileMark, type PublicationFiles } from "./owned-copy";
import { writeProvenance } from "./provenance";

/** Why an export cannot start now. */
export type ExportBlock = "recording" | "preview" | "saving" | "quitting";

/** What the export needs of the worker's supervisor (export-host.ts). */
export interface ExportRunner {
  inspect(request: { source: string; removed: Array<{ from: number; to: number }> }): Promise<ExportPlan>;
  export(request: ExportRequest & { output: string }, progress: (fraction: number) => void): Promise<{ plan: ExportPlan; bytes: number }>;
  /** An editable recording's camera or second sound copied into `output` for the preview. */
  extract(request: { source: string; track: ExtractTrack; output: string }): Promise<number>;
  /** Tracks copied into a file of their own, for Save a copy…'s Sound only. */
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
  /** In userData: the folder of an editable recording's preview tracks, which only this class writes. */
  previewDir: string;
  log(message: string): void;
  /** File operations, for fault injection in tests. */
  files?: Partial<PublicationFiles>;
  /** A view is opening: versions prepared in the same worker step aside. */
  opening?(): void;
  /** A recovery is about to use the worker: a version being prepared gives it up rather than hold it (2026-12-03). */
  recovering?(): void;
  /** The view of the recording at `file` closed: its Video is prepared for sharing. */
  closed?(file: string): void;
  /** Save a copy…'s Change…: the folder the person picks, starting at `from`, or undefined if they cancel. */
  chooseFolder?(from: string): Promise<string | undefined>;
  /** The time, for a copy's provenance; tests fix it. */
  now?(): number;
}

/** A recovery that cannot start now: a recording, a Live preview, a save, quit, or another copy being saved. */
export class RecoveryRefused extends Error {}

/** How long quit waits for a cancelled export to end: the worker's 1 s cancel bound and its clean-up. */
export const SHUTDOWN_BOUND_MS = 2000;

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
  /** Save a copy…'s folder when the person changed it; the recording's own otherwise. */
  copyFolder?: string;
  /** An editable recording's description, and its preview tracks once copied. */
  editable?: { description: EditableDescription; preview: Partial<Record<PreviewTrack, string>> };
}

/** The preview tracks' URLs: `recordstuff-media://preview/<generation>/<track>`, served by `previewResponse`. */
const PREVIEW_HOST = "preview";

/**
 * The track the worker copies for each preview track of a recording `description` describes, or none: the camera; the
 * second input's own sound, the file's first disabled one; and with a mix each input's own, both disabled.
 */
function extractTrack(track: PreviewTrack, description: EditableDescription): ExtractTrack | undefined {
  switch (track) {
    case "camera": return description.camera ? "camera" : undefined;
    case "firstSound": return description.mix ? "sound1" : undefined;
    case "secondSound": return description.sounds.length < 2 ? undefined : description.mix ? "sound2" : "sound1";
  }
}

/** An export that did not start: cancelled, blocked or its recording changed meanwhile, or, with `shown`, a failure the view tells. */
class NotStarted extends Data.TaggedError("NotStarted")<{ readonly shown?: string }> {}

export class Editing {
  private open: Open | undefined;
  /** Increases with each open, so an answer for an earlier one is dropped. */
  private generation = 0;
  private exportRun: CopyRun | undefined;
  /**
   * A recovery (2026-12-03): beside an export, never with one, as both need the worker; it holds nothing of the edit
   * view, which opens, saves and closes while it runs.
   */
  private recoveryRun: CopyRun | undefined;
  private saving: Promise<void> = Promise.resolve();
  private readonly files: PublicationFiles;
  private readonly copies: OwnedCopies;

  constructor(private readonly deps: EditingDeps) {
    this.files = { ...defaultFiles, ...deps.files };
    this.copies = new OwnedCopies({ journal: deps.journal, files: this.files, log: deps.log });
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
   * The open view's preview track a page asks for, as a media response; undefined for any other address,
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
   * ends, however it ends, a worker it kept busy for a view since closed goes.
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
    if (this.recoveryRun) await this.recoveryRun.ended(SHUTDOWN_BOUND_MS);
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
        void this.preparePreview(open, generation);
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
    // Claimed before the first wait, so a second Export, a starting recording or quit all see it.
    const run = new CopyRun();
    this.exportRun = run;
    return new Promise((started) => run.start(this.exported(open, form, run, started)));
  }

  /** An export to its end, and what the view shows then. `started` hears whether it got past its checks. */
  private exported(open: Open, form: CopyForm, run: CopyRun, started: (did: boolean) => void): Effect.Effect<void> {
    const rendered = open.editable !== undefined;
    const failed = (cause: unknown, failure?: ExportFailure): EditorExport => {
      this.deps.log(`editing: the export of ${open.path} ${run.cancelled || failure?.code === "cancelled" ? "was cancelled" : `failed: ${String(cause)}`}`);
      return run.cancelled || failure?.code === "cancelled" ? { phase: "idle" } : { phase: "failed", message: this.failureText(failure, "export", rendered) };
    };
    // Every expected failure has its line here: one without would not compile.
    const handled: Effect.Effect<EditorExport | undefined, never, Scope.Scope> = this.exportSteps(open, form, run, started).pipe(
      Effect.catchTags({
        NotStarted: ({ shown }) => Effect.succeed<EditorExport | undefined>(shown === undefined ? undefined : { phase: "failed", message: shown }),
        ExportFailure: (failure) => Effect.sync(() => failed(failure, failure)),
        CopyFailure: (failure) => Effect.sync(() => failed(failure)),
      }),
    );
    return handled.pipe(
      // Cancelled, or something threw: before it started the view says nothing of it.
      Effect.catchCause((cause) => Effect.sync(() => (run.started ? failed(Cause.squash(cause)) : undefined))),
      // The clean-up comes after the result is known, so a cancel during it does not hide why the export failed.
      Effect.scoped,
      Effect.flatMap((outcome) => Effect.sync(() => {
        this.exportRun = undefined;
        if (outcome) open.export = outcome;
        // Before what may throw, so whoever asked is always answered.
        started(false);
        if (run.started && this.open !== open) this.deps.runner.closeIdle();
        this.deps.changed();
      })),
    );
  }

  private exportSteps(open: Open, form: CopyForm, run: CopyRun, started: (did: boolean) => void) {
    return Effect.gen({ self: this }, function* () {
      // After the saves already asked for: the export takes the edit as saved, never one a save is replacing.
      yield* Effect.promise(() => this.saving);
      if (this.open !== open || open.state !== "ready" || !open.record || this.deps.blocked() || !this.exportableEdit(open)) return yield* new NotStarted({});
      if (!(yield* Effect.promise(() => this.stillSame(open))) || this.deps.blocked()) return yield* new NotStarted({});
      yield* stopIfCancelled;
      const title = open.name.replace(/\.[^.]+$/, "");
      // Save a copy…: into the folder chosen, the recording's own by default.
      const folder = open.copyFolder ?? path.dirname(open.path);
      const beside = open.copyFolder === undefined;
      const subject = this.subjectOf(open);
      const part = path.join(folder, partName(title));
      // Sound only is the Video's sound: the Video is made first, beside it, and its sound copied out of it.
      const videoPart = form === "sound" ? path.join(folder, partName(title)) : undefined;
      const removed = open.record.removed.map(([from, to]) => ({ from, to }));
      const revision = open.record.revision;
      const identity = open.identity;
      const description = open.editable?.description;
      const scene = description ? this.sceneOf(open, description) : undefined;
      const shown = scene?.camera && form === "screenOnly" ? { ...scene, camera: { ...scene.camera, shown: false } } : scene;
      const render = description && shown ? exportRender(description, shown) : undefined;
      const copy = yield* this.copies.claim([part, ...(videoPart ? [videoPart] : [])]).pipe(Effect.mapError((failure) => {
        this.deps.log(`editing: the export journal could not be written: ${failure.message}`);
        return new NotStarted({ shown: translate("The copy could not be started. Check free disk space, then try again.", this.deps.language()) });
      }));
      yield* stopIfCancelled;
      run.started = true;
      open.export = { phase: "exporting", progress: 0, cancelling: false };
      const hiddenNote = (render?.cameraHidden ? `, the camera hidden over ${render.cameraHidden.length} stretch(es)` : "")
        + (render?.volumeStretchesDb ? `, volume stretches ${render.volumeStretchesDb.map((list) => list.length).join("/")}` : "")
        + (render?.soundTracks ? `, sound tracks ${render.soundTracks.join("/")}` : "");
      this.deps.log(`editing: ${render ? "rendering" : "exporting"} ${open.path} without ${removed.length} range(s) into ${videoPart ?? part} as a copy (${form})${hiddenNote}${render ? ` (camera ${render.camera ? "shown" : "left out"}, volumes ${render.volumesDb.map((db) => db.toFixed(1)).join("/")} dB)` : ""}`);
      this.deps.changed();
      started(true);
      let lastShown = 0;
      const shownProgress = (fraction: number): void => {
        // Forward only, except back to the start: the engine starts a failed render again in software (Windows).
        const restarted = fraction === 0 && lastShown > 0;
        if (open.export.phase !== "exporting" || (!restarted && fraction - lastShown < 0.01)) return;
        lastShown = fraction;
        open.export = { ...open.export, progress: fraction };
        this.deps.changed();
      };
      const { runner } = this.deps;
      const result = yield* workerStep(() => runner.export({ source: open.path, output: videoPart ?? part, removed, ...(render ? { render } : {}) },
        (fraction) => shownProgress(videoPart ? fraction * 0.95 : fraction)), () => runner.cancel());
      if (videoPart) {
        yield* workerStep(() => runner.copyTracks({ source: videoPart, tracks: ["sound0"], output: part }, (fraction) => shownProgress(0.95 + fraction * 0.05)), () => runner.cancel());
        yield* this.copies.remove(videoPart);
      }
      // Cancelled after the worker finished (a recording starting, quit): nothing is published.
      yield* stopIfCancelled;
      // Where it came from, inside the copy: kept without it when its index cannot take it, as a copy saved before.
      if (identity) {
        const text = provenanceText({ version: 1, from: open.name, size: identity.size, hash: identity.hash, revision, form, saved: (this.deps.now ?? Date.now)() });
        const unwritten = yield* Effect.tryPromise({ try: () => writeProvenance(part, text), catch: (cause) => new CopyFailure(cause) });
        if (unwritten) this.deps.log(`editing: ${part} is saved without where it came from: ${unwritten}`);
      }
      const language = this.deps.language();
      const published = yield* this.copies.publish(copy, part, run, (attempt) => copyName(form, subject, beside, attempt, language), language);
      this.deps.log(`editing: exported ${open.path} as ${published} (${result.bytes} bytes)`);
      this.lastExport = published;
      this.deps.published(published);
      const name = path.basename(published);
      const done: EditorExport = { phase: "done", name, message: translate("Saved as {name}.", this.deps.language(), { name }), ...(beside && form !== "sound" ? { playable: true as const } : {}) };
      return done;
    });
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
    const run = new CopyRun();
    this.recoveryRun = run;
    const recovered = await new Promise<{ file: string; mark: FileMark }>((resolve, reject) => {
      const failed = (cause: unknown, failure: Error): (() => void) => {
        this.deps.log(`editing: the recovery of ${partial} ${run.cancelled ? "was cancelled" : `failed: ${String(cause)}`}`);
        // Stopped by the edit view, its row says so.
        return () => reject(run.stopped ? new RecoveryRefused(run.stopped) : failure);
      };
      const cancelled = (cause: unknown): ExportFailure => new ExportFailure("cancelled", String(cause));
      const handled: Effect.Effect<() => void, never, Scope.Scope> = this.recoverySteps(partial, named, progress, run).pipe(
        Effect.map((done) => () => resolve(done)),
        Effect.catchTags({
          ExportFailure: (failure) => Effect.sync(() => failed(failure, run.cancelled ? cancelled(failure) : failure)),
          CopyFailure: (failure) => Effect.sync(() => failed(failure, failure.code === "ENOLINKS"
            ? new RecoveryRefused(translate("Recovery is not available on this disk, which cannot take the copy without risk to other files. The partial recording is kept as it is.", this.deps.language()))
            : run.cancelled ? cancelled(failure) : failure)),
        }),
      );
      run.start(handled.pipe(
        Effect.catchCause((cause) => Effect.sync(() => {
          const thrown = Cause.squash(cause);
          return failed(thrown, run.cancelled ? cancelled("the recovery was cancelled") : thrown instanceof Error ? thrown : new Error(String(thrown)));
        })),
        // The clean-up comes after the result is known, as an export's does.
        Effect.scoped,
        Effect.flatMap((answer) => Effect.sync(() => {
          if (this.recoveryRun === run) this.recoveryRun = undefined;
          // Before what may throw, so whoever asked is always answered.
          answer();
          if (!this.open && !this.exportRun) this.deps.runner.closeIdle();
          this.deps.changed();
        })),
      ));
    });
    this.deps.published(recovered.file);
    return recovered;
  }

  private recoverySteps(partial: string, named: (attempt: number, editable: boolean) => string, progress: (fraction: number) => void, run: CopyRun) {
    return Effect.gen({ self: this }, function* () {
      const part = path.join(path.dirname(partial), partName(path.basename(partial, ".recording.mp4")));
      const copy = yield* this.copies.claim([part]);
      yield* stopIfCancelled;
      run.started = true;
      this.deps.recovering?.();
      this.deps.log(`editing: recovering ${partial} into ${part}`);
      // The engine says whether the copy it wrote is editable: its name takes the marker without reading it again.
      const { bytes, editable } = yield* workerStep(() => this.deps.runner.copyWhole({ source: partial, output: part }, progress), () => this.deps.runner.cancel());
      yield* stopIfCancelled;
      // The copy as written, known again by its inode wherever it is published (a link or a rename keeps it).
      const mark = yield* Effect.tryPromise({ try: () => this.files.mark(part), catch: (cause) => new CopyFailure(cause) });
      if (!mark) return yield* Effect.fail(new ExportFailure("output_write_failed", "the copy was gone before it was published"));
      const file = yield* this.copies.publish(copy, part, run, (attempt) => named(attempt, editable), this.deps.language(), true);
      this.deps.log(`editing: recovered ${partial} as ${file} (${bytes} bytes)`);
      return { file, mark };
    });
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
    this.deps.log(`editing: cancelling the export (${why})`);
    if (this.open?.export.phase === "exporting") this.open.export = { ...this.open.export, cancelling: true };
    run.cancel();
    this.deps.changed();
  }

  private cancelRecovery(why: string, shown?: string): void {
    const run = this.recoveryRun;
    if (!run || run.cancelled) return;
    run.stopped = shown;
    this.deps.log(`editing: cancelling the recovery (${why})`);
    run.cancel();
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
      await run.ended(SHUTDOWN_BOUND_MS);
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

  /** At launch: removes what a crash left of copies being made (owned-copy.ts). */
  removeLeftovers(): Promise<void> {
    return this.copies.removeLeftovers();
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
