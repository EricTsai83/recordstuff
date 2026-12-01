import { describe, expect, it, vi } from "vitest";
import { SourceStart, type SourceStartDeps } from "./source-start";
import type { WindowInfo } from "../../shared/display";
import type { ResolvedSource } from "./source-resolver";
import type { PickResult } from "./window-picker";

const window = (id: number): WindowInfo => ({
  id, pid: 500, title: "Spec", app: { id: "com.google.Chrome", name: "Google Chrome", path: "/Applications/Google Chrome.app" },
  frame: { x: 0, y: 0, width: 800, height: 600 }, order: id,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(options: { windowSource?: boolean } = {}) {
  let idle = true;
  const resolving = deferred<ResolvedSource>();
  const picking = deferred<PickResult>();
  const logs: string[] = [];
  const deps = {
    windowSource: () => options.windowSource ?? true,
    resolve: vi.fn(() => resolving.promise),
    pick: vi.fn(() => picking.promise),
    cancelPick: vi.fn(() => picking.resolve({ kind: "cancelled", reason: "shortcut" })),
    idle: () => idle,
    begin: vi.fn((_entry: string, _window: WindowInfo | undefined) => true),
    log: (line: string) => logs.push(line),
  } satisfies SourceStartDeps;
  const starts = new SourceStart(deps);
  return { starts, deps, logs, resolving, picking, setIdle: (next: boolean) => { idle = next; } };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("SourceStart (plan 103, step 4)", () => {
  it("starts a display at once, without listing or picking", () => {
    const { starts, deps } = setup({ windowSource: false });
    starts.start("toggle");
    expect(deps.begin).toHaveBeenCalledWith("toggle", undefined);
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(starts.busy).toBe(false);
  });

  it("starts the window the resolver found, keeping the entry it came from", async () => {
    const { starts, deps, resolving } = setup();
    starts.start("editable");
    expect(deps.begin).not.toHaveBeenCalled();
    resolving.resolve({ kind: "window", window: window(7) });
    await flush();
    expect(deps.begin).toHaveBeenCalledWith("editable", window(7));
    expect(deps.pick).not.toHaveBeenCalled();
    expect(starts.busy).toBe(false);
  });

  it.each(["notFound", "ambiguous"] as const)("opens picking when the window is %s, and starts the window picked (D2, D5)", async (reason) => {
    const { starts, deps, resolving, picking } = setup();
    starts.start("menu");
    resolving.resolve({ kind: "pick", reason });
    await flush();
    expect(deps.pick).toHaveBeenCalledOnce();
    picking.resolve({ kind: "picked", window: window(3) });
    await flush();
    expect(deps.begin).toHaveBeenCalledWith("menu", window(3));
  });

  it("starts the display when settings changed to one while the window was being found", async () => {
    const { starts, deps, resolving } = setup();
    starts.start("menu");
    resolving.resolve({ kind: "display", display: { kind: "primary" } });
    await flush();
    expect(deps.begin).toHaveBeenCalledWith("menu", undefined);
  });

  it("starts nothing when picking is cancelled, or when a session runs", async () => {
    for (const ending of ["cancelled", "busy"] as const) {
      const { starts, deps, resolving, picking, logs } = setup();
      starts.start("toggle");
      resolving.resolve(ending === "busy" ? { kind: "pick", reason: "busy" } : { kind: "pick", reason: "notFound" });
      await flush();
      picking.resolve({ kind: "cancelled", reason: "esc" });
      await flush();
      expect(deps.begin).not.toHaveBeenCalled();
      expect(starts.busy).toBe(false);
      expect(logs.at(-1)).toMatch(ending === "busy" ? /a session runs/ : /picking ended \(esc\)/);
    }
  });

  it("Record another window… picks first, whatever settings keep", async () => {
    const { starts, deps, picking } = setup({ windowSource: false });
    starts.pickWindow();
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(deps.pick).toHaveBeenCalledOnce();
    picking.resolve({ kind: "picked", window: window(9) });
    await flush();
    expect(deps.begin).toHaveBeenCalledWith("menu", window(9));
  });

  it("lets the shortcut cancel picking, and ignores every other start while a window is found or picked", async () => {
    const { starts, deps, resolving, logs } = setup();
    starts.start("menu");
    starts.start("toggle");
    expect(deps.cancelPick).not.toHaveBeenCalled();
    expect(logs).toContainEqual("source: toggle start ignored while finding the window");
    resolving.resolve({ kind: "pick", reason: "notFound" });
    await flush();
    starts.pickWindow();
    starts.start("menu");
    expect(deps.pick).toHaveBeenCalledOnce();
    starts.start("toggle");
    expect(deps.cancelPick).toHaveBeenCalledOnce();
    await flush();
    expect(deps.begin).not.toHaveBeenCalled();
    expect(starts.busy).toBe(false);
  });

  it("starts nothing found once the recorder has left idle, and nothing at all when not idle", async () => {
    const { starts, deps, resolving, setIdle, logs } = setup();
    starts.start("menu");
    setIdle(false);
    resolving.resolve({ kind: "window", window: window(1) });
    await flush();
    expect(deps.begin).not.toHaveBeenCalled();
    expect(logs).toContainEqual("source: menu start dropped: no longer idle");
    starts.start("toggle");
    expect(deps.resolve).toHaveBeenCalledOnce();
    expect(logs.at(-1)).toBe("source: toggle start ignored: not idle");
  });

  it("is free again after a resolver that throws", async () => {
    const { starts, deps, logs } = setup();
    deps.resolve.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    starts.start("menu");
    await flush();
    expect(logs.at(-1)).toBe("source: menu start failed: boom");
    expect(starts.busy).toBe(false);
  });

  it("Record screen holds every other start off through its save, and starts the display only once saved (review pass 2)", async () => {
    const { starts, deps } = setup();
    const saving = deferred<boolean>();
    starts.recordDisplay(() => saving.promise);
    expect(starts.busy).toBe(true);
    starts.start("toggle");
    starts.pickWindow();
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(deps.pick).not.toHaveBeenCalled();
    saving.resolve(true);
    await flush();
    expect(deps.begin).toHaveBeenCalledWith("menu", undefined);
    expect(starts.busy).toBe(false);
    const refused = setup();
    refused.starts.recordDisplay(async () => false);
    await flush();
    expect(refused.deps.begin).not.toHaveBeenCalled();
    expect(refused.starts.busy).toBe(false);
  });
});
