import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UtilityProcess } from "electron";
import type { ExportMainMessage, ExportPlan } from "../../shared/editing";

vi.mock("electron", () => ({ utilityProcess: { fork: () => { throw new Error("tests pass their own fork"); } } }));

const { ExportHost, ExportFailure } = await import("./export-host");

class Child extends EventEmitter {
  sent: ExportMainMessage[] = [];
  killed = false;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  postMessage(message: ExportMainMessage): void { this.sent.push(message); }
  kill(): boolean { this.killed = true; this.emit("exit", null); return true; }
  deliver(message: unknown): void { this.emit("message", message); }
  /** The id of the last request of `type` main sent. */
  last(type: "inspect" | "export" | "tracks"): number {
    const message = this.sent.filter((m) => m.type === type).at(-1);
    return message && "id" in message ? message.id : -1;
  }
}

const plan: ExportPlan = {
  timescale: 90_000, duration: 900_000, outputDuration: 600_000, frames: 300, removed: [], dropped: [],
  parts: [{ requested: 0, start: 0, stop: 900_000, outStart: 0, fellBack: false, reencoded: false }], secondDescription: false, hasAudio: true,
};

function setup() {
  const children: Child[] = [];
  const logs: string[] = [];
  const host = new ExportHost({
    entryPath: "/out/main/export-process.js",
    addonPath: "/out/native/recordstuff-capture.node",
    log: (message) => logs.push(message),
    fork: () => {
      const child = new Child();
      children.push(child);
      return child as unknown as UtilityProcess;
    },
  });
  return { host, children, logs };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function ready(ctx: ReturnType<typeof setup>): Promise<Child> {
  await vi.advanceTimersByTimeAsync(0);
  const child = ctx.children.at(-1)!;
  child.deliver({ type: "ready" });
  await vi.advanceTimersByTimeAsync(0);
  return child;
}

describe("the export worker's supervisor", () => {
  it("forks the worker once, on the first request, and answers each by its id", async () => {
    const ctx = setup();
    const first = ctx.host.inspect({ source: "/a.mp4", removed: [] });
    const child = await ready(ctx);
    const second = ctx.host.inspect({ source: "/a.mp4", removed: [{ from: 0, to: 90_000 }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.children).toHaveLength(1);
    const [a, b] = child.sent.filter((m) => m.type === "inspect").map((m) => ("id" in m ? m.id : -1));
    child.deliver({ type: "inspected", id: b, plan: { ...plan, outputDuration: 1 } });
    child.deliver({ type: "inspected", id: a, plan });
    expect(await first).toEqual(plan);
    expect((await second).outputDuration).toBe(1);
  });

  it("tells the worker how versions prepared ahead run, as it changes and again to a worker started later (plan 100 step 4)", async () => {
    const ctx = setup();
    ctx.host.pace(true, true);
    void ctx.host.inspect({ source: "/a.mp4", removed: [] }).catch(() => undefined);
    const child = await ready(ctx);
    expect(child.sent[0], "first, before any request").toEqual({ type: "pace", held: true, careful: true });
    ctx.host.pace(true, true);
    ctx.host.pace(false, true);
    expect(child.sent.filter((m) => m.type === "pace"), "only a change is told").toEqual([
      { type: "pace", held: true, careful: true }, { type: "pace", held: false, careful: true }]);
    child.kill();
    void ctx.host.inspect({ source: "/a.mp4", removed: [] }).catch(() => undefined);
    const next = await ready(ctx);
    expect(next.sent[0]).toEqual({ type: "pace", held: false, careful: true });
  });

  it("drops messages it does not expect, and fails a request the worker names as failed", async () => {
    const ctx = setup();
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    const child = await ready(ctx);
    child.deliver({ type: "exported", id: child.last("export"), result: { plan, bytes: "lots" } });
    child.deliver({ type: "failed", id: child.last("export"), code: "disk_full", detail: "no space" });
    await expect(exported).rejects.toMatchObject({ code: "disk_full" });
    expect(ctx.logs.some((line) => line.includes("dropped an unexpected message"))).toBe(true);
  });

  it("passes progress on while an export runs", async () => {
    const ctx = setup();
    const progress: number[] = [];
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, (fraction) => progress.push(fraction));
    const child = await ready(ctx);
    const id = child.last("export");
    child.deliver({ type: "progress", id, fraction: 0.25 });
    child.deliver({ type: "progress", id, fraction: 0.75 });
    child.deliver({ type: "exported", id, result: { plan, bytes: 10, reencodedFrames: 0, reencodedPackets: 0 } });
    expect((await exported).bytes).toBe(10);
    expect(progress).toEqual([0.25, 0.75]);
  });

  it("fails what is in flight when the worker crashes, and forks a new one for the next request", async () => {
    const ctx = setup();
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    const child = await ready(ctx);
    child.emit("exit", 139);
    await expect(exported).rejects.toMatchObject({ code: "export_worker_crashed" });
    const next = ctx.host.inspect({ source: "/a.mp4", removed: [] });
    const again = await ready(ctx);
    expect(ctx.children).toHaveLength(2);
    again.deliver({ type: "inspected", id: again.last("inspect"), plan });
    await expect(next).resolves.toEqual(plan);
  });

  it("ends a worker that stops answering pings while it works", async () => {
    const ctx = setup();
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    exported.catch(() => undefined);
    const child = await ready(ctx);
    await vi.advanceTimersByTimeAsync(2000 * 4);
    await expect(exported).rejects.toMatchObject({ code: "export_worker_unresponsive" });
    expect(child.killed).toBe(true);
  });

  it("keeps a worker that answers its pings", async () => {
    const ctx = setup();
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    const child = await ready(ctx);
    for (let n = 0; n < 6; n++) {
      await vi.advanceTimersByTimeAsync(2000);
      const ping = child.sent.filter((m) => m.type === "ping").at(-1);
      if (ping && "id" in ping) child.deliver({ type: "pong", id: ping.id });
    }
    expect(child.killed).toBe(false);
    child.deliver({ type: "exported", id: child.last("export"), result: { plan, bytes: 1, reencodedFrames: 0, reencodedPackets: 0 } });
    await expect(exported).resolves.toMatchObject({ bytes: 1 });
  });

  it("asks a cancelled export to stop, and ends the worker if it has not within the bound", async () => {
    const ctx = setup();
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    exported.catch(() => undefined);
    const child = await ready(ctx);
    ctx.host.cancel();
    expect(child.sent.some((m) => m.type === "cancel")).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(child.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.killed).toBe(true);
    await expect(exported).rejects.toMatchObject({ code: "cancelled" });
  });

  it("copies tracks with progress, and cancels a copy as it cancels an export (plan 100)", async () => {
    const ctx = setup();
    const fractions: number[] = [];
    const copied = ctx.host.copyTracks({ source: "/a.mp4", tracks: ["screen", "sound0"], output: "/c/content.mp4", background: true }, (f) => fractions.push(f));
    const child = await ready(ctx);
    const id = (child.sent.find((m) => m.type === "tracks") as { id: number }).id;
    child.deliver({ type: "progress", id, fraction: 0.25 });
    expect(ctx.host.exporting).toBe(true);
    child.deliver({ type: "extracted", id, bytes: 12 });
    await expect(copied).resolves.toBe(12);
    expect(fractions).toEqual([0.25]);
    const again = ctx.host.copyTracks({ source: "/a.mp4", tracks: ["sound0"], output: "/c/s.m4a" }, () => undefined);
    again.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    ctx.host.cancel();
    expect(child.sent.some((m) => m.type === "cancel")).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(again).rejects.toMatchObject({ code: "cancelled" });
  });

  it("does not end a worker whose cancelled export ended in time", async () => {
    const ctx = setup();
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    const child = await ready(ctx);
    ctx.host.cancel();
    child.deliver({ type: "failed", id: child.last("export"), code: "cancelled", detail: "the export was cancelled" });
    await expect(exported).rejects.toBeInstanceOf(ExportFailure);
    await vi.advanceTimersByTimeAsync(5000);
    expect(child.killed).toBe(false);
  });

  it("copies a recording cut short whole and answers whether the copy is editable (2026-12-03)", async () => {
    const ctx = setup();
    const copied = ctx.host.copyWhole({ source: "/b.recording.mp4", output: "/.b.part" }, () => undefined);
    const child = await ready(ctx);
    expect(child.sent.find((m) => m.type === "tracks")).toMatchObject({ request: { source: "/b.recording.mp4", output: "/.b.part", tracks: ["whole"] } });
    child.deliver({ type: "extracted", id: child.last("tracks"), bytes: 9, editable: true });
    await expect(copied).resolves.toEqual({ bytes: 9, editable: true });
    // A reply without the answer is refused, never taken as plain; a whole copy is never asked as single tracks.
    const silent = ctx.host.copyWhole({ source: "/c.recording.mp4", output: "/.c.part" }, () => undefined);
    await vi.advanceTimersByTimeAsync(0);
    child.deliver({ type: "extracted", id: child.last("tracks"), bytes: 9 });
    await expect(silent).rejects.toMatchObject({ code: "malformed" });
    await expect(ctx.host.copyTracks({ source: "/c.recording.mp4", tracks: ["whole"], output: "/.c.part" }, () => undefined)).rejects.toMatchObject({ code: "invalid_range" });
  });

  it("never ends the worker for a request sent after the cancel, whether the cancelled one ends in time or not", async () => {
    for (const ends of [true, false]) {
      const ctx = setup();
      const version = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
      version.catch(() => undefined);
      const child = await ready(ctx);
      const versionId = child.last("export");
      ctx.host.cancel();
      // A recovery asked for right after a version gave the worker up.
      const recovery = ctx.host.copyWhole({ source: "/b.recording.mp4", output: "/.b.part" }, () => undefined);
      recovery.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      if (ends) child.deliver({ type: "failed", id: versionId, code: "cancelled", detail: "the export was cancelled" });
      await vi.advanceTimersByTimeAsync(1500);
      // The cancelled version still running at the bound ends the worker; one that ended does not.
      expect(child.killed, `version ${ends ? "ended" : "stuck"}`).toBe(!ends);
      if (ends) {
        child.deliver({ type: "extracted", id: child.last("tracks"), bytes: 9, editable: false });
        await expect(recovery).resolves.toEqual({ bytes: 9, editable: false });
      }
    }
  });

  it("ends an idle worker when the edit view closes, but not one that exports", async () => {
    const ctx = setup();
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    const child = await ready(ctx);
    ctx.host.closeIdle();
    expect(child.killed).toBe(false);
    child.deliver({ type: "exported", id: child.last("export"), result: { plan, bytes: 1, reencodedFrames: 0, reencodedPackets: 0 } });
    await exported;
    ctx.host.closeIdle();
    expect(child.killed).toBe(true);
  });

  it("cancels an export still waiting for its worker, which then never receives it", async () => {
    const ctx = setup();
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    exported.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.host.exporting).toBe(true);
    ctx.host.cancel();
    await expect(exported).rejects.toMatchObject({ code: "cancelled" });
    const child = await ready(ctx);
    expect(child.sent.filter((m) => m.type === "export")).toEqual([]);
    expect(ctx.host.exporting).toBe(false);
  });

  it("reports an engine that never loads", async () => {
    const ctx = setup();
    const inspected = ctx.host.inspect({ source: "/a.mp4", removed: [] });
    inspected.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    ctx.children[0]!.emit("exit", 3);
    await expect(inspected).rejects.toMatchObject({ code: "export_engine_missing" });
  });
});

describe("however a request ends, at whatever step", () => {
  type Ctx = ReturnType<typeof setup>;
  const steps: Record<string, (ctx: Ctx) => Promise<Child>> = {
    "while its worker starts": async (ctx) => { await vi.advanceTimersByTimeAsync(0); return ctx.children[0]!; },
    "just sent": ready,
    "after a ping": async (ctx) => { const child = await ready(ctx); await vi.advanceTimersByTimeAsync(2000); return child; },
    "while a cancel waits for it": async (ctx) => { const child = await ready(ctx); ctx.host.cancel(); await vi.advanceTimersByTimeAsync(500); return child; },
  };
  // The code each gives a request not yet sent, and one sent.
  const ends: Record<string, { by: (ctx: Ctx, child: Child) => Promise<void> | void; starting: string; sent: string }> = {
    "cancelled, the worker never answering": { by: async (ctx) => { ctx.host.cancel(); await vi.advanceTimersByTimeAsync(1000); }, starting: "cancelled", sent: "cancelled" },
    "the worker crashes": { by: (_ctx, child) => { child.emit("exit", 139); }, starting: "export_engine_missing", sent: "export_worker_crashed" },
    "the app quits": { by: (ctx, child) => { ctx.host.close(); expect(child.killed, "before quit goes on").toBe(true); }, starting: "cancelled", sent: "cancelled" },
  };
  for (const [step, reach] of Object.entries(steps)) for (const [name, { by, starting, sent }] of Object.entries(ends)) {
    it(`${step}: ${name}, and nothing of it is left`, async () => {
      const ctx = setup();
      const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
      exported.catch(() => undefined);
      const child = await reach(ctx);
      await by(ctx, child);
      await expect(exported).rejects.toMatchObject({ code: step === "while its worker starts" ? starting : sent });
      expect(ctx.host.exporting).toBe(false);
      // A cancel before the worker had the request leaves the worker for the next one; the view's close ends it.
      ctx.host.closeIdle();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount(), "timers left").toBe(0);
      expect(child.sent.filter((m) => m.type === "export")).toHaveLength(step === "while its worker starts" ? 0 : 1);
      const next = ctx.host.inspect({ source: "/a.mp4", removed: [] });
      const again = await ready(ctx);
      expect(ctx.children, "a new worker serves the next request").toHaveLength(2);
      again.deliver({ type: "inspected", id: again.last("inspect"), plan });
      await expect(next).resolves.toEqual(plan);
    });
  }

  it("answered: it is over at once, and the idle worker costs no timer", async () => {
    const ctx = setup();
    const exported = ctx.host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    const child = await ready(ctx);
    child.deliver({ type: "exported", id: child.last("export"), result: { plan, bytes: 1, reencodedFrames: 0, reencodedPackets: 0 } });
    expect(ctx.host.exporting).toBe(false);
    await exported;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(child.sent.filter((m) => m.type === "ping")).toEqual([]);
    expect(child.killed).toBe(false);
  });

  it("never ready: the worker is ended and the request says the engine is missing", async () => {
    const ctx = setup();
    const inspected = ctx.host.inspect({ source: "/a.mp4", removed: [] });
    inspected.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(8000);
    await expect(inspected).rejects.toMatchObject({ code: "export_engine_missing" });
    expect(ctx.children[0]!.killed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("no worker could be forked: it fails as any request does, and is not left in flight", async () => {
    const host = new ExportHost({ entryPath: "/out/main/export-process.js", addonPath: "/engine.node", fork: () => { throw new Error("no more processes"); } });
    await expect(host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined)).rejects.toMatchObject({ code: "export_engine_missing" });
    expect(host.exporting).toBe(false);
  });

  it("the worker could not be set up: it is ended, and the request fails instead of waiting for ever", async () => {
    const child = new Child();
    child.on = () => { throw new Error("no listeners"); };
    const host = new ExportHost({ entryPath: "/out/main/export-process.js", addonPath: "/engine.node", fork: () => child as unknown as UtilityProcess });
    const exported = host.export({ source: "/a.mp4", output: "/.a.part", removed: [] }, () => undefined);
    await expect(exported).rejects.toMatchObject({ code: "export_engine_missing" });
    expect(host.exporting).toBe(false);
    expect(child.killed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answered with another request's kind of answer: it fails as malformed, whatever that kind is", async () => {
    const ctx = setup();
    for (const wrong of [{ type: "copied", bytes: 9 }, { type: "extracted", bytes: 9 }]) {
      const inspected = ctx.host.inspect({ source: "/a.mp4", removed: [] });
      inspected.catch(() => undefined);
      const child = await ready(ctx);
      child.deliver({ ...wrong, id: child.last("inspect") });
      await expect(inspected).rejects.toMatchObject({ code: "malformed" });
    }
  });

  it("two cancelled one after the other: each has the whole bound from its own cancel", async () => {
    const ctx = setup();
    const ask = (output: string) => ctx.host.export({ source: "/a.mp4", output, removed: [] }, () => undefined);
    const first = ask("/.a.part");
    first.catch(() => undefined);
    const child = await ready(ctx);
    const id = child.last("export");
    ctx.host.cancel();
    await vi.advanceTimersByTimeAsync(500);
    const second = ask("/.b.part");
    second.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    ctx.host.cancel();
    child.deliver({ type: "failed", id, code: "cancelled", detail: "" });
    await expect(first).rejects.toMatchObject({ code: "cancelled" });
    await vi.advanceTimersByTimeAsync(999);
    expect(child.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.killed).toBe(true);
    await expect(second).rejects.toMatchObject({ code: "cancelled" });
  });
});
