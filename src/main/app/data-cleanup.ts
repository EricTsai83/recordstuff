import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline";
import { messageOf } from "../lib/errors";

export const CLEANUP_MARKER = ".data-cleanup.json";
/**
 * Set on the App's own executable to start it as local data cleanup instead of the App (startup-guard.ts). Whoever sets
 * it can only have the App clear folders at the App's own data locations (app-data.ts), never through a link, and keep more.
 */
export const DATA_CLEANUP_ENV = "RECORDSTUFF_DATA_CLEANUP";
/**
 * A development run's own folders, as JSON CleanupRoots, for its cleanup: a test host moves them (tests/ui/hosts), and
 * the cleanup must clear those, never the installed App's. A packaged App ignores it and works its folders out itself.
 */
export const DATA_CLEANUP_ROOTS_ENV = "RECORDSTUFF_DATA_CLEANUP_ROOTS";

/** What cleanup clears: the App's own folders, worked out by the instance that clears them (app-data.ts), never sent to it. */
export interface CleanupRoots {
  userData: string;
  logs: string;
  sessionData: string;
  /**
   * Folders only RecordStuff writes whose files can all be made again (plan 100: the versions prepared for sharing, in
   * the system's caches folder). Cleared whole, their MP4s included, since none is a recording; never one that holds or
   * lies in the output folder or protected media.
   */
  caches?: string[];
}

/** What the quitting App sends: what to keep, and whose exit to wait for. It names nothing to delete. */
export interface CleanupRequest {
  outputDir: string;
  /** Also protect media named by the failure history, including partial recordings. */
  media: string[];
  parentPid: number;
}

/**
 * How to start the cleanup: the App's own executable, with no argument when packaged, which refuses any
 * (launch-arguments.ts). A test host runs the worker's source on development Electron as Node instead, through `env`.
 */
export interface CleanupLaunch {
  executable: string;
  args: string[];
  env?: Record<string, string>;
  /** Where the helper writes its marker (the App's userData), to remove one it left when it had to be ended. */
  userData: string;
}

/**
 * Local data cleanup, run by the App's own executable started with DATA_CLEANUP_ENV after the App has quit
 * (2026-12-08: it ran as plain Node through ELECTRON_RUN_AS_NODE before, and that fuse is now off). Electron owns profile
 * files until it exits, and deleting them inside before-quit lets Chromium recreate them during shutdown, so this only
 * deletes after both an explicit commit and the parent's exit, never on startup alone.
 *
 * It runs from the entry point's first import (startup-guard.ts) and is synchronous throughout, so no other code of the
 * App runs, Electron never becomes ready and Chromium starts nothing. The parent writes one line, the request, then
 * `commit` or `cancel`; this answers `ready` once the marker is written and `committed` once that is durable, or
 * `error <message>`. Before commit, the end of input (the parent closed it or exited) cancels, as does a parent that
 * stopped listening before `ready`. After commit the parent closes its end and quits; this waits for its exit, at most
 * 60 s from the start, then clears. A parent that fails after sending `commit` ends this process instead of cancelling,
 * since this no longer reads (prepareDataCleanup). Every folder it clears must be reached without a link: a link
 * anywhere in its path, the parent folders included, refuses the whole cleanup. Self-contained (its
 * modules are required inside), so the tests run its source under Node. Reads stdin, writes stdout, returns the exit code.
 */
export function cleanupWorker(roots: CleanupRoots, deadlineMs = 60_000): number {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const os = require("node:os") as typeof import("node:os");
  const marker = path.join(roots.userData, ".data-cleanup.json");
  const temporary = `${marker}.${process.pid}.tmp`;
  let owned = false;
  const send = (line: string): void => { fs.writeSync(1, `${line}\n`); };
  const sleep = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
  // Bytes, decoded a whole line at a time: a character split between two reads must not become a different path.
  let pending = Buffer.alloc(0);
  const buffer = Buffer.alloc(4096);
  /** The parent's next line, or undefined at the end of its input. */
  const readLine = (): string | undefined => {
    for (;;) {
      const newline = pending.indexOf(10);
      if (newline >= 0) {
        const line = pending.subarray(0, newline).toString("utf8");
        pending = pending.subarray(newline + 1);
        return line.trim();
      }
      if (pending.length > 4 * 1024 * 1024) throw new Error("App data cleanup request is too long");
      let count: number;
      try { count = fs.readSync(0, buffer, 0, buffer.length, null); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EAGAIN") { sleep(20); continue; }
        if (code === "EOF" || code === "EPIPE") return undefined; // Windows reports a closed pipe this way.
        throw error;
      }
      if (count === 0) return undefined;
      pending = Buffer.concat([pending, buffer.subarray(0, count)]);
    }
  };
  const writeStatus = (status: Record<string, unknown>, create = false): void => {
    const handle = fs.openSync(temporary, "w", 0o600);
    try { fs.writeFileSync(handle, JSON.stringify(status)); fs.fsyncSync(handle); }
    finally { fs.closeSync(handle); }
    try {
      if (create) fs.linkSync(temporary, marker); // Exclusive: never replace another helper's marker.
      else fs.renameSync(temporary, marker);
    } finally { try { fs.unlinkSync(temporary); } catch { /* renamed away */ } }
  };
  const inside = (base: string, target: string): boolean => {
    const relative = path.relative(base, target);
    return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
  };
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
  };
  const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
  const lstat = (target: string): import("node:fs").Stats | undefined => {
    try { return fs.lstatSync(target); } catch (error) { if (missing(error)) return undefined; throw error; }
  };
  const rmdir = (target: string): void => {
    try { fs.rmdirSync(target); }
    catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== "ENOTEMPTY" && code !== "ENOENT") throw error; }
  };
  // A link anywhere in a folder's path would let whoever made it choose what is cleared (2026-12-08, council): every
  // folder of the path that exists must be a plain one (a Windows junction counts as a link).
  const linkFree = (value: string): boolean => {
    for (let current = path.resolve(value); ; current = path.dirname(current)) {
      if (lstat(current)?.isSymbolicLink()) return false;
      if (path.dirname(current) === current) return true;
    }
  };
  const unlinkMarker = (): void => { try { fs.unlinkSync(marker); } catch (error) { if (!missing(error)) throw error; } };
  const deadline = Date.now() + deadlineMs;
  try {
    const request = JSON.parse(readLine() ?? "null") as Partial<CleanupRequest> | null;
    const caches = roots.caches ?? [];
    if (!request || typeof request.outputDir !== "string" || !Array.isArray(request.media)
      || ![roots.userData, roots.logs, roots.sessionData, request.outputDir, ...request.media, ...caches].every(value => typeof value === "string" && path.isAbsolute(value))
      || !Number.isSafeInteger(request.parentPid) || Number(request.parentPid) <= 0)
      throw new Error("Invalid app data cleanup request");
    const parentPid = Number(request.parentPid);
    /**
     * The path as the system names it: links resolved, and the names' case and Windows short names as on disk (the
     * native call), since deletion compares it with the names it reads; the missing part kept as it is.
     */
    const canonical = (value: string, real: (value: string) => string = fs.realpathSync.native): string => {
      const rest: string[] = [];
      for (let head = path.resolve(value); ; head = path.dirname(head)) {
        try { return path.join(real(head), ...rest); }
        catch (error) { if (!missing(error) || path.dirname(head) === head) throw error; }
        rest.unshift(path.basename(head));
      }
    };
    const home = canonical(os.homedir()), temp = canonical(os.tmpdir());
    const dataRoots = [...new Set([roots.userData, roots.logs, roots.sessionData].map(value => path.resolve(value)))];
    for (const root of dataRoots) {
      if (!linkFree(root)) throw new Error("App data folder is reached through a link");
      const actual = canonical(root);
      if (inside(actual, home) || inside(actual, temp) || actual === path.parse(actual).root)
        throw new Error("Refusing to clear a broad system or home directory");
      const stat = lstat(root);
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error("App data root is not a plain directory");
    }
    // What to keep only: a drive the native call cannot name (some Windows virtual drives answer EISDIR, EINVAL,
    // UNKNOWN or ENOTSUP) is named by resolving its links instead of refusing the cleanup; it cannot hold app data, whose
    // own names were resolved. A drive that is not there (an unplugged one: ENOENT, which canonical() gives only for a
    // missing root) holds nothing and no link, so it keeps its name as written. Any other error (no permission, a loop)
    // refuses, since the folder's real place is then unknown.
    const keptName = (value: string): string => {
      try { return canonical(value); }
      catch (error) {
        const code = String((error as NodeJS.ErrnoException).code);
        if (code === "ENOENT") return path.resolve(value);
        if (!["EISDIR", "EINVAL", "UNKNOWN", "ENOTSUP"].includes(code)) throw error;
        return canonical(value, fs.realpathSync);
      }
    };
    const output = path.resolve(request.outputDir), actualOutput = keptName(output);
    // If a recording folder contains a data root, its arbitrary files cannot be
    // distinguished safely from app data. Refuse instead of deleting user files.
    const deletionRoots = [...new Set(dataRoots.map(value => canonical(value)))];
    if (deletionRoots.some(root => inside(actualOutput, root))) throw new Error("The output folder overlaps app data; move recordings outside app data first");
    const originalPaths = [output, ...request.media.map(value => path.resolve(value))];
    const protectedPaths = [...originalPaths, ...originalPaths.map(value => keptName(value))];
    // A cache folder is cleared whole, so it must be RecordStuff's alone: a plain folder reached without a link, never a
    // broad one, and never holding or inside the output folder or protected media. Any doubt refuses the whole cleanup.
    const cacheRoots: string[] = [], scheduledCaches: string[] = [];
    for (const cache of caches) {
      const stat = lstat(cache);
      if (!stat) continue;
      if (!linkFree(cache)) throw new Error("Cache folder is reached through a link");
      const actual = canonical(cache);
      if (!stat.isDirectory() || stat.isSymbolicLink() || inside(actual, home) || inside(actual, temp)
        || actual === path.parse(actual).root || protectedPaths.some(keep => inside(actual, keep) || inside(keep, actual)))
        throw new Error("Refusing to clear a cache folder that is not RecordStuff's alone");
      cacheRoots.push(actual); scheduledCaches.push(cache);
    }
    fs.mkdirSync(roots.userData, { recursive: true });
    writeStatus({ version: 1, pid: process.pid, status: "waiting" }, true);
    owned = true;
    const actualMarker = canonical(marker);
    // A parent that already gave up has closed its end: nothing was committed.
    try { send("ready"); } catch { unlinkMarker(); return 0; }
    // Blocks until the parent answers; it always does, and its exit ends the input.
    if (readLine() !== "commit") { unlinkMarker(); return 0; }
    writeStatus({ version: 1, pid: process.pid, status: "committed" });
    send("committed");
    while (alive(parentPid)) {
      if (Date.now() >= deadline) throw new Error("App did not exit; no data was cleared");
      sleep(100);
    }
    // Checked again now: a folder of the path may have become a link while this waited.
    if (![...dataRoots, ...deletionRoots, ...scheduledCaches, ...cacheRoots].every(linkFree)) throw new Error("App data folder is reached through a link; no data was cleared");
    // Never follow directory symlinks. Retain every MP4, including partials not
    // listed in history, and an output folder nested in app data in its entirety.
    const remove = (target: string): void => {
      if (target === marker || target === actualMarker || protectedPaths.some(keep => inside(keep, target)) || /\.mp4$/i.test(target)) return;
      const stat = lstat(target);
      if (!stat) return;
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        for (const entry of fs.readdirSync(target)) remove(path.join(target, entry));
        rmdir(target);
      } else fs.unlinkSync(target);
    };
    // An outer root owns its nested roots; process it once, without losing the
    // marker that makes a simultaneous new launch wait until cleanup is done.
    for (const root of deletionRoots.filter(root => !deletionRoots.some(other => other !== root && inside(other, root)))) remove(root);
    // The caches: every file, MP4s included (none is a recording: a link to one is only its second name), never
    // following a link out of them.
    const clear = (target: string): void => {
      const stat = lstat(target);
      if (!stat) return;
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        for (const entry of fs.readdirSync(target)) clear(path.join(target, entry));
        rmdir(target);
      } else fs.unlinkSync(target);
    };
    for (const root of cacheRoots) clear(root);
    unlinkMarker();
    rmdir(roots.userData);
    return 0;
  } catch (error) {
    // Never through a folder that has become a link, and only over this helper's own marker.
    const ours = (): boolean => { try { return JSON.parse(fs.readFileSync(marker, "utf8")).pid === process.pid; } catch { return false; } };
    let writable = false;
    try { writable = owned && linkFree(roots.userData) && ours(); } catch { /* unsure: leave it */ }
    if (writable) {
      try { writeStatus({ version: 1, pid: process.pid, status: "failed", error: String(error) }); } catch { /* the marker stays */ }
    }
    try { send(`error ${String(error).replace(/\s+/g, " ")}`); } catch { /* the parent has gone */ }
    return 1;
  }
}

/** The worker as a Node program, for the tests. */
export function cleanupWorkerSource(roots: CleanupRoots, deadlineMs?: number): string {
  return `process.exitCode = (${cleanupWorker.toString()})(${JSON.stringify(roots)}, ${deadlineMs ?? "undefined"});`;
}

/** Prepare the helper, then commit only once normal quit has admitted exit. */
export async function prepareDataCleanup(request: CleanupRequest, launch: CleanupLaunch): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env, [DATA_CLEANUP_ENV]: "1" };
  delete env["ELECTRON_RUN_AS_NODE"];
  Object.assign(env, launch.env);
  const child = spawn(launch.executable, launch.args, { env, cwd: os.tmpdir(), detached: true, stdio: ["pipe", "pipe", "ignore"] });
  // A late pipe error must not become an uncaught main-process error.
  child.on("error", () => undefined);
  child.stdin.on("error", () => undefined);
  const lines = createInterface({ input: child.stdout });
  const exited = new Promise<boolean>(resolve => { child.once("exit", () => resolve(true)); });
  let committing = false;
  try {
    await new Promise<void>((resolve, reject) => {
      // The App's executable starts more slowly than plain Node did.
      const timeout = setTimeout(() => { finish(new Error("Data cleanup helper did not become ready")); }, 15_000);
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        child.removeListener("error", onError);
        child.removeListener("exit", onExit);
        lines.removeListener("line", onLine);
        if (error) reject(error); else resolve();
      };
      const onError = (error: Error) => finish(error);
      const onExit = () => finish(new Error("Data cleanup helper exited before confirmation"));
      // Anything else Electron prints is not the helper's.
      const onLine = (line: string) => {
        if (line === "ready") { committing = true; child.stdin.write("commit\n"); }
        else if (line === "committed") finish();
        else if (line.startsWith("error ")) finish(new Error(line.slice("error ".length)));
      };
      child.on("error", onError); child.on("exit", onExit); lines.on("line", onLine);
      child.stdin.write(`${JSON.stringify(request)}\n`);
    });
  } catch (error) {
    if (!committing) { if (child.stdin.writable) child.stdin.write("cancel\n"); }
    else {
      // It may already have committed and stopped reading, and would clear on a later quit: end it, and admit the
      // failure only once it is gone, then remove the marker it left so the user can try again. One still running
      // after that keeps its marker, which the next launch reports.
      child.kill("SIGKILL");
      const gone = await Promise.race([exited, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5000))]);
      if (gone) {
        const marker = path.join(launch.userData, CLEANUP_MARKER);
        const left = await readCleanupStatus(marker).catch(() => undefined);
        if (left?.pid === child.pid) await fs.unlink(marker).catch(() => undefined);
      }
    }
    throw error;
  } finally {
    child.stdin.end();
    lines.close();
    child.stdout.destroy();
    child.unref();
  }
}

interface CleanupStatus { pid: number; status: "waiting" | "committed" | "failed"; error?: unknown; writtenAt: number }

/** The marker's status, or undefined when there is none; a marker that cannot be read or validated throws. */
async function readCleanupStatus(marker: string): Promise<CleanupStatus | undefined> {
  let value: { version?: unknown; pid?: unknown; status?: unknown; error?: unknown };
  let writtenAt: number;
  try { value = JSON.parse(await fs.readFile(marker, "utf8")); writtenAt = (await fs.stat(marker)).mtimeMs; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read local data cleanup status: ${String(error)}`);
  }
  if (!value || value.version !== 1 || !["waiting", "committed", "failed"].includes(String(value.status)) || !Number.isSafeInteger(value.pid) || Number(value.pid) <= 0)
    throw new Error("Invalid local data cleanup status");
  return { pid: Number(value.pid), status: value.status as CleanupStatus["status"], error: value.error, writtenAt };
}

/**
 * Whether the helper that wrote the marker may still run; a process this user may not signal counts as running. One from
 * before this boot does not, whatever has its pid now.
 */
function helperAlive({ pid, writtenAt }: CleanupStatus): boolean {
  if (writtenAt < Date.now() - os.uptime() * 1000) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** A new instance must not create settings/cache while the previous one clears them. */
export async function waitForDataCleanup(userData: string): Promise<void> {
  const marker = path.join(userData, CLEANUP_MARKER);
  const deadline = Date.now() + 65_000;
  for (;;) {
    const value = await readCleanupStatus(marker);
    if (!value) return;
    if (value.status === "failed") throw new Error(`Local data cleanup failed: ${String(value.error)}`);
    if (!helperAlive(value)) throw new Error("Local data cleanup was interrupted; the data was kept where possible");
    if (Date.now() >= deadline) throw new Error("Local data cleanup is still running");
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
}

/**
 * After `waitForDataCleanup` reported a failed or interrupted cleanup and the user was told, remove its
 * marker so this launch can continue. Never while a live helper could still be deleting the profile, and
 * never for a marker that cannot be validated: both throw and keep the marker.
 */
export async function releaseFailedCleanup(userData: string): Promise<void> {
  const marker = path.join(userData, CLEANUP_MARKER);
  const value = await readCleanupStatus(marker).catch((cause: unknown) => {
    throw new Error(`${messageOf(cause)}; original marker retained`);
  });
  if (!value) return;
  if (value.status !== "failed" && helperAlive(value)) throw new Error("Cleanup helper is still active");
  await fs.unlink(marker).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
}
