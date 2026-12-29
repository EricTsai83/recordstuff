import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appDataRoots } from "./app-data";
import { CLEANUP_MARKER, cleanupWorkerSource, prepareDataCleanup, releaseFailedCleanup, waitForDataCleanup, type CleanupRequest, type CleanupRoots } from "./data-cleanup";

/** The roots the cleanup works out and the request the App sends, in one place for the tests. */
type Plan = CleanupRoots & CleanupRequest;
let directory: string, plan: Plan;
const children: ChildProcess[] = [];
beforeEach(async () => {
  // Resolved: macOS's temporary folder is under /var, a link, and cleanup refuses a folder reached through one.
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recordstuff-cleanup-")));
  plan = { userData: path.join(directory, "data"), logs: path.join(directory, "logs"), sessionData: path.join(directory, "data"),
    outputDir: path.join(directory, "videos"), media: [], parentPid: process.pid };
  await fs.mkdir(plan.userData); await fs.mkdir(plan.logs); await fs.mkdir(plan.outputDir);
  await fs.writeFile(path.join(plan.userData, "settings.json"), "settings");
  await fs.writeFile(path.join(plan.logs, "recordstuff.log"), "log");
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
      child.kill(); await exited;
    }
  }
  await fs.rm(directory, { recursive: true, force: true });
});
const parent = () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  children.push(child); return child;
};
const rootsOf = ({ userData, logs, sessionData, caches }: Plan): CleanupRoots => ({ userData, logs, sessionData, ...(caches ? { caches } : {}) });
const requestOf = ({ outputDir, media, parentPid }: Plan): CleanupRequest => ({ outputDir, media, parentPid });
/** The cleanup under Node, as the quitting App drives it: the request first, then `commit` or `cancel` through `send`. */
function worker(input = plan, deadlineMs?: number) {
  const child = spawn(process.execPath, ["-e", cleanupWorkerSource(rootsOf(input), deadlineMs)], { stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  const messages: string[] = [];
  createInterface({ input: child.stdout }).on("line", line => messages.push(line));
  child.stdin.on("error", () => undefined);
  child.stdin.write(`${JSON.stringify(requestOf(input))}\n`);
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  return { child, messages, exited, send: (line: string) => child.stdin.write(`${line}\n`) };
}
const readSettings = () => fs.readFile(path.join(plan.userData, "settings.json"), "utf8");
const marker = () => path.join(plan.userData, CLEANUP_MARKER);

it("requires commit and parent exit, then removes old settings, backups, history, cache and logs without recreating them", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  for (const name of ["settings.json.migration-backup", "settings.json.unreadable", "recording-result.json", "recording-history.json", "settings-window.json", "tray-hint-shown"])
    await fs.writeFile(path.join(plan.userData, name), "old data");
  await fs.mkdir(path.join(plan.userData, "Cache")); await fs.writeFile(path.join(plan.userData, "Cache", "cache"), "cache");
  await fs.writeFile(path.join(plan.outputDir, "video.mp4"), "recording");
  const run = worker();
  await vi.waitFor(() => expect(run.messages).toContain("ready"));
  expect(await readSettings()).toBe("settings");
  run.send("commit"); await vi.waitFor(() => expect(run.messages).toContain("committed"));
  const starting = waitForDataCleanup(plan.userData);
  let started = false; void starting.then(() => { started = true; });
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(started).toBe(false); expect(await readSettings()).toBe("settings");
  owner.kill();
  expect(await run.exited).toBe(0); await starting;
  await expect(fs.access(plan.userData)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.access(plan.logs)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(plan.outputDir, "video.mp4"), "utf8")).toBe("recording");
});

it("an uncommitted helper never deletes data when its parent goes away and its input ends", async () => {
  const run = worker(); await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.child.stdin.end(); expect(await run.exited).toBe(0);
  expect(await readSettings()).toBe("settings");
  await expect(fs.access(marker())).rejects.toMatchObject({ code: "ENOENT" });
});

it("a cancel before commit keeps the data and removes the marker", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const run = worker(); await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.send("cancel"); expect(await run.exited).toBe(0);
  owner.kill(); expect(await readSettings()).toBe("settings");
  await expect(fs.access(marker())).rejects.toMatchObject({ code: "ENOENT" });
});

it("a committed helper whose App never exits clears nothing and marks the cleanup failed", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const run = worker(plan, 1500); await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.send("commit");
  expect(await run.exited).toBe(1);
  expect(run.messages.at(-1)).toMatch(/^error .*did not exit/);
  expect(await readSettings()).toBe("settings");
  expect(JSON.parse(await fs.readFile(marker(), "utf8"))).toMatchObject({ status: "failed" });
});

it("preserves nested output folders, all MP4s and known media, without following directory links", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  plan.outputDir = path.join(plan.userData, "recordings");
  await fs.mkdir(plan.outputDir); await fs.writeFile(path.join(plan.outputDir, "notes.txt"), "user notes");
  await fs.writeFile(path.join(plan.userData, ".recording.mp4"), "partial");
  const known = path.join(plan.logs, "known.part"); plan.media = [known]; await fs.writeFile(known, "known media");
  const external = path.join(directory, "external"); await fs.mkdir(external); await fs.writeFile(path.join(external, "keep.txt"), "outside");
  await fs.symlink(external, path.join(plan.userData, "link"), process.platform === "win32" ? "junction" : "dir");
  const run = worker(); await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.send("commit"); await vi.waitFor(() => expect(run.messages).toContain("committed")); owner.kill();
  expect(await run.exited).toBe(0);
  expect(await fs.readFile(path.join(plan.outputDir, "notes.txt"), "utf8")).toBe("user notes");
  expect(await fs.readFile(path.join(plan.userData, ".recording.mp4"), "utf8")).toBe("partial");
  expect(await fs.readFile(known, "utf8")).toBe("known media");
  expect(await fs.readFile(path.join(external, "keep.txt"), "utf8")).toBe("outside");
  await expect(fs.access(path.join(plan.userData, "link"))).rejects.toThrow();
  await expect(readSettings()).rejects.toThrow();
  await expect(fs.access(marker())).rejects.toThrow();
});

it.each(["home", "ancestor", "output", "relative", "symlink"])("refuses unsafe %s roots without deleting data", async kind => {
  const input = { ...plan };
  if (kind === "home") input.logs = os.homedir();
  if (kind === "ancestor") input.logs = path.dirname(os.homedir());
  if (kind === "output") input.outputDir = directory;
  if (kind === "relative") input.logs = "relative";
  if (kind === "symlink") {
    input.logs = path.join(directory, "linked-root");
    await fs.symlink(plan.logs, input.logs, process.platform === "win32" ? "junction" : "dir");
  }
  const run = worker(input);
  expect(await run.exited).toBe(1);
  expect(run.messages).not.toContain("ready");
  expect(await readSettings()).toBe("settings");
});

it("preparation reports errors and retains settings instead of silently admitting quit", async () => {
  const input = { ...plan, outputDir: directory };
  await expect(prepareDataCleanup(requestOf(input), { executable: process.execPath, args: ["-e", cleanupWorkerSource(rootsOf(input))], userData: input.userData })).rejects.toThrow(/overlaps/);
  expect(await readSettings()).toBe("settings");
});

it("preparation returns once the helper committed, and the helper clears after the App exits", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  await prepareDataCleanup(requestOf(plan), { executable: process.execPath, args: ["-e", cleanupWorkerSource(rootsOf(plan))], userData: plan.userData });
  expect(JSON.parse(await fs.readFile(marker(), "utf8"))).toMatchObject({ status: "committed" });
  expect(await readSettings()).toBe("settings");
  owner.kill();
  await waitForDataCleanup(plan.userData);
  await expect(fs.access(plan.userData)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.access(plan.logs)).rejects.toMatchObject({ code: "ENOENT" });
});

it("protects an output folder reached through a symlink outside the data root", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const actual = path.join(plan.userData, "actual-output"); await fs.mkdir(actual);
  await fs.writeFile(path.join(actual, "notes.txt"), "user notes");
  const link = path.join(directory, "output-link");
  await fs.symlink(actual, link, process.platform === "win32" ? "junction" : "dir");
  plan.outputDir = link;
  const run = worker(); await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.send("commit"); await vi.waitFor(() => expect(run.messages).toContain("committed")); owner.kill();
  expect(await run.exited).toBe(0);
  expect(await fs.readFile(path.join(actual, "notes.txt"), "utf8")).toBe("user notes");
  await expect(readSettings()).rejects.toThrow();
});

it("startup detects an interrupted or failed cleanup, rather than overwriting its status", async () => {
  const owner = parent(); const exited = new Promise<void>(resolve => owner.once("exit", () => resolve())); owner.kill(); await exited;
  await fs.writeFile(marker(), JSON.stringify({ version: 1, pid: owner.pid, status: "committed" }));
  await expect(waitForDataCleanup(plan.userData)).rejects.toThrow(/interrupted/);
  await fs.writeFile(marker(), JSON.stringify({ version: 1, pid: owner.pid, status: "failed", error: "permission denied" }));
  await expect(waitForDataCleanup(plan.userData)).rejects.toThrow(/permission denied/);
  expect(await readSettings()).toBe("settings");
});

it("startup releases only a marker whose helper has stopped, and keeps one it cannot trust", async () => {
  // No marker: nothing to release.
  await releaseFailedCleanup(plan.userData);
  // A live helper may still be deleting: the marker stays.
  const owner = parent();
  await fs.writeFile(marker(), JSON.stringify({ version: 1, pid: owner.pid, status: "committed" }));
  await expect(releaseFailedCleanup(plan.userData)).rejects.toThrow(/still active/);
  await fs.access(marker());
  // A failed helper has stopped, even if its pid now belongs to another process.
  await fs.writeFile(marker(), JSON.stringify({ version: 1, pid: owner.pid, status: "failed", error: "permission denied" }));
  await releaseFailedCleanup(plan.userData);
  await expect(fs.access(marker())).rejects.toMatchObject({ code: "ENOENT" });
  // An interrupted helper is gone.
  const exited = new Promise<void>(resolve => owner.once("exit", () => resolve())); owner.kill(); await exited;
  await fs.writeFile(marker(), JSON.stringify({ version: 1, pid: owner.pid, status: "waiting" }));
  await releaseFailedCleanup(plan.userData);
  await expect(fs.access(marker())).rejects.toMatchObject({ code: "ENOENT" });
  // Unreadable or invalid: kept, with a reason instead of a bare parse error.
  for (const content of ["{not json", JSON.stringify({ version: 2, pid: 1, status: "failed" })]) {
    await fs.writeFile(marker(), content);
    await expect(releaseFailedCleanup(plan.userData)).rejects.toThrow(/original marker retained/);
    await fs.access(marker());
  }
  expect(await readSettings()).toBe("settings");
});

it("startup takes a helper from before this boot for stopped, though its pid now belongs to another process", async () => {
  await fs.writeFile(marker(), JSON.stringify({ version: 1, pid: process.pid, status: "committed" }));
  const beforeBoot = Date.now() / 1000 - os.uptime() - 60;
  await fs.utimes(marker(), beforeBoot, beforeBoot);
  await expect(waitForDataCleanup(plan.userData)).rejects.toThrow(/interrupted/);
  await releaseFailedCleanup(plan.userData);
  await expect(fs.access(marker())).rejects.toMatchObject({ code: "ENOENT" });
});

it("clears the versions prepared for sharing whole, MP4s included, and never a cache that holds recordings (plan 100)", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const versions = path.join(directory, "Caches", "RecordStuff", "Versions");
  await fs.mkdir(path.join(versions, "0123", "out"), { recursive: true });
  await fs.writeFile(path.join(versions, "0123", "content.mp4"), "prepared video");
  await fs.writeFile(path.join(plan.outputDir, "video.mp4"), "recording");
  // A plain recording's Original is a second name of the recording: removing it leaves the recording.
  await fs.link(path.join(plan.outputDir, "video.mp4"), path.join(versions, "0123", "out", "video (original).mp4"));
  const run = worker({ ...plan, caches: [versions] });
  await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.send("commit"); await vi.waitFor(() => expect(run.messages).toContain("committed"));
  owner.kill();
  expect(await run.exited).toBe(0);
  await expect(fs.access(versions)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(path.join(plan.outputDir, "video.mp4"), "utf8")).toBe("recording");
});

it("refuses a cache folder that holds the output folder, clearing nothing", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const run = worker({ ...plan, caches: [directory] });
  owner.kill();
  expect(await run.exited).toBe(1);
  expect(await readSettings()).toBe("settings");
});

it("refuses app data reached through a link in a parent folder, clearing nothing", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const elsewhere = path.join(directory, "elsewhere"); await fs.mkdir(path.join(elsewhere, "data"), { recursive: true });
  await fs.writeFile(path.join(elsewhere, "data", "work.txt"), "someone else's");
  await fs.symlink(elsewhere, path.join(directory, "linked-parent"), process.platform === "win32" ? "junction" : "dir");
  for (const input of [{ ...plan, logs: path.join(directory, "linked-parent", "data") }, { ...plan, caches: [path.join(directory, "linked-parent", "data")] }]) {
    const run = worker(input);
    expect(await run.exited).toBe(1);
    expect(run.messages.at(-1)).toMatch(/^error .*link/);
  }
  expect(await fs.readFile(path.join(elsewhere, "data", "work.txt"), "utf8")).toBe("someone else's");
  expect(await readSettings()).toBe("settings");
});

it("keeps a protected file whose name's characters arrive split between two reads", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const known = path.join(plan.logs, "錄影.part"); await fs.writeFile(known, "known media");
  // The request arrives in two pieces, split inside a character of the protected name.
  const child = spawn(process.execPath, ["-e", cleanupWorkerSource(rootsOf(plan))], { stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  const messages: string[] = [];
  createInterface({ input: child.stdout }).on("line", line => messages.push(line));
  const line = Buffer.from(`${JSON.stringify(requestOf({ ...plan, media: [known] }))}\n`);
  const split = line.indexOf(Buffer.from("錄")) + 1;
  child.stdin.write(line.subarray(0, split));
  await new Promise(resolve => setTimeout(resolve, 100));
  child.stdin.write(line.subarray(split));
  await vi.waitFor(() => expect(messages).toContain("ready"));
  child.stdin.write("commit\n"); await vi.waitFor(() => expect(messages).toContain("committed")); owner.kill();
  expect(await new Promise(resolve => child.once("exit", resolve))).toBe(0);
  expect(await fs.readFile(known, "utf8")).toBe("known media");
  await expect(readSettings()).rejects.toThrow();
});

it("works out the App's folders, the versions prepared for sharing included, from the platform's locations", () => {
  const getPath = (name: string) => `/paths/${name}`;
  expect(appDataRoots(getPath, "darwin", {})).toEqual({ userData: "/paths/userData", logs: "/paths/logs", sessionData: "/paths/sessionData",
    versions: path.join("/paths/home", "Library", "Caches", "RecordStuff", "Versions") });
  expect(appDataRoots(getPath, "win32", { LOCALAPPDATA: "/local" }).versions).toBe(path.join("/local", "RecordStuff", "Cache", "Versions"));
});

it("protects an output folder saved with another case than the folder on disk (a case-insensitive volume)", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const actual = path.join(plan.userData, "exports"); await fs.mkdir(actual);
  await fs.writeFile(path.join(actual, "notes.txt"), "user notes");
  const saved = path.join(plan.userData, "Exports");
  if (!await fs.access(saved).then(() => true, () => false)) { owner.kill(); return; } // A case-sensitive volume has no such alias.
  plan.outputDir = saved;
  const run = worker(); await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.send("commit"); await vi.waitFor(() => expect(run.messages).toContain("committed")); owner.kill();
  expect(await run.exited).toBe(0);
  expect(await fs.readFile(path.join(actual, "notes.txt"), "utf8")).toBe("user notes");
  await expect(readSettings()).rejects.toThrow();
});

it("a folder that becomes a link while the helper waits for the App stops the cleanup before anything is cleared", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const elsewhere = path.join(directory, "elsewhere"); await fs.mkdir(elsewhere); await fs.writeFile(path.join(elsewhere, "work.txt"), "someone else's");
  const holder = path.join(directory, "holder"); await fs.mkdir(path.join(holder, "logs"), { recursive: true });
  await fs.writeFile(path.join(holder, "logs", "recordstuff.log"), "log");
  const input = { ...plan, logs: path.join(holder, "logs") };
  const run = worker(input); await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.send("commit"); await vi.waitFor(() => expect(run.messages).toContain("committed"));
  await fs.rename(holder, path.join(directory, "moved"));
  await fs.mkdir(path.join(elsewhere, "logs")); await fs.writeFile(path.join(elsewhere, "logs", "keep.txt"), "kept");
  await fs.symlink(elsewhere, holder, process.platform === "win32" ? "junction" : "dir");
  owner.kill();
  expect(await run.exited).toBe(1);
  expect(await fs.readFile(path.join(elsewhere, "logs", "keep.txt"), "utf8")).toBe("kept");
  expect(await readSettings()).toBe("settings");
  expect(JSON.parse(await fs.readFile(marker(), "utf8"))).toMatchObject({ status: "failed" });
});

/** A stand-in helper that answers `ready`, then writes a committed marker with `pid` and reports an error after the commit. */
const failingAfterCommit = (pid: string) => `
  const fs = require("node:fs"), path = require("node:path");
  process.stdout.write("ready\\n");
  process.stdin.on("data", data => {
    if (!String(data).includes("commit")) return;
    fs.writeFileSync(path.join(${JSON.stringify(plan.userData)}, ${JSON.stringify(CLEANUP_MARKER)}), JSON.stringify({ version: 1, pid: ${pid}, status: "committed" }));
    process.stdout.write("error disk went away\\n");
    setInterval(() => {}, 1000);
  });`;

it("a failure after commit ends the helper and removes its marker, so the user can try again", async () => {
  await expect(prepareDataCleanup(requestOf(plan), { executable: process.execPath, args: ["-e", failingAfterCommit("process.pid")], userData: plan.userData }))
    .rejects.toThrow(/disk went away/);
  await expect(fs.access(marker())).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readSettings()).toBe("settings");
});

it("a failure after commit keeps a marker that another process wrote", async () => {
  await expect(prepareDataCleanup(requestOf(plan), { executable: process.execPath, args: ["-e", failingAfterCommit("1")], userData: plan.userData }))
    .rejects.toThrow(/disk went away/);
  expect(JSON.parse(await fs.readFile(marker(), "utf8"))).toMatchObject({ pid: 1 });
});

it("never writes its failed status through a profile folder that became a link while it waited", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  const holder = path.join(directory, "holder"); await fs.mkdir(path.join(holder, "data"), { recursive: true });
  await fs.writeFile(path.join(holder, "data", "settings.json"), "settings");
  const input = { ...plan, userData: path.join(holder, "data"), sessionData: path.join(holder, "data") };
  const run = worker(input); await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.send("commit"); await vi.waitFor(() => expect(run.messages).toContain("committed"));
  // The link leads back to the profile itself, where this helper's own marker is: only the link check can stop the write.
  const moved = path.join(directory, "moved");
  await fs.rename(holder, moved);
  await fs.symlink(moved, holder, process.platform === "win32" ? "junction" : "dir");
  owner.kill();
  expect(await run.exited).toBe(1);
  expect(JSON.parse(await fs.readFile(path.join(moved, "data", CLEANUP_MARKER), "utf8"))).toMatchObject({ status: "committed" });
  expect(await fs.readFile(path.join(moved, "data", "settings.json"), "utf8")).toBe("settings");
});

it("a cache that does not exist under a linked folder neither stops nor delays the cleanup", async () => {
  const owner = parent(); plan.parentPid = owner.pid!;
  await fs.mkdir(path.join(directory, "real-caches"));
  await fs.symlink(path.join(directory, "real-caches"), path.join(directory, "linked"), process.platform === "win32" ? "junction" : "dir");
  const run = worker({ ...plan, caches: [path.join(directory, "linked", "Versions")] });
  await vi.waitFor(() => expect(run.messages).toContain("ready"));
  run.send("commit"); await vi.waitFor(() => expect(run.messages).toContain("committed")); owner.kill();
  expect(await run.exited).toBe(0);
  await expect(readSettings()).rejects.toThrow();
});
