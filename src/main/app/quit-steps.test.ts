import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileLog } from "../lib/log";
import { QUIT_METADATA_WAIT_MS, QuitSteps, type QuitStepsDeps } from "./quit-steps";
import { QuitStatus } from "./quit-status";

let calls: string[];
let quit: QuitStatus;
beforeEach(() => { vi.useFakeTimers(); calls = []; });
afterEach(() => { quit.dispose(); vi.useRealTimers(); });

const did = (name: string) => async (): Promise<void> => { calls.push(name); };
const never = new Promise<void>(() => undefined);

function setup(over: Partial<QuitStepsDeps> = {}) {
  quit = new QuitStatus({ holdNotices: () => undefined, resumeAdmission: () => calls.push("admit"), flushHeld: () => undefined, refresh: () => undefined });
  const log = Object.assign((line: string) => { calls.push(line); }, { flush: did("flush log") }) as FileLog;
  const clearData = { confirming: false, requested: false, cancel() { this.requested = false; } };
  const steps = new QuitSteps({
    quit, clearData, log,
    sharing: { shutdown: did("sharing") }, editing: { shutdown: did("editing") },
    recorder: { shutdown: async () => { calls.push("recorder"); return true; }, whenMediaSettled: () => never, waitingOnlyForSaves: true, saving: [] },
    results: { flush: async () => { calls.push("flush history"); return "safe"; }, unsaved: () => [], close: () => calls.push("close history"), busy: false, resume: () => calls.push("resume history") } as unknown as QuitStepsDeps["results"],
    settings: { flush: did("flush settings") }, settingsWindow: { flush: did("flush window") },
    library: { flushTrash: did("flush trash") }, edits: { flush: did("flush edits") },
    language: () => "en", focus: () => calls.push("focus"), refresh: () => calls.push("refresh"), notify: () => calls.push("banner"),
    ask: async () => ({ response: 0 }), showError: () => calls.push("error box"), prepareCleanup: did("prepare cleanup"),
    relaunch: () => calls.push("relaunch"), exit: () => calls.push("exit"),
    ...over,
  });
  return { steps, coordinator: steps.forCoordinator(), clearData };
}

describe("the steps of a quit", () => {
  it("ends sharing, editing and recording in turn before any write is waited for, the edits after the Trash", async () => {
    const { coordinator } = setup();
    expect(await coordinator.shutdown()).toBe(true);
    expect(calls.slice(0, 3)).toEqual(["sharing", "editing", "recorder"]);
    expect(calls.indexOf("flush edits")).toBeGreaterThan(calls.indexOf("flush trash"));
    expect(quit.step).toBe("metadata");
  });

  it("writes nothing while recording work is pending, says so once and admits recordings again", async () => {
    const { coordinator } = setup({ recorder: { shutdown: async () => false, whenMediaSettled: () => never, waitingOnlyForSaves: false, saving: [] } });
    expect(await coordinator.shutdown()).toBe(false);
    coordinator.pending();
    expect(calls.filter((call) => call.startsWith("flush"))).toEqual([]);
    expect(calls).toEqual(["sharing", "editing", "resume history", "admit", "quit deferred: recording work is still pending", "banner"]);
    expect(quit.context()).toEqual({ quitDeferred: "media" });
  });

  it("names the writes a deferred quit still waits on, and drops its line once they finish", async () => {
    let finish!: () => void;
    const { coordinator } = setup({ settings: { flush: () => new Promise((resolve) => { finish = resolve; }) } });
    const shutdown = coordinator.shutdown();
    await vi.advanceTimersByTimeAsync(QUIT_METADATA_WAIT_MS);
    expect(await shutdown).toBe(false);
    expect(calls).toContain(`quit: settings still writing after ${QUIT_METADATA_WAIT_MS} ms`);
    coordinator.pending();
    expect(quit.context()).toEqual({ quitDeferred: "metadata" });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(quit.context()).toEqual({});
  });

  it("leaves an open Clear local app data prompt to decide, without starting the quit or a banner", async () => {
    const { coordinator, clearData } = setup();
    clearData.confirming = true;
    expect(await coordinator.shutdown()).toBe(false);
    coordinator.pending();
    expect(calls).toEqual(["quit deferred: the Clear local app data prompt is still open", "focus"]);
    expect(quit.requested).toBe(false);
  });

  it("clears local data only when it was asked for, and says so when that quit does not go through", async () => {
    const { coordinator, clearData } = setup();
    await coordinator.beforeExit!();
    expect(calls).toEqual([]);
    clearData.requested = true;
    await coordinator.beforeExit!();
    expect(calls).toEqual(["prepare cleanup", "close history"]);
    coordinator.resume!();
    expect(calls).toContain("error box");
    expect(clearData.requested).toBe(false);
  });

  it("brings the unsaved history prompt forward when quit is asked for again, and only then", async () => {
    let answer!: (value: { response: number }) => void;
    const { coordinator } = setup({
      results: { flush: async () => "failed", unsaved: () => [], close: () => undefined, busy: false, resume: () => undefined } as unknown as QuitStepsDeps["results"],
      ask: () => new Promise((resolve) => { answer = resolve; }),
    });
    coordinator.joined!();
    expect(calls).not.toContain("focus");
    const history = coordinator.history!();
    await vi.advanceTimersByTimeAsync(0);
    calls.length = 0;
    coordinator.joined!();
    expect(calls).toEqual(["focus"]);
    void history;
    answer({ response: 1 });
    await vi.advanceTimersByTimeAsync(0);
    calls.length = 0;
    coordinator.joined!();
    expect(calls.filter((call) => call === "focus")).toEqual([]);
  });
});

describe("quit without waiting for the save", () => {
  it("holds everything new back from then on, even if the ordinary quit is deferred, and exits once", async () => {
    const { steps } = setup();
    quit.begin();
    steps.withoutWaiting();
    steps.withoutWaiting();
    quit.end();
    expect([quit.requested, quit.inProgress]).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.filter((call) => call === "exit")).toEqual(["exit"]);
  });

  it("is refused while other recording work is pending", async () => {
    const { steps } = setup({ recorder: { shutdown: async () => true, whenMediaSettled: () => never, waitingOnlyForSaves: false, saving: [] } });
    steps.withoutWaiting();
    await vi.advanceTimersByTimeAsync(0);
    expect([quit.inProgress, calls.includes("exit")]).toEqual([false, false]);
  });

  it("exits even when a write never finishes", async () => {
    const { steps } = setup({ settings: { flush: () => never } });
    steps.withoutWaiting();
    await vi.advanceTimersByTimeAsync(QUIT_METADATA_WAIT_MS - 1);
    expect(calls).not.toContain("exit");
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toContain("exit");
  });
});
