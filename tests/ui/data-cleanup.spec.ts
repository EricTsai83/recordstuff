/**
 * Local data cleanup as the App runs it (src/main/app/startup-guard.ts, data-cleanup.ts): the built main on development
 * Electron, started with RECORDSTUFF_DATA_CLEANUP and nothing else of the App. Its folders are this test's, given as a
 * development run's parent gives them; the packaged App works its own out and was checked on a desktop round.
 */
import { test, expect } from "@playwright/test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { scrubbedEnv } from "../../scripts/lib/runner/runner-env.mts";

const ROOT = path.resolve(__dirname, "../..");
const electron = createRequire(__filename)("electron") as string;
let directory: string, roots: { userData: string; logs: string; sessionData: string; caches: string[] };
const started: ChildProcessWithoutNullStreams[] = [];

test.beforeEach(async () => {
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recordstuff-cleanup-ui-")));
  roots = { userData: path.join(directory, "data"), logs: path.join(directory, "logs"), sessionData: path.join(directory, "data"), caches: [path.join(directory, "Versions")] };
  for (const folder of [roots.userData, roots.logs, roots.caches[0]!, path.join(directory, "videos")]) await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(roots.userData, "settings.json"), "settings");
  await fs.writeFile(path.join(roots.logs, "recordstuff.log"), "log");
  await fs.writeFile(path.join(roots.caches[0]!, "content.mp4"), "prepared");
  await fs.writeFile(path.join(directory, "videos", "kept.mp4"), "recording");
});
test.afterEach(async () => {
  // Ending its input first lets a helper still before commit cancel and remove its own marker, wherever it wrote it.
  for (const child of started.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.stdin.end();
    const within = () => Promise.race([exited.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5000))]);
    if (!await within()) {
      child.kill("SIGKILL");
      if (!await within()) throw new Error(`teardown: the cleanup helper ${child.pid} did not exit`);
    }
  }
  await fs.rm(directory, { recursive: true, force: true });
});

/** The App in cleanup mode, sent the request a quitting App with `parentPid` would send. */
function cleanup(parentPid: number) {
  const child = spawn(electron, [ROOT], {
    env: { ...scrubbedEnv(), RECORDSTUFF_DATA_CLEANUP: "1", RECORDSTUFF_DATA_CLEANUP_ROOTS: JSON.stringify(roots) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  started.push(child);
  const lines: string[] = [];
  createInterface({ input: child.stdout }).on("line", line => lines.push(line));
  child.stdin.on("error", () => undefined);
  child.stdin.write(`${JSON.stringify({ outputDir: path.join(directory, "videos"), media: [], parentPid })}\n`);
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  return { child, lines, exited };
}
const exists = (file: string) => fs.access(file).then(() => true, () => false);

test("the App in cleanup mode keeps everything when its parent goes away before commit", { tag: "@general" }, async () => {
  const run = cleanup(process.pid);
  await expect.poll(() => run.lines, { timeout: 15_000 }).toContain("ready");
  expect(await exists(path.join(roots.userData, ".data-cleanup.json"))).toBe(true);
  run.child.stdin.end();
  expect(await run.exited).toBe(0);
  expect(await fs.readFile(path.join(roots.userData, "settings.json"), "utf8")).toBe("settings");
  expect(await exists(path.join(roots.userData, ".data-cleanup.json"))).toBe(false);
});

test("the App in cleanup mode clears its folders after commit and its parent's exit, keeping recordings", { tag: "@general" }, async () => {
  const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const run = cleanup(owner.pid!);
  try {
    await expect.poll(() => run.lines, { timeout: 15_000 }).toContain("ready");
    // Its marker is in this test's folder, so it is clearing those: anything else ends here, before commit, which cancels.
    expect(await exists(path.join(roots.userData, ".data-cleanup.json"))).toBe(true);
    run.child.stdin.write("commit\n");
    await expect.poll(() => run.lines).toContain("committed");
    expect(await fs.readFile(path.join(roots.userData, "settings.json"), "utf8")).toBe("settings");
  } finally { owner.kill(); }
  run.child.stdin.end();
  expect(await run.exited).toBe(0);
  for (const folder of [roots.userData, roots.logs, roots.caches[0]!]) expect(await exists(folder)).toBe(false);
  expect(await fs.readFile(path.join(directory, "videos", "kept.mp4"), "utf8")).toBe("recording");
});
