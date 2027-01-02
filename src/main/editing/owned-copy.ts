/**
 * A copy of a recording while it is made: an export, or a recording cut short being recovered. Its temporary files are
 * journalled in userData before anything creates them, and however it ends (published, failed, cancelled) what it made
 * and did not publish is removed and leaves the journal; what a crash left goes at the next launch. It is published
 * under a name nothing holds, never replacing a file.
 *
 * Written with Effect. `claim` is a scoped resource, so the clean-up cannot be forgotten on any way out. A copy runs
 * uninterruptible (`CopyRun`) and a cancel stops it only where it says so: while it waits for the worker
 * (`workerStep`) and between steps (`stopIfCancelled`). A file operation is never left half done, and a copy already
 * published counts as published whatever arrives after. The publication itself (`publish`) is one step, plain code.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cause, Effect, Fiber, type Scope } from "effect";
import { writeFileAtomic } from "../lib/atomic-file";
import { SerialQueue } from "../lib/serial-queue";
import type { Language } from "../../shared/i18n";
import { editedName } from "./copy-names";
import { ExportFailure } from "./export-host";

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

export const defaultFiles: PublicationFiles = {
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

export function partName(title: string): string {
  return `.${title}.recordstuff-export-${randomBytes(6).toString("hex")}.part`;
}

const PUBLISH_ATTEMPTS = 100;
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
        // replaced, and the next name is tried.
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

/** Something failed outside the worker: a file, its folder or the journal. `code` is the system's, or `publish`'s own. */
export class FileFailure extends Error {
  readonly _tag = "FileFailure";
  readonly code: string | undefined;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.code = (cause as NodeJS.ErrnoException | undefined)?.code;
  }
}

const noop = (): void => undefined;

/** A point between two steps where a cancelled copy stops. */
export const stopIfCancelled: Effect.Effect<void> = Effect.interruptible(Effect.void);

/** An answer of the worker's. Left to itself a request is never given up, so its caller says what an interrupt does to it. */
export function asked<A>(ask: () => Promise<A>): Effect.Effect<A, ExportFailure | FileFailure> {
  return Effect.tryPromise({ try: ask, catch: (cause) => (cause instanceof ExportFailure ? cause : new FileFailure(cause)) });
}

/**
 * Asks the worker and waits for its answer. A cancel asks it to stop (`cancel`), and the copy goes on to its clean-up
 * only once the worker has answered: until then it may still be writing the file.
 */
export function workerStep<A>(ask: () => Promise<A>, cancel: () => void): Effect.Effect<A, ExportFailure | FileFailure> {
  return Effect.interruptible(Effect.suspend(() => {
    const answer = ask();
    return asked(() => answer).pipe(
      Effect.onInterrupt(() => Effect.ensuring(Effect.sync(cancel), Effect.promise(() => answer.then(noop, noop)))),
    );
  }));
}

/** One copy being made, from the moment its place is taken until its clean-up is done. */
export class CopyRun {
  /** Past its checks: the worker has it, or had. */
  started = false;
  /** Why a recovery was stopped, when its row says more than that it was cancelled. */
  stopped: string | undefined;
  private asked = false;
  private fiber: Fiber.Fiber<void> | undefined;

  get cancelled(): boolean {
    return this.asked;
  }

  /** Runs `work`, which handles every way it can end: a cancel reaches it only where it lets one in. */
  start(work: Effect.Effect<void>): void {
    this.fiber = Effect.runFork(Effect.uninterruptible(work));
    if (this.asked) this.fiber.interruptUnsafe();
  }

  cancel(): void {
    this.asked = true;
    this.fiber?.interruptUnsafe();
  }

  /** Settles when the copy has ended, clean-up included, or after `boundMs`: a volume that stops answering is not waited for longer. */
  ended(boundMs: number): Promise<void> {
    return this.fiber ? Effect.runPromise(Fiber.await(this.fiber).pipe(Effect.timeoutOption(boundMs), Effect.asVoid)) : Promise.resolve();
  }
}

/** What a copy holds on disk: its temporary files, and the placeholders it reserved on a volume without hard links. */
export interface OwnedCopy { readonly parts: readonly string[]; readonly reserved: string[] }

/** The journal of copies being made, and the files it names. */
export class OwnedCopies {
  private readonly journalling = new SerialQueue();

  constructor(private readonly deps: { journal: string; files: PublicationFiles; log(message: string): void }) {}

  /** Journals `parts` before anything creates them. As the scope closes they are removed, and the journal forgets what is gone. */
  claim(parts: readonly string[]): Effect.Effect<OwnedCopy, FileFailure, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.as(this.journal((entries) => [...entries, ...parts]), { parts, reserved: [] }),
      (copy) => this.letGo(copy),
    );
  }

  /** Publishes `part` of `copy` as the first free name; nothing when `run` is cancelled before the name is taken. */
  publish(copy: OwnedCopy, part: string, run: CopyRun, named: (attempt: number) => string, language: Language, linksOnly = false): Effect.Effect<string, FileFailure> {
    const { files, log } = this.deps;
    return Effect.tryPromise({
      try: () => publish(part, named, files, log, async (target, mark) => {
        if (!copy.reserved.includes(target)) copy.reserved.push(target);
        const entry: JournalEntry = mark ? { placeholder: target, ino: mark.ino, dev: mark.dev } : { placeholder: target };
        await this.change((entries) => [...entries.filter((e) => entryPath(e) !== target), entry]);
      }, () => run.cancelled, language, linksOnly),
      catch: (cause) => new FileFailure(cause),
    }).pipe(Effect.catchIf((failure) => failure.code === "ECANCELED", () => Effect.interrupt));
  }

  /** Removes one of a copy's own files; false, and logged, when it is still there. */
  remove(file: string): Effect.Effect<boolean> {
    return Effect.promise(() => this.deps.files.unlink(file).then(() => true, (cause: unknown) => {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return true;
      this.deps.log(`editing: could not remove ${file} now; it stays in the journal for the next launch: ${String(cause)}`);
      return false;
    }));
  }

  /**
   * At launch, before anything else touches the journal: what a crash left is removed, in the journal's own queue, so
   * an export started meanwhile is journalled after it and never lost from it.
   */
  removeLeftovers(): Promise<void> {
    const { journal, log, files } = this.deps;
    return this.journalling.run(async () => { await removeLeftovers(journal, log, files); })
      .catch((cause: unknown) => log(`editing: leftover exports not checked: ${String(cause)}`));
  }

  /**
   * A placeholder was published onto, removed by `publish`, or holds someone else's file now; the journal keeps it only
   * while it is an empty file, which this copy may have left. Never fails: the copy has its result by then.
   */
  private letGo(copy: OwnedCopy): Effect.Effect<void> {
    const { files, log } = this.deps;
    return Effect.gen({ self: this }, function* () {
      const gone: string[] = [];
      for (const file of copy.parts) if (yield* this.remove(file)) gone.push(file);
      for (const target of copy.reserved) {
        const empty = yield* Effect.promise(() => files.mark(target).then((mark) => mark?.size === 0, () => true));
        if (!empty) gone.push(target);
      }
      yield* this.journal((entries) => entries.filter((entry) => !gone.includes(entryPath(entry))));
    }).pipe(Effect.catchCause((cause) => Effect.sync(() => log(`editing: the export journal could not be written: ${String(Cause.squash(cause))}`))));
  }

  private journal(change: (entries: JournalEntry[]) => JournalEntry[]): Effect.Effect<void, FileFailure> {
    return Effect.tryPromise({ try: () => this.change(change), catch: (cause) => new FileFailure(cause) });
  }

  private change(change: (entries: JournalEntry[]) => JournalEntry[]): Promise<void> {
    return this.journalling.run(async () => {
      const entries = change(await readJournal(this.deps.journal));
      await writeFileAtomic(this.deps.journal, `${JSON.stringify(entries)}\n`, { syncDirectory: true });
    });
  }
}
