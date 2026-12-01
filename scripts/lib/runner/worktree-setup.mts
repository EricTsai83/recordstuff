/**
 * What a new git worktree needs before anything runs in it (the maintainer's request, 2026-12-01; AGENTS.md,
 * "Worktrees"): `git worktree add` brings only tracked files, so node_modules and the native engine's Cargo output are
 * missing. scripts/setup-worktree.mts installs the dependencies and gives the worktree a copy-on-write clone of the main
 * checkout's Cargo output, leaving markers in `.worktree-setup/` so a second run waits for one in progress instead of
 * racing it (as T3 Code's own scripts/setup-worktree.ts does). The main checkout itself is left alone.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** The engine's Cargo output, relative to a checkout: about 9 GB in the main checkout. */
export const CARGO_TARGET = path.join("native", "capture", "target");
/** Holds `running` (its owner), then `done` or `failed` (why); ignored by Git. */
export const MARKER_DIR = ".worktree-setup";
/** A setup is an install and a clone; one still "running" after this is taken as crashed, whatever its pid says. */
export const STALE_AFTER_MS = 30 * 60_000;

/** The main checkout, from `git rev-parse --path-format=absolute --git-common-dir` (its `.git`). */
/**
 * Whether the worktree lacks Electron's binary (2026-12-01): Electron's package downloads it from its own `install.js`,
 * which `pnpm install` runs only where it built the package itself, so a worktree served from the store can have the
 * package and no `dist`, and `pnpm start:app` then fails at once.
 */
export function electronMissing(worktree: string): boolean {
  const electron = path.join(worktree, "node_modules", "electron");
  return fs.existsSync(path.join(electron, "install.js")) && !fs.existsSync(path.join(electron, "dist"));
}

export function mainCheckoutOf(gitCommonDir: string): string {
  return path.dirname(path.resolve(gitCommonDir));
}

export type CargoSeed = "main checkout" | "kept own" | "cloned" | "none to clone" | "not cloned";

/**
 * Gives `worktree` its own Cargo output, seeded from `main`'s with a copy-on-write clone (APFS `cp -c`): seconds, no
 * extra disk until files diverge, and no folder shared between worktrees, so one worktree's build can never hand
 * another the wrong engine (review pass 1, F1: Cargo's lock ends before the build copies the library into `out/`).
 * Where the clone cannot be made (another file system, Windows), the first build compiles from nothing. A worktree
 * that already has a Cargo output keeps it.
 */
export function seedCargoTarget(worktree: string, main: string, clone: (from: string, to: string) => boolean = cloneTree): CargoSeed {
  if (path.resolve(worktree) === path.resolve(main)) return "main checkout";
  const own = path.join(worktree, CARGO_TARGET);
  if (fs.lstatSync(own, { throwIfNoEntry: false })) return "kept own";
  const source = path.join(main, CARGO_TARGET);
  if (!fs.statSync(source, { throwIfNoEntry: false })?.isDirectory()) return "none to clone";
  fs.mkdirSync(path.dirname(own), { recursive: true });
  if (clone(source, own)) return "cloned";
  fs.rmSync(own, { recursive: true, force: true });
  return "not cloned";
}

/** `cp -cR`: a clone on APFS, refused elsewhere rather than turned into a full copy. */
export function cloneTree(from: string, to: string): boolean {
  if (process.platform !== "darwin") return false;
  return spawnSync("cp", ["-cR", from, to], { stdio: "ignore" }).status === 0;
}

/** Who holds `running`: a pid with the process's start time, so a reused pid is not taken for the owner. */
export interface Owner { pid: number; started: string; at: number }

export type SetupState = { kind: "none" } | { kind: "running"; owner: Owner } | { kind: "done" } | { kind: "failed"; reason: string };

const file = (worktree: string, name: string): string => path.join(worktree, MARKER_DIR, name);
const read = (worktree: string, name: string): string | undefined => {
  try { return fs.readFileSync(file(worktree, name), "utf8"); } catch { return undefined; }
};

function parseOwner(text: string | undefined): Owner | undefined {
  try {
    const owner = JSON.parse(text ?? "") as Owner;
    return Number.isSafeInteger(owner.pid) && typeof owner.started === "string" && Number.isFinite(owner.at) ? owner : undefined;
  } catch { return undefined; }
}

/** The process `pid` started when, as `ps` says; undefined when it is gone or `ps` is unavailable (Windows). */
export function processStart(pid: number): string | undefined {
  if (process.platform === "win32") return undefined;
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const started = result.status === 0 ? result.stdout.trim() : "";
  return started || undefined;
}

/** Whether `owner` still runs: its pid with the same start time (or, where that is unknown, alive), and not stale. */
export function ownerAlive(owner: Owner, now = Date.now(), start: (pid: number) => string | undefined = processStart,
  alive: (pid: number) => boolean = processAlive): boolean {
  if (now - owner.at > STALE_AFTER_MS) return false;
  if (owner.started) return start(owner.pid) === owner.started;
  return alive(owner.pid);
}

/** The markers' state. `running` wins while its owner lives; an outcome is written before `running` goes. */
export function setupState(worktree: string, isAlive: (owner: Owner) => boolean = (owner) => ownerAlive(owner)): SetupState {
  const owner = parseOwner(read(worktree, "running"));
  if (owner && isAlive(owner)) return { kind: "running", owner };
  const failed = read(worktree, "failed");
  if (failed !== undefined) return { kind: "failed", reason: failed.trim() };
  if (read(worktree, "done") !== undefined) return { kind: "done" };
  return { kind: "none" };
}

/** A reclaim lock left by a setup that crashed while reclaiming is cleared after this. */
const RECLAIM_STALE_MS = 60_000;

/**
 * Takes `running` for `owner` (review pass 1, F2; pass 2): the owner record is written whole to a file of its own and
 * then hard-linked to `running`, which fails when `running` exists, so `running` is never seen half written and of two
 * setups started together one owns it and the other waits. A `running` left by a dead or stale owner is removed only
 * under the `reclaim` lock (a directory, created by one process at a time) and only if it still holds what was found
 * dead, so a late reclaimer can never remove the marker of the owner that replaced it. Returns the live owner when
 * another holds it.
 */
export function acquire(worktree: string, owner: Owner, isAlive: (owner: Owner) => boolean = (o) => ownerAlive(o)): { owned: true } | { owned: false; owner: Owner } {
  fs.mkdirSync(path.join(worktree, MARKER_DIR), { recursive: true });
  const record = file(worktree, `owner-${owner.pid}-${owner.at}`);
  fs.writeFileSync(record, JSON.stringify(owner));
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.linkSync(record, file(worktree, "running"));
        // Only the owner clears the previous outcome, and only after owning.
        for (const name of ["done", "failed"]) fs.rmSync(file(worktree, name), { force: true });
        return { owned: true };
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      }
      const text = read(worktree, "running");
      const held = parseOwner(text);
      if (held && isAlive(held)) return { owned: false, owner: held };
      if (text !== undefined) reclaim(worktree, text);
    }
    throw new Error("could not take .worktree-setup/running");
  } finally {
    fs.rmSync(record, { force: true });
  }
}

/** Removes `running` if it still holds `dead`, under the reclaim lock; leaves it to the next attempt otherwise. */
function reclaim(worktree: string, dead: string): void {
  const lock = file(worktree, "reclaim");
  try {
    fs.mkdirSync(lock);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
    const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    if (age > RECLAIM_STALE_MS) fs.rmSync(lock, { recursive: true, force: true });
    return;
  }
  try {
    if (read(worktree, "running") === dead) fs.rmSync(file(worktree, "running"), { force: true });
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/** Writes the outcome, then lets go of `running` (review pass 1, F3): a reader never sees neither. */
export function finish(worktree: string, outcome: "done" | "failed", content: string): void {
  fs.writeFileSync(file(worktree, outcome), `${content}\n`);
  fs.rmSync(file(worktree, "running"), { force: true });
}

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (cause) { return (cause as NodeJS.ErrnoException).code === "EPERM"; }
}
