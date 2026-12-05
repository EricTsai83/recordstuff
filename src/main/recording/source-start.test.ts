import { describe, expect, it, vi } from "vitest";
import { SourceStart, type SourceStartDeps } from "./source-start";
import type { DisplayPreference, WindowInfo } from "../../shared/display";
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

function setup(options: { displaySource?: boolean } = {}) {
  let idle = true;
  const resolving = deferred<ResolvedSource>();
  const picking = deferred<PickResult>();
  const logs: string[] = [];
  const deps = {
    displaySource: () => options.displaySource ?? false,
    resolve: vi.fn(() => resolving.promise),
    chooseDisplay: vi.fn((_display: DisplayPreference) => {}),
    offerSources: vi.fn((_entry: string) => {}),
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
    const { starts, deps } = setup({ displaySource: true });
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

  it("opens picking when the chosen window is not on screen, and starts the window picked (D2, D19)", async () => {
    const { starts, deps, resolving, picking } = setup();
    starts.start("menu");
    resolving.resolve({ kind: "pick", reason: "notFound" });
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
    const { starts, deps, picking } = setup({ displaySource: true });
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

  it("a screen the menus list becomes the source and starts at once, editable when chosen under Start editable recording ▸ (issue #53)", () => {
    const builtIn: DisplayPreference = { kind: "display", id: "1", label: "Built-in Display" };
    const { starts, deps } = setup({ displaySource: true });
    starts.recordDisplay(builtIn);
    expect(deps.chooseDisplay).toHaveBeenCalledWith(builtIn);
    // A display needing nothing found starts at once.
    expect(deps.begin).toHaveBeenCalledWith("menu", undefined);
    starts.recordDisplay(builtIn, "editable");
    expect(deps.begin).toHaveBeenLastCalledWith("editable", undefined);
    const busy = setup();
    busy.setIdle(false);
    busy.starts.recordDisplay(builtIn);
    expect(busy.deps.chooseDisplay).not.toHaveBeenCalled();
  });

  it("asks the resolver for a screen the menus chose once, so one unplugged meanwhile is told as lost (council round 2)", async () => {
    const builtIn: DisplayPreference = { kind: "display", id: "1", label: "Built-in Display" };
    const { starts, deps, resolving } = setup();
    starts.recordDisplay(builtIn);
    expect(deps.resolve).toHaveBeenCalledOnce();
    resolving.resolve({ kind: "choose" });
    await flush();
    expect(deps.begin).not.toHaveBeenCalled();
    expect(deps.offerSources).toHaveBeenCalledWith("menu");
  });

  it("keeps a left click set to record apart from the shortcut: it cancels picking too, and is the entry the sources are offered for (council round 4)", async () => {
    const offered = setup();
    offered.starts.start("click");
    offered.resolving.resolve({ kind: "choose" });
    await flush();
    expect(offered.deps.offerSources).toHaveBeenCalledWith("click");
    const picking = setup();
    picking.starts.pickWindow();
    await flush();
    picking.starts.start("click");
    expect(picking.deps.cancelPick).toHaveBeenCalledOnce();
  });

  it("offers the sources when nothing is chosen, naming the entry, and starts nothing (issue #53)", async () => {
    const { starts, deps, resolving } = setup();
    starts.start("toggle");
    resolving.resolve({ kind: "choose" });
    await flush();
    expect(deps.offerSources).toHaveBeenCalledWith("toggle");
    expect(deps.begin).not.toHaveBeenCalled();
    expect(deps.pick).not.toHaveBeenCalled();
    expect(starts.busy).toBe(false);
  });

  it("tells picking why it opened when the chosen window is not on screen, and nothing when asked for", async () => {
    const { starts, deps, resolving, picking } = setup();
    starts.start("menu");
    resolving.resolve({ kind: "pick", reason: "notFound" });
    await flush();
    expect(deps.pick).toHaveBeenCalledWith("notFound");
    picking.resolve({ kind: "cancelled", reason: "esc" });
    await flush();
    starts.pickWindow("editable");
    expect(deps.pick).toHaveBeenLastCalledWith(undefined);
  });
});
