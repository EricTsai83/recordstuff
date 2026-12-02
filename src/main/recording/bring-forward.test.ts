import { describe, expect, it, vi } from "vitest";
import { createBringForward, type BringForwardDeps } from "./bring-forward";

const chrome = { id: 42, app: { name: "Google Chrome", path: "/Applications/Google Chrome.app" } };

function setup(overrides: Partial<BringForwardDeps> = {}) {
  const calls: string[] = [];
  const deps: BringForwardDeps = {
    platform: "darwin",
    openPath: vi.fn(async (path: string) => { calls.push(`open ${path}`); return ""; }),
    raiseWindow: vi.fn((sessionId: string, windowId: number) => { calls.push(`raise ${sessionId} ${windowId}`); }),
    raiseSetting: () => true,
    accessibilityAllowed: () => true,
    log: vi.fn(),
    ...overrides,
  };
  return { deps, calls, bring: createBringForward(deps), logs: () => vi.mocked(deps.log).mock.calls.map(([line]) => line) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("bringing a recorded window forward (plan 103, D6 and D10; the window itself on macOS since 2026-12-02)", () => {
  it("activates the app on macOS, then raises the window itself while the switch is on and Accessibility is allowed", async () => {
    const { bring, calls } = setup();
    bring(chrome, "s1");
    await settle();
    expect(calls).toEqual(["open /Applications/Google Chrome.app", "raise s1 42"]);
  });

  it("only activates the app while the switch is off, asking nothing of Accessibility", async () => {
    const accessibilityAllowed = vi.fn(() => true);
    const { bring, calls, logs } = setup({ raiseSetting: () => false, accessibilityAllowed });
    bring(chrome, "s1");
    await settle();
    expect(calls).toEqual(["open /Applications/Google Chrome.app"]);
    expect(accessibilityAllowed).not.toHaveBeenCalled();
    expect(logs()).toEqual(["window: brought Google Chrome forward"]);
  });

  it("only activates the app while the switch is on without Accessibility, and says so in the log", async () => {
    const { bring, calls, logs } = setup({ accessibilityAllowed: () => false });
    bring(chrome, "s1");
    await settle();
    expect(calls).toEqual(["open /Applications/Google Chrome.app"]);
    expect(logs()).toContain("window: Accessibility is not allowed: only its app brought forward");
  });

  it("reads the switch and the permission at each call, so a change applies to the next one", async () => {
    let on = false, allowed = false;
    const { bring, calls } = setup({ raiseSetting: () => on, accessibilityAllowed: () => allowed });
    bring(chrome, "s1");
    await settle();
    on = true; allowed = true;
    bring(chrome, "s1");
    await settle();
    expect(calls.filter((call) => call.startsWith("raise"))).toEqual(["raise s1 42"]);
  });

  it("still raises the window when its app fails to open or has no bundle to open", async () => {
    const failing = setup({ openPath: vi.fn(async () => "no application") });
    failing.bring(chrome, "s1");
    await settle();
    expect(failing.calls).toEqual(["raise s1 42"]);
    expect(failing.logs()).toContain("window: bringing Google Chrome forward failed: no application");
    const rejecting = setup({ openPath: vi.fn(async () => { throw new Error("boom"); }) });
    rejecting.bring(chrome, "s1");
    await settle();
    expect(rejecting.calls).toEqual(["raise s1 42"]);
    const bare = setup();
    bare.bring({ id: 7, app: { name: "tool", path: "/usr/local/bin/tool" } }, "s2");
    await settle();
    expect(bare.deps.openPath).not.toHaveBeenCalled();
    expect(bare.calls).toEqual(["raise s2 7"]);
  });

  it("raises the window on Windows whatever the switch, opening nothing, and does nothing elsewhere", async () => {
    const windows = setup({ platform: "win32", raiseSetting: () => false, accessibilityAllowed: () => undefined });
    windows.bring(chrome, "s1");
    await settle();
    expect(windows.calls).toEqual(["raise s1 42"]);
    const linux = setup({ platform: "linux" });
    linux.bring(chrome, "s1");
    await settle();
    expect(linux.calls).toEqual([]);
  });
});
