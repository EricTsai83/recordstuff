import { describe, expect, it, vi } from "vitest";
import { SourceResolver, type SourceResolverDeps } from "./source-resolver";
import type { DisplayPreference, WindowInfo } from "../../shared/display";

const chrome = (id: number, title: string, pid = 500): WindowInfo => ({
  id, pid, title, app: { id: "com.google.Chrome", name: "Google Chrome", path: "/Applications/Google Chrome.app" },
  frame: { x: 0, y: 0, width: 800, height: 600 }, order: id,
});
const benq: DisplayPreference = { kind: "display", id: "2", label: "BenQ" };

function setup(windows: readonly WindowInfo[] | Error = [], allowed = true) {
  let listed = windows;
  const logs: string[] = [];
  const watches: { id: number; gone: () => void; ended: (detail: string) => void; closed: boolean; exists: boolean | undefined }[] = [];
  const deps: SourceResolverDeps = {
    display: () => benq,
    listWindows: vi.fn(async () => { if (listed instanceof Error) throw listed; return listed; }),
    watch: vi.fn((id: number, _pid: number, gone: () => void, ended: (detail: string) => void) => {
      const watch = { id, gone, ended, closed: false, exists: true as boolean | undefined };
      watches.push(watch);
      return { close: () => { watch.closed = true; }, check: async () => { if (watch.exists === false) gone(); return watch.exists; } };
    }),
    allowed: () => allowed,
    changed: vi.fn(),
    log: (line) => logs.push(line),
  };
  return { resolver: new SourceResolver(deps), deps, logs, watches, list: (next: readonly WindowInfo[]) => { listed = next; } };
}

describe("SourceResolver (issue #53: the chosen window is followed while it exists)", () => {
  it("records the display settings keep while no window is chosen, without listing windows", async () => {
    const { resolver, deps } = setup([chrome(1, "Spec")]);
    expect(resolver.source).toEqual(benq);
    expect(resolver.chosenWindow).toBeUndefined();
    expect(await resolver.resolve()).toEqual({ kind: "display", display: benq });
    expect(deps.listWindows).not.toHaveBeenCalled();
  });

  it("follows the chosen window by its id whatever its title becomes, naming it by its latest title", async () => {
    const { resolver, deps, list } = setup();
    resolver.choose(chrome(7, "Spec"));
    expect(deps.watch).toHaveBeenCalledWith(7, 500, expect.any(Function), expect.any(Function));
    expect(resolver.source).toEqual({ kind: "window", app: { id: "com.google.Chrome", name: "Google Chrome" }, title: "Spec" });
    // Another window took the title, and the chosen one's changed (a YouTube tab playing): the chosen one is recorded.
    list([chrome(8, "Spec"), chrome(7, "Spec 🔊")]);
    expect(await resolver.resolve()).toEqual({ kind: "window", window: chrome(7, "Spec 🔊") });
    expect(resolver.source).toMatchObject({ kind: "window", title: "Spec 🔊" });
    expect(resolver.chosenWindow).toEqual({ id: 7, pid: 500 });
  });

  it("goes back to the display once the chosen window closes or its app quits, and redraws", async () => {
    const { resolver, deps, logs, watches } = setup();
    resolver.choose(chrome(7, "Spec"));
    watches[0]!.gone();
    expect(resolver.source).toEqual(benq);
    expect(await resolver.resolve()).toEqual({ kind: "display", display: benq });
    expect(deps.changed).toHaveBeenCalledOnce();
    expect(logs).toContain("source: Google Chrome's window forgotten (it closed or its app quit); recordings go back to the display");
  });

  it("still hears the close of a window a start found, whose listing replaced what was chosen (review S1)", async () => {
    const { resolver, deps, watches, list } = setup();
    resolver.choose(chrome(7, "Spec"));
    list([chrome(7, "Spec")]);
    expect(await resolver.resolve()).toMatchObject({ kind: "window" });
    watches[0]!.gone();
    expect(resolver.chosenWindow).toBeUndefined();
    expect(deps.changed).toHaveBeenCalledOnce();
  });

  it("records the display, not the picker, when a start comes right after the window closed, before its watch told (review S2)", async () => {
    const { resolver, deps, watches } = setup([chrome(8, "Inbox")]);
    resolver.choose(chrome(7, "Spec"));
    watches[0]!.exists = false;
    expect(await resolver.resolve()).toEqual({ kind: "display", display: benq });
    expect(resolver.chosenWindow).toBeUndefined();
    expect(deps.changed).toHaveBeenCalled();
  });

  it("forgets the window, and stops following it, once a display is chosen; nothing more is said after", () => {
    const { resolver, deps, watches } = setup();
    expect(resolver.forget("a display was chosen")).toBe(false);
    resolver.choose(chrome(7, "Spec"));
    expect(resolver.forget("a display was chosen")).toBe(true);
    expect(watches[0]!.closed).toBe(true);
    expect(resolver.source).toEqual(benq);
    watches[0]!.gone();
    expect(deps.changed).not.toHaveBeenCalled();
  });

  it("follows only the window chosen last", () => {
    const { resolver, deps, watches } = setup();
    resolver.choose(chrome(7, "Spec"));
    resolver.choose(chrome(9, "Inbox"));
    expect(watches.map((watch) => [watch.id, watch.closed])).toEqual([[7, true], [9, false]]);
    // The first window's watch, ended, says nothing.
    watches[0]!.gone();
    expect(resolver.chosenWindow).toEqual({ id: 9, pid: 500 });
    expect(deps.changed).not.toHaveBeenCalled();
  });

  it("follows the window again once when its watch ends, then keeps it unfollowed, saying why (review S4)", () => {
    const { resolver, logs, watches } = setup();
    resolver.choose(chrome(7, "Spec"));
    watches[0]!.ended("it exited with 1");
    expect(watches.map((watch) => watch.id)).toEqual([7, 7]);
    expect(logs).toContain("source: following the chosen window again: it exited with 1");
    watches[1]!.ended("it exited with 1");
    expect(watches).toHaveLength(2);
    expect(resolver.chosenWindow).toEqual({ id: 7, pid: 500 });
    expect(logs).toContain("source: the chosen window is no longer followed: it exited with 1");
  });

  it("asks the picker when the chosen window is not on screen (minimized or on another Space, D19)", async () => {
    const { resolver, logs } = setup([chrome(8, "Spec")]);
    resolver.choose(chrome(7, "Spec"));
    expect(await resolver.resolve()).toEqual({ kind: "pick", reason: "notFound" });
    expect(logs).toContain("source: the chosen window of Google Chrome is not on screen; asking");
    // Still chosen: it may come back on screen.
    expect(resolver.chosenWindow).toEqual({ id: 7, pid: 500 });
  });

  it("answers for what is chosen once the windows are listed, should that change meanwhile", async () => {
    const { resolver } = setup([chrome(7, "Spec")]);
    resolver.choose(chrome(7, "Spec"));
    const resolving = resolver.resolve();
    resolver.forget("a display was chosen");
    expect(await resolving).toEqual({ kind: "display", display: benq });
  });

  it("never lists windows while a session runs, and asks the picker when they cannot be listed", async () => {
    const busy = setup([chrome(7, "Spec")], false);
    busy.resolver.choose(chrome(7, "Spec"));
    expect(await busy.resolver.resolve()).toEqual({ kind: "pick", reason: "busy" });
    expect(busy.deps.listWindows).not.toHaveBeenCalled();
    const failing = setup(new Error("engine gone"));
    failing.resolver.choose(chrome(7, "Spec"));
    expect(await failing.resolver.resolve()).toEqual({ kind: "pick", reason: "notFound" });
    expect(failing.logs).toContain("source: the windows could not be listed: engine gone");
  });

  it("says which chosen window closed until another source is chosen, so the picker can say recordings went back (issue #53)", async () => {
    const { resolver, watches, list } = setup();
    resolver.choose(chrome(7, "Spec"));
    expect(resolver.closedWindow).toBeUndefined();
    watches[0]!.gone();
    expect(resolver.closedWindow).toEqual({ app: "Google Chrome", title: "Spec" });
    // A display chosen clears it, though no window was chosen any more.
    expect(resolver.forget("a display was chosen")).toBe(false);
    expect(resolver.closedWindow).toBeUndefined();
    // Found closed at a start: the same.
    resolver.choose(chrome(8, "Docs"));
    list([]);
    watches[1]!.exists = false;
    expect(await resolver.resolve()).toEqual({ kind: "display", display: benq });
    expect(resolver.closedWindow).toEqual({ app: "Google Chrome", title: "Docs" });
    // Choosing another window clears it too.
    resolver.choose(chrome(9, "Mail"));
    expect(resolver.closedWindow).toBeUndefined();
    // Forgotten because a display was chosen: nothing closed.
    resolver.forget("a display was chosen");
    expect(resolver.closedWindow).toBeUndefined();
  });
});
