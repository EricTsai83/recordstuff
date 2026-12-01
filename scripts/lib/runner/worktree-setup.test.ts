import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CARGO_TARGET, MARKER_DIR, STALE_AFTER_MS, acquire, electronMissing, finish, mainCheckoutOf, ownerAlive, seedCargoTarget, setupState, type Owner } from "./worktree-setup.mts";

let dir: string | undefined;
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = undefined; });
const temp = (): { main: string; worktree: string } => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-setup-"));
  dir = root;
  const main = path.join(root, "recordstuff"), worktree = path.join(root, "recordstuff-task");
  fs.mkdirSync(main); fs.mkdirSync(worktree);
  return { main, worktree };
};
const copy = (from: string, to: string): boolean => { fs.cpSync(from, to, { recursive: true }); return true; };
const owner = (pid: number, at = Date.now()): Owner => ({ pid, started: `start-${pid}`, at });

describe("worktree setup (2026-12-01)", () => {
  it("finds the main checkout from Git's common directory", () => {
    expect(mainCheckoutOf(path.join("/Users", "x", "recordstuff", ".git"))).toBe(path.resolve("/Users", "x", "recordstuff"));
  });

  it("gives a new worktree its own Cargo output, cloned from the main checkout's, sharing no folder with it", () => {
    const { main, worktree } = temp();
    fs.mkdirSync(path.join(main, CARGO_TARGET), { recursive: true });
    fs.writeFileSync(path.join(main, CARGO_TARGET, "built"), "x");
    expect(seedCargoTarget(worktree, main, copy)).toBe("cloned");
    const own = path.join(worktree, CARGO_TARGET);
    expect(fs.lstatSync(own).isSymbolicLink()).toBe(false);
    fs.writeFileSync(path.join(own, "built"), "changed in the worktree");
    expect(fs.readFileSync(path.join(main, CARGO_TARGET, "built"), "utf8")).toBe("x");
  });

  it("keeps a worktree's own Cargo output, leaves the main checkout alone, and builds from nothing when there is nothing to clone or no clone", () => {
    const { main, worktree } = temp();
    expect(seedCargoTarget(worktree, main, copy)).toBe("none to clone");
    fs.mkdirSync(path.join(main, CARGO_TARGET), { recursive: true });
    expect(seedCargoTarget(worktree, main, () => false)).toBe("not cloned");
    expect(fs.existsSync(path.join(worktree, CARGO_TARGET))).toBe(false);
    fs.mkdirSync(path.join(worktree, CARGO_TARGET), { recursive: true });
    fs.writeFileSync(path.join(worktree, CARGO_TARGET, "mine"), "x");
    expect(seedCargoTarget(worktree, main, copy)).toBe("kept own");
    expect(fs.existsSync(path.join(worktree, CARGO_TARGET, "mine"))).toBe(true);
    expect(seedCargoTarget(main, main, copy)).toBe("main checkout");
  });

  it("lets one of two setups own the markers and makes the other wait (review pass 1, F2)", () => {
    const { worktree } = temp();
    const alive = () => true;
    expect(acquire(worktree, owner(1), alive)).toEqual({ owned: true });
    expect(acquire(worktree, owner(2), alive)).toEqual({ owned: false, owner: owner(1, expect.any(Number) as unknown as number) });
    expect(setupState(worktree, alive)).toMatchObject({ kind: "running", owner: { pid: 1 } });
  });

  it("writes the outcome before letting go, so a reader never sees neither (review pass 1, F3)", () => {
    const { worktree } = temp();
    acquire(worktree, owner(1), () => true);
    finish(worktree, "done", "2026-12-01T00:00:00.000Z");
    expect(setupState(worktree, () => true)).toEqual({ kind: "done" });
    expect(fs.readdirSync(path.join(worktree, MARKER_DIR))).toEqual(["done"]);
    // The next owner clears the old outcome only once it owns.
    acquire(worktree, owner(2), () => true);
    finish(worktree, "failed", "pnpm install --frozen-lockfile exited 1");
    expect(setupState(worktree, () => true)).toEqual({ kind: "failed", reason: "pnpm install --frozen-lockfile exited 1" });
  });

  it("takes over from a dead owner", () => {
    const { worktree } = temp();
    acquire(worktree, owner(1), () => true);
    expect(acquire(worktree, owner(2), (o) => o.pid !== 1)).toEqual({ owned: true });
    expect(setupState(worktree, () => true)).toMatchObject({ kind: "running", owner: { pid: 2 } });
  });

  it("never leaves a half-written running, and cleans up its own owner record (review pass 2, F1)", () => {
    const { worktree } = temp();
    acquire(worktree, owner(1), () => true);
    expect(JSON.parse(fs.readFileSync(path.join(worktree, MARKER_DIR, "running"), "utf8"))).toMatchObject({ pid: 1 });
    expect(fs.readdirSync(path.join(worktree, MARKER_DIR))).toEqual(["running"]);
  });

  it("does not remove a new owner's marker on the strength of an old observation (review pass 2, F2)", () => {
    const { worktree } = temp();
    acquire(worktree, owner(1), () => true);
    // pid 1 died; pid 2 reclaimed and owns; pid 3, which saw pid 1 dead, must find pid 2 alive and wait.
    expect(acquire(worktree, owner(2), (o) => o.pid !== 1)).toEqual({ owned: true });
    expect(acquire(worktree, owner(3), (o) => o.pid !== 1)).toMatchObject({ owned: false, owner: { pid: 2 } });
    // A reclaim lock held by another reclaimer makes this attempt leave the marker alone.
    fs.mkdirSync(path.join(worktree, MARKER_DIR, "reclaim"));
    expect(() => acquire(worktree, owner(4), () => false)).toThrow("could not take");
    expect(setupState(worktree, () => true)).toMatchObject({ kind: "running", owner: { pid: 2 } });
  });

  it("does not take a reused pid, or an owner older than the bound, for the live owner (review pass 1, F4)", () => {
    const now = Date.now();
    expect(ownerAlive(owner(7, now), now, () => "start-7")).toBe(true);
    expect(ownerAlive(owner(7, now), now, () => "another process's start")).toBe(false);
    expect(ownerAlive(owner(7, now), now, () => undefined)).toBe(false);
    expect(ownerAlive(owner(7, now - STALE_AFTER_MS - 1), now, () => "start-7")).toBe(false);
    // Where the start time is unknown (Windows), the pid alone, still bounded.
    expect(ownerAlive({ pid: 7, started: "", at: now }, now, () => undefined, () => true)).toBe(true);
  });
});

describe("electronMissing (2026-12-01)", () => {
  it("is true only for an Electron package without its binary", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "electron-missing-"));
    try {
      expect(electronMissing(root), "no Electron at all is not a missing binary").toBe(false);
      fs.mkdirSync(path.join(root, "node_modules", "electron"), { recursive: true });
      fs.writeFileSync(path.join(root, "node_modules", "electron", "install.js"), "");
      expect(electronMissing(root)).toBe(true);
      fs.mkdirSync(path.join(root, "node_modules", "electron", "dist"));
      expect(electronMissing(root)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
