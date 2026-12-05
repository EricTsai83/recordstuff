import { describe, expect, it, vi } from "vitest";
import { SourceResolver, type SourceResolverDeps } from "./source-resolver";
import type { DisplayPreference, WindowInfo } from "../../shared/display";

const chrome = (id: number, title: string, pid = 500): WindowInfo => ({
  id, pid, title, app: { id: "com.google.Chrome", name: "Google Chrome", path: "/Applications/Google Chrome.app" },
  frame: { x: 0, y: 0, width: 800, height: 600 }, order: id,
});
const benq: DisplayPreference = { kind: "display", id: "2", label: "BenQ" };
const builtIn: DisplayPreference = { kind: "display", id: "1", label: "Built-in Display" };

function setup(windows: readonly WindowInfo[] | Error = [], options: { allowed?: boolean; returns?: boolean } = {}) {
  let listed = windows;
  let returns = options.returns ?? true;
  const connected = new Set(["1", "2"]);
  const logs: string[] = [];
  const watches: { id: number; gone: () => void; ended: (detail: string) => void; closed: boolean; exists: boolean | undefined }[] = [];
  const deps: SourceResolverDeps = {
    display: () => benq,
    returnsToDefault: () => returns,
    connected: (display) => display.kind === "primary" || connected.has(display.id),
    listWindows: vi.fn(async () => { if (listed instanceof Error) throw listed; return listed; }),
    watch: vi.fn((id: number, _pid: number, gone: () => void, ended: (detail: string) => void) => {
      const watch = { id, gone, ended, closed: false, exists: true as boolean | undefined };
      watches.push(watch);
      return { close: () => { watch.closed = true; }, check: async () => { if (watch.exists === false) gone(); return watch.exists; } };
    }),
    allowed: () => options.allowed ?? true,
    changed: vi.fn(),
    log: (line) => logs.push(line),
  };
  return {
    resolver: new SourceResolver(deps), deps, logs, watches,
    list: (next: readonly WindowInfo[]) => { listed = next; },
    setReturns: (value: boolean) => { returns = value; },
    disconnect: (id: string) => { connected.delete(id); },
  };
}

/** A recording of what is chosen, from its start to its stop, as the recorder tells it. */
function record(resolver: SourceResolver, session = "s1"): void {
  resolver.started();
  resolver.recorder({ type: "state", from: "idle", to: "starting", session });
  resolver.recorder({ type: "state", from: "starting", to: "recording", session });
  resolver.recorder({ type: "state", from: "recording", to: "stopping", session });
  resolver.recorder({ type: "state", from: "stopping", to: "idle" });
}

describe("SourceResolver (issue #53: the default screen, and a source chosen for one recording)", () => {
  it("records the default screen while nothing is chosen, without listing windows", async () => {
    const { resolver, deps } = setup([chrome(1, "Spec")]);
    expect(resolver.source).toEqual(benq);
    expect(resolver.chosen).toBe(false);
    expect(await resolver.resolve()).toEqual({ kind: "display", display: benq });
    expect(deps.listWindows).not.toHaveBeenCalled();
  });

  it("with the setting off, records nothing until a source is chosen, and nothing again after its recording", async () => {
    const { resolver } = setup([chrome(7, "Spec")], { returns: false });
    expect(resolver.source).toBeUndefined();
    expect(await resolver.resolve()).toEqual({ kind: "choose" });
    resolver.chooseDisplay(benq);
    expect(resolver.source).toEqual(benq);
    expect(resolver.chosen).toBe(true);
    record(resolver);
    expect(resolver.source).toBeUndefined();
    expect(await resolver.resolve()).toEqual({ kind: "choose" });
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

  it("ends the choice as its recording stops, not when it is saved, and redraws (a quick restart never reuses it)", () => {
    const { resolver, deps, watches, logs } = setup();
    resolver.choose(chrome(7, "Spec"));
    resolver.started();
    resolver.recorder({ type: "state", from: "starting", to: "recording", session: "s1" });
    expect(resolver.chosen).toBe(true);
    resolver.recorder({ type: "state", from: "recording", to: "stopping", session: "s1" });
    expect(resolver.chosen).toBe(false);
    expect(resolver.source).toEqual(benq);
    expect(watches[0]!.closed).toBe(true);
    expect(deps.changed).toHaveBeenCalledOnce();
    expect(logs).toContain("source: Google Chrome's window recorded once; recordings go back to the default screen");
    resolver.recorder({ type: "saved", session: "s1" });
    expect(resolver.source).toEqual(benq);
  });

  it("keeps the choice through a countdown cancelled or a start that failed", () => {
    const { resolver } = setup();
    resolver.chooseDisplay(builtIn);
    resolver.started();
    resolver.recorder({ type: "state", from: "idle", to: "countdown", session: "s1" });
    resolver.recorder({ type: "state", from: "countdown", to: "idle" });
    // A start that failed before recording: its session failed, but nothing was stopped.
    resolver.recorder({ type: "failed", session: "s1" });
    expect(resolver.source).toEqual(builtIn);
    expect(resolver.display).toEqual(builtIn);
  });

  it("brings the choice back when its save fails, unless something was chosen or started since (round 4)", () => {
    const failed = setup();
    failed.resolver.choose(chrome(7, "Spec"));
    record(failed.resolver);
    failed.resolver.recorder({ type: "failed", session: "s1" });
    expect(failed.resolver.chosenWindow).toEqual({ id: 7, pid: 500 });
    // Followed again.
    expect(failed.watches.map((watch) => [watch.id, watch.closed])).toEqual([[7, true], [7, false]]);

    const chose = setup();
    chose.resolver.choose(chrome(7, "Spec"));
    record(chose.resolver);
    chose.resolver.chooseDisplay(builtIn);
    chose.resolver.recorder({ type: "failed", session: "s1" });
    expect(chose.resolver.source).toEqual(builtIn);

    // A start of the default screen meanwhile is a newer intent, though nothing was chosen.
    const started = setup();
    started.resolver.choose(chrome(7, "Spec"));
    record(started.resolver);
    started.resolver.started();
    started.resolver.recorder({ type: "failed", session: "s1" });
    expect(started.resolver.source).toEqual(benq);

    // Saved: nothing comes back on a later failure.
    const saved = setup();
    saved.resolver.choose(chrome(7, "Spec"));
    record(saved.resolver);
    saved.resolver.recorder({ type: "saved", session: "s1" });
    saved.resolver.recorder({ type: "failed", session: "s1" });
    expect(saved.resolver.source).toEqual(benq);
  });

  it("settles each stopped recording's choice by its own session, whichever save ends first (council round 1)", () => {
    // A stopped, then B stopped while A still saves; A fails: B's choice must not come back.
    const first = setup();
    first.resolver.choose(chrome(7, "A"));
    record(first.resolver, "a");
    first.resolver.choose(chrome(9, "B"));
    record(first.resolver, "b");
    first.resolver.recorder({ type: "failed", session: "a" });
    expect(first.resolver.chosen, "A's failure is older than B's start").toBe(false);
    // B then fails: its own choice comes back.
    first.resolver.recorder({ type: "failed", session: "b" });
    expect(first.resolver.chosenWindow).toEqual({ id: 9, pid: 500 });

    // A saves after B stopped: B's later failure still brings B back.
    const second = setup();
    second.resolver.choose(chrome(7, "A"));
    record(second.resolver, "a");
    second.resolver.choose(chrome(9, "B"));
    record(second.resolver, "b");
    second.resolver.recorder({ type: "saved", session: "a" });
    second.resolver.recorder({ type: "failed", session: "b" });
    expect(second.resolver.chosenWindow).toEqual({ id: 9, pid: 500 });
  });

  it("brings the choice back when a stopped recording ends with nothing written (council round 1)", () => {
    const { resolver } = setup();
    resolver.chooseDisplay(builtIn);
    record(resolver);
    expect(resolver.chosen).toBe(false);
    resolver.recorder({ type: "cancelled", session: "s1" });
    expect(resolver.source).toEqual(builtIn);
  });

  it("brings a screen back as lost when it disconnected while its recording was saving (council round 1)", () => {
    const { resolver, disconnect } = setup();
    resolver.chooseDisplay(builtIn);
    record(resolver);
    disconnect("1");
    resolver.recorder({ type: "failed", session: "s1" });
    expect(resolver.source).toBeUndefined();
    expect(resolver.lost).toEqual({ kind: "display", label: "Built-in Display" });
  });

  it("ends a screen choice that is the default once the setting is turned on, the primary display named either way (council round 2)", () => {
    const off = setup([], { returns: false });
    off.resolver.chooseDisplay(benq);
    off.setReturns(true);
    off.resolver.settingChanged();
    expect(off.resolver.chosen).toBe(false);
    expect(off.resolver.source).toEqual(benq);
    // Another screen stays chosen.
    const other = setup([], { returns: false });
    other.resolver.chooseDisplay(builtIn);
    other.setReturns(true);
    other.resolver.settingChanged();
    expect(other.resolver.source).toEqual(builtIn);
  });

  it("lets a default screen saved slowly end only a choice made before it was asked (council round 1)", () => {
    const { resolver } = setup();
    const since = resolver.intents;
    resolver.choose(chrome(7, "Spec"));
    expect(resolver.useDefault("the default screen was chosen", since)).toBe(false);
    expect(resolver.chosenWindow).toEqual({ id: 7, pid: 500 });
    expect(resolver.useDefault("the default screen was chosen", resolver.intents)).toBe(true);
    expect(resolver.chosen).toBe(false);
  });

  it("records nothing once the chosen window closes before its recording: a source must be chosen (round 4)", async () => {
    const { resolver, deps, logs, watches } = setup();
    resolver.choose(chrome(7, "Spec"));
    watches[0]!.gone();
    expect(resolver.source).toBeUndefined();
    expect(resolver.lost).toEqual({ kind: "window", app: "Google Chrome", title: "Spec", id: 7, pid: 500 });
    expect(await resolver.resolve()).toEqual({ kind: "choose" });
    expect(deps.changed).toHaveBeenCalledOnce();
    expect(logs).toContain("source: Google Chrome's window lost (it closed or its app quit); nothing is chosen until a source is");
    // Choosing anything acknowledges it, the default screen included.
    expect(resolver.useDefault("the default screen was chosen")).toBe(true);
    expect(resolver.lost).toBeUndefined();
    expect(resolver.source).toEqual(benq);
  });

  it("keeps a lost source's warning whichever way the setting is turned (round 6)", () => {
    const { resolver, watches, setReturns } = setup();
    resolver.choose(chrome(7, "Spec"));
    watches[0]!.gone();
    setReturns(false);
    expect(resolver.lost).toBeDefined();
    setReturns(true);
    expect(resolver.lost).toBeDefined();
    expect(resolver.source).toBeUndefined();
  });

  it("asks for a source, not the picker, when a start comes right after the window closed, before its watch told", async () => {
    const { resolver, deps, watches } = setup([chrome(8, "Inbox")]);
    resolver.choose(chrome(7, "Spec"));
    watches[0]!.exists = false;
    expect(await resolver.resolve()).toEqual({ kind: "choose" });
    expect(resolver.chosenWindow).toBeUndefined();
    expect(deps.changed).toHaveBeenCalled();
  });

  it("leaves a window that closes while it is recorded to the recording: its stop ends the choice, nothing is lost", () => {
    const { resolver, watches } = setup();
    resolver.choose(chrome(7, "Spec"));
    resolver.started();
    resolver.recorder({ type: "state", from: "starting", to: "recording", session: "s1" });
    watches[0]!.gone();
    expect(resolver.lost).toBeUndefined();
    resolver.recorder({ type: "state", from: "recording", to: "stopping", session: "s1" });
    expect(resolver.source).toEqual(benq);
  });

  it("tells a window that closed during its recording as lost when that recording ends without a stop (council round 4)", () => {
    const failed = setup();
    failed.resolver.choose(chrome(7, "Spec"));
    failed.resolver.started();
    failed.resolver.recorder({ type: "state", from: "starting", to: "recording", session: "s1" });
    failed.watches[0]!.gone();
    failed.resolver.recorder({ type: "state", from: "recording", to: "idle" });
    expect(failed.resolver.lost).toMatchObject({ kind: "window", title: "Spec" });

    // The same when the failure leaves capture waiting for permission.
    const refused = setup();
    refused.resolver.choose(chrome(7, "Spec"));
    refused.resolver.started();
    refused.resolver.recorder({ type: "state", from: "starting", to: "recording", session: "s1" });
    refused.watches[0]!.gone();
    refused.resolver.recorder({ type: "state", from: "recording", to: "needsPermission" });
    expect(refused.resolver.lost).toMatchObject({ kind: "window", title: "Spec" });

    // Stopped, then its save failed: not brought back, but told as lost.
    const unsaved = setup();
    unsaved.resolver.choose(chrome(7, "Spec"));
    unsaved.resolver.started();
    unsaved.resolver.recorder({ type: "state", from: "starting", to: "recording", session: "s1" });
    unsaved.watches[0]!.gone();
    unsaved.resolver.recorder({ type: "state", from: "recording", to: "stopping", session: "s1" });
    unsaved.resolver.recorder({ type: "failed", session: "s1" });
    expect(unsaved.resolver.chosen).toBe(false);
    expect(unsaved.resolver.lost).toMatchObject({ kind: "window", title: "Spec" });
  });

  it("loses a screen chosen for one recording once it disconnects, before or at a start (round 7)", async () => {
    const before = setup();
    before.resolver.chooseDisplay(builtIn);
    before.disconnect("1");
    before.resolver.displaysChanged();
    expect(before.resolver.lost).toEqual({ kind: "display", label: "Built-in Display" });
    expect(before.resolver.source).toBeUndefined();

    const atStart = setup();
    atStart.resolver.chooseDisplay(builtIn);
    atStart.disconnect("1");
    expect(await atStart.resolver.resolve()).toEqual({ kind: "choose" });
    expect(atStart.resolver.lost).toEqual({ kind: "display", label: "Built-in Display" });
  });

  it("takes the primary display chosen by its id as the default that follows it, while it is still the primary (council round 3)", () => {
    const { resolver, deps } = setup();
    deps.display = () => ({ kind: "primary" });
    let primary = "1";
    deps.primaryId = () => primary;
    resolver.chooseDisplay(builtIn);
    expect(resolver.chosen, "the primary display is the default").toBe(false);
    // The primary display changed while the menu was open: the screen shown is chosen by its id, for one recording.
    primary = "2";
    resolver.chooseDisplay(builtIn);
    expect(resolver.chosen).toBe(true);
    expect(resolver.display).toEqual(builtIn);
  });

  it("takes the default screen chosen as no choice while recordings go back to it, and as a choice otherwise", () => {
    const on = setup();
    on.resolver.choose(chrome(7, "Spec"));
    on.resolver.chooseDisplay(benq);
    expect(on.resolver.chosen).toBe(false);
    expect(on.watches[0]!.closed).toBe(true);
    const off = setup([], { returns: false });
    off.resolver.chooseDisplay(benq);
    expect(off.resolver.chosen).toBe(true);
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
    resolver.useDefault("the default screen was chosen");
    expect(await resolving).toEqual({ kind: "display", display: benq });
  });

  it("never lists windows while a session runs, and asks the picker when they cannot be listed", async () => {
    const busy = setup([chrome(7, "Spec")], { allowed: false });
    busy.resolver.choose(chrome(7, "Spec"));
    expect(await busy.resolver.resolve()).toEqual({ kind: "pick", reason: "busy" });
    expect(busy.deps.listWindows).not.toHaveBeenCalled();
    const failing = setup(new Error("engine gone"));
    failing.resolver.choose(chrome(7, "Spec"));
    expect(await failing.resolver.resolve(), "no claim that the window is minimized").toEqual({ kind: "pick", reason: "unlisted" });
    expect(failing.logs).toContain("source: the windows could not be listed: engine gone");
  });
});
