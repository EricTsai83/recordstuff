import { describe, expect, it, vi } from "vitest";
import { SourceResolver, type SourceResolverDeps } from "./source-resolver";
import type { RecordingSource, WindowInfo } from "../../shared/display";

const chrome = (id: number, title: string, pid = 500): WindowInfo => ({
  id, pid, title, app: { id: "com.google.Chrome", name: "Google Chrome", path: "/Applications/Google Chrome.app" },
  frame: { x: 0, y: 0, width: 800, height: 600 }, order: id,
});
const remembered: RecordingSource = { kind: "window", app: { id: "com.google.Chrome", name: "Google Chrome" }, title: "Spec" };

function setup(source: RecordingSource, windows: readonly WindowInfo[] | Error, allowed = true) {
  let current = source;
  let listed = windows;
  const logs: string[] = [];
  const deps: SourceResolverDeps = {
    source: () => current,
    saveSource: vi.fn(async (next: RecordingSource) => { current = next; }),
    listWindows: vi.fn(async () => { if (listed instanceof Error) throw listed; return listed; }),
    allowed: () => allowed,
    log: (line) => logs.push(line),
  };
  return { resolver: new SourceResolver(deps), deps, logs, list: (next: readonly WindowInfo[]) => { listed = next; } };
}

describe("SourceResolver (plan 103)", () => {
  it("passes a display through without listing windows", async () => {
    for (const source of [{ kind: "primary" }, { kind: "display", id: "2", label: "BenQ" }] as const) {
      const { resolver, deps } = setup(source, []);
      expect(await resolver.resolve()).toEqual({ kind: "display", display: source });
      expect(deps.listWindows).not.toHaveBeenCalled();
    }
  });

  it("uses the one window with the remembered app and title (D5)", async () => {
    const { resolver } = setup(remembered, [chrome(1, "Inbox"), chrome(2, "Spec"), { ...chrome(3, "Spec"), app: { id: "com.apple.Safari", name: "Safari", path: "/Applications/Safari.app" } }]);
    expect(await resolver.resolve()).toEqual({ kind: "window", window: chrome(2, "Spec") });
  });

  it("asks the picker when none matches, which a minimized window, never listed, is too (D19), or when several do", async () => {
    const none = setup(remembered, [chrome(1, "Inbox")]);
    expect(await none.resolver.resolve()).toEqual({ kind: "pick", reason: "notFound" });
    expect(none.logs).toEqual(['source: no window of Google Chrome titled "Spec"; asking']);
    expect(await setup(remembered, [chrome(1, "Spec"), chrome(2, "Spec")]).resolver.resolve()).toEqual({ kind: "pick", reason: "ambiguous" });
  });

  it("never lists windows while a session runs", async () => {
    const { resolver, deps } = setup(remembered, [chrome(2, "Spec")], false);
    expect(await resolver.resolve()).toEqual({ kind: "pick", reason: "busy" });
    expect(deps.listWindows).not.toHaveBeenCalled();
  });

  it("asks the picker when the windows cannot be listed, and logs why", async () => {
    const { resolver, logs } = setup(remembered, new Error("engine gone"));
    expect(await resolver.resolve()).toEqual({ kind: "pick", reason: "notFound" });
    expect(logs).toEqual(["source: the windows could not be listed: engine gone"]);
  });

  it("keeps the window chosen this run by its id whatever its title became, and saves its app and title", async () => {
    const { resolver, deps, list } = setup({ kind: "primary" }, []);
    await resolver.choose(chrome(7, "Spec"));
    expect(deps.saveSource).toHaveBeenCalledWith({ kind: "window", app: { id: "com.google.Chrome", name: "Google Chrome" }, title: "Spec" });
    // Another window took the title, and the chosen one's changed: the chosen one still wins.
    list([chrome(7, "Spec — edited"), chrome(8, "Spec")]);
    expect(await resolver.resolve()).toEqual({ kind: "window", window: chrome(7, "Spec — edited") });
    // Gone (closed or minimized): matched by app and title again.
    list([chrome(8, "Spec")]);
    expect(await resolver.resolve()).toEqual({ kind: "window", window: chrome(8, "Spec") });
  });

  it("forgets the window chosen this run once a display, or another app's window, is the source", async () => {
    const { resolver, deps, list } = setup({ kind: "primary" }, []);
    await resolver.choose(chrome(7, "Spec"));
    await deps.saveSource({ kind: "display", id: "2", label: "BenQ" });
    expect(await resolver.resolve()).toEqual({ kind: "display", display: { kind: "display", id: "2", label: "BenQ" } });
    await deps.saveSource({ kind: "window", app: { id: "com.google.Chrome", name: "Google Chrome" }, title: "Inbox" });
    list([chrome(7, "Spec"), chrome(9, "Inbox")]);
    expect(await resolver.resolve(), "the display in between ended it").toEqual({ kind: "window", window: chrome(9, "Inbox") });
    await resolver.choose(chrome(7, "Spec"));
    await deps.saveSource({ kind: "window", app: { id: "com.apple.Safari", name: "Safari" }, title: "Spec" });
    expect(await resolver.resolve()).toEqual({ kind: "pick", reason: "notFound" });
  });

  it("keeps the window it had when saving a new choice fails (review pass 2, F1)", async () => {
    const { resolver, deps, list } = setup({ kind: "primary" }, []);
    await resolver.choose(chrome(7, "Spec"));
    vi.mocked(deps.saveSource).mockRejectedValueOnce(new Error("disk full"));
    await expect(resolver.choose(chrome(8, "Inbox"))).rejects.toThrow("disk full");
    list([chrome(7, "Spec"), chrome(8, "Inbox")]);
    expect(await resolver.resolve()).toEqual({ kind: "window", window: chrome(7, "Spec") });
  });

  it("does not take a window whose id now belongs to another process", async () => {
    const { resolver, list } = setup({ kind: "primary" }, []);
    await resolver.choose(chrome(7, "Spec", 500));
    list([chrome(7, "Other", 900)]);
    expect(await resolver.resolve()).toEqual({ kind: "pick", reason: "notFound" });
  });

  it("names the window chosen this run while settings still name it, so two windows with one title stay apart (step 4b-2)", async () => {
    const { resolver, deps } = setup(remembered, [chrome(1, "Spec"), chrome(2, "Spec")]);
    expect(resolver.chosenWindow).toBeUndefined();
    await resolver.choose(chrome(2, "Spec"));
    expect(resolver.chosenWindow).toEqual({ id: 2, pid: 500 });
    // Another source, or another title remembered, is no longer that window.
    await deps.saveSource({ kind: "primary" });
    expect(resolver.chosenWindow).toBeUndefined();
  });

  it("remembers a window whose title is longer than settings keep, cut, and finds it again by that start (step 6, interrogate)", async () => {
    const long = "Spec — " + "x".repeat(2000);
    const { resolver, deps } = setup({ kind: "primary" }, [chrome(1, long), chrome(2, "Inbox")]);
    await resolver.choose(chrome(1, long));
    const saved = (deps.saveSource as unknown as { mock: { calls: [RecordingSource][] } }).mock.calls.at(-1)![0];
    expect(saved.kind === "window" && saved.title.length).toBe(1024);
    // A later run, with no window chosen this run, finds it by app and the cut title.
    const later = setup(saved, [chrome(7, long), chrome(8, "Inbox")]);
    expect(await later.resolver.resolve()).toEqual({ kind: "window", window: chrome(7, long) });
  });
});
