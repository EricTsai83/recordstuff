/**
 * `pnpm setup:worktree`: makes a new git worktree ready to work in (AGENTS.md, "Worktrees"). Installs the dependencies
 * from the lockfile as it is (a stale lockfile fails rather than being rewritten) and seeds the worktree's own native
 * engine Cargo output with a copy-on-write clone of the main checkout's (scripts/lib/runner/worktree-setup.mts). Run
 * again, it does the same; while another setup of this worktree runs, it waits for that one and reports its outcome.
 * t3.json runs it when T3 Code creates a worktree; any other agent or person runs it by hand.
 */
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquire, electronMissing, finish, mainCheckoutOf, processStart, seedCargoTarget, setupState } from "./lib/runner/worktree-setup.mts";

const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8" }).trim();
const worktree = git("rev-parse", "--show-toplevel");
const main = mainCheckoutOf(git("rev-parse", "--path-format=absolute", "--git-common-dir"));

const taken = acquire(worktree, { pid: process.pid, started: processStart(process.pid) ?? "", at: Date.now() });
if (!taken.owned) {
  console.log(`setup:worktree: another setup (pid ${taken.owner.pid}) is running here; waiting for it`);
  let state = setupState(worktree);
  while (state.kind === "running") { await delay(2000); state = setupState(worktree); }
  console.log(`setup:worktree: it ended: ${state.kind === "failed" ? `failed: ${state.reason}` : state.kind}`);
  process.exit(state.kind === "done" ? 0 : 1);
}

const fail = (reason: string): never => {
  finish(worktree, "failed", reason);
  console.error(`setup:worktree: failed: ${reason}`);
  process.exit(1);
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => fail(`interrupted by ${signal}`));

const install = spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: worktree, stdio: "inherit", shell: process.platform === "win32" });
if (install.status !== 0) fail(`pnpm install --frozen-lockfile exited ${install.status ?? install.signal}`);
if (electronMissing(worktree)) {
  console.log("setup:worktree: Electron's binary is missing; downloading it");
  const electron = spawnSync(process.execPath, [path.join(worktree, "node_modules", "electron", "install.js")], { cwd: worktree, stdio: "inherit" });
  if (electron.status !== 0 || electronMissing(worktree)) fail(`Electron's install.js exited ${electron.status ?? electron.signal}`);
}
try {
  const began = Date.now();
  const seed = seedCargoTarget(worktree, main);
  const said = { "main checkout": "the main checkout's own", "kept own": "kept this worktree's own",
    cloned: `cloned from ${main} in ${((Date.now() - began) / 1000).toFixed(1)} s`,
    "none to clone": "the main checkout has none yet; the first build compiles it",
    "not cloned": "no copy-on-write clone here; the first build compiles it" }[seed];
  console.log(`setup:worktree: Cargo output: ${said}`);
} catch (cause) {
  fail(`seeding the Cargo output: ${cause instanceof Error ? cause.message : String(cause)}`);
}
finish(worktree, "done", new Date().toISOString());
console.log("setup:worktree: ready");
