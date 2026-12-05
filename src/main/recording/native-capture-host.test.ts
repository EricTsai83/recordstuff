import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UtilityProcess } from "electron";
import { DEFAULT_QUALITY } from "../../shared/quality";
import { DEFAULT_CAMERA_POSITION } from "../../shared/camera-layout";
import { SHOW_SYSTEM_UI } from "../../shared/system-ui";
import type { HostMessage, MainMessage } from "../../shared/protocol";

vi.mock("electron", () => ({ utilityProcess: { fork: () => { throw new Error("tests pass their own fork"); } } }));

const { FINISH_BOUND_MS, NativeCaptureHost, cameraChoice, pipeLines } = await import("./native-capture-host");

class Child extends EventEmitter {
  sent: MainMessage[] = [];
  killed = false;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  args: string[] = [];
  transferred: unknown[][] = [];
  postMessage(message: MainMessage, ports?: unknown[]): void { this.sent.push(message); if (ports) this.transferred.push(ports); }
  kill(): boolean { this.killed = true; return true; }
  /** Deliver a message as if the utility process had sent it. */
  deliver(message: unknown): void { this.emit("message", message); }
}

function setup(display: string | undefined = "69733632", windows: Partial<ConstructorParameters<typeof NativeCaptureHost>[0]> = {}) {
  const children: Child[] = [];
  const logs: string[] = [];
  const host = new NativeCaptureHost({
    ...windows,
    entryPath: "/out/main/native-host-process.js",
    addonPath: "/out/native/recordstuff-capture.node",
    resolveDisplay: windows.resolveDisplay ?? (async () => display),
    ownPids: () => [100, 101],
    systemUi: (displayId) => ({ hide: { menuBar: true, dock: true, desktop: true }, ...(displayId === "69733632" ? { crop: { x: 0, y: 60, width: 3024, height: 1904 } } : {}) }),
    log: (message) => logs.push(message),
    fork: (_entry, args) => {
      const child = new Child();
      child.args = args;
      children.push(child);
      return child as unknown as UtilityProcess;
    },
  });
  const messages: HostMessage[] = [];
  const failures: string[] = [];
  host.onMessage((message) => messages.push(message));
  host.onFailure((code) => failures.push(code));
  return { host, children, logs, messages, failures };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function started(ctx: ReturnType<typeof setup>): Promise<Child> {
  const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4");
  await vi.advanceTimersByTimeAsync(0);
  const child = ctx.children.at(-1)!;
  child.deliver({ type: "ready" });
  await start;
  return child;
}

describe("the engine's answer on the screen grant (plan 089, D1)", () => {
  /** A host whose display request asks the engine about `displayId`, and hands back what it answered. */
  function asking(displayId = "3") {
    let answered!: Promise<string>;
    const ctx = setup(undefined, { resolveDisplay: (_session, screenAccess) => { answered = screenAccess(displayId); return answered.then(() => undefined); } });
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4");
    // A process that ends fails its start, which these tests do not follow.
    start.catch(() => undefined);
    return { ...ctx, start, answered: () => answered };
  }
  it("asks the attempt's process once it is ready, and keeps the answer from the recorder", async () => {
    const x = asking();
    await vi.advanceTimersByTimeAsync(0);
    const child = x.children.at(-1)!;
    expect(child.sent).toEqual([]);
    child.deliver({ type: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    expect(child.sent).toEqual([{ type: "checkScreenAccess", displayId: 3 }]);
    child.deliver({ type: "screenAccess", answer: "denied", detail: "The user declined TCCs (-3801)" });
    expect(await x.answered()).toBe("denied");
    await x.start;
    expect(x.messages.some((m) => m.type === "screenAccess")).toBe(false);
    expect(x.logs).toContain("capture host: screen access denied: The user declined TCCs (-3801)");
  });
  it("answers unknown when the process ends or stays silent past the bound, or the display is not a number", async () => {
    const ended = asking();
    await vi.advanceTimersByTimeAsync(0);
    ended.children.at(-1)!.deliver({ type: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    ended.children.at(-1)!.emit("exit", 1);
    expect(await ended.answered()).toBe("unknown");
    const silent = asking();
    await vi.advanceTimersByTimeAsync(0);
    silent.children.at(-1)!.deliver({ type: "ready" });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await silent.answered()).toBe("unknown");
    // The display was chosen before the process was ready: nobody waits for the answer, so it is not asked.
    let early!: Promise<string>;
    const chosen = setup(undefined, { resolveDisplay: async (_session, screenAccess) => { early = screenAccess("3"); return "3"; } });
    const done = chosen.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4");
    await vi.advanceTimersByTimeAsync(0);
    chosen.children.at(-1)!.deliver({ type: "ready" });
    await done;
    expect(await early).toBe("unknown");
    expect(chosen.children.at(-1)!.sent.map((m) => m.type)).toEqual(["start"]);
    const named = asking("primary");
    expect(await named.answered()).toBe("unknown");
    await vi.advanceTimersByTimeAsync(0);
    named.children.at(-1)!.deliver({ type: "ready" });
    await named.start;
    expect(named.children.at(-1)!.sent.some((m) => m.type === "checkScreenAccess")).toBe(false);
  });
});

describe("cameraChoice (plan 075)", () => {
  const layout = { width: 0.3, height: 0.2, rounding: 0.5, mirror: true,
    positions: [{ display: "primary", x: 0.1, y: 0.2 }, { display: "69733632", x: 0.9, y: 0.8 }] };

  it("takes the bubble's position on the recorded display, else the primary display's, else the default", () => {
    expect(cameraChoice({ deviceId: "cam", layout }, "69733632")).toEqual({ deviceId: "cam", width: 0.3, height: 0.2, rounding: 0.5, x: 0.9, y: 0.8, mirror: true });
    expect(cameraChoice({ layout }, "1")).toEqual({ width: 0.3, height: 0.2, rounding: 0.5, x: 0.1, y: 0.2, mirror: true });
    expect(cameraChoice({ layout: { ...layout, positions: [] } }, "1")).toMatchObject(DEFAULT_CAMERA_POSITION);
  });

  it("keeps a window's recordings at the windows' own place, never a display's (plan 103, D16)", async () => {
    // Unset, the default, not the primary display's.
    expect(cameraChoice({ layout }, "window")).toMatchObject(DEFAULT_CAMERA_POSITION);
    const placed = { ...layout, positions: [...layout.positions, { display: "window", x: 0.4, y: 0.6 }] };
    expect(cameraChoice({ layout: placed }, "window")).toMatchObject({ x: 0.4, y: 0.6 });
    // A window's session is started with that place, whatever display it is on.
    const ctx = setup();
    void ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { camera: { layout: placed }, window: { id: 7, pid: 70 } });
    await vi.advanceTimersByTimeAsync(0);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    const start = ctx.children.at(-1)!.sent.find((message: { type: string }) => message.type === "start") as { native: { camera: { x: number; y: number } } } | undefined;
    expect(start?.native.camera).toMatchObject({ x: 0.4, y: 0.6 });
  });

  it("posts start with the camera for the display granted", async () => {
    const ctx = setup();
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { camera: { layout } });
    await vi.advanceTimersByTimeAsync(0);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await start;
    expect(ctx.children.at(-1)!.sent.at(-1)).toMatchObject({ type: "start", native: { displayId: 69733632, camera: { x: 0.9, y: 0.8, mirror: true } } });
  });

  it("posts start with the window and its app's sound alone, hiding none of the system's chrome and cutting nothing (plan 103, D15)", async () => {
    const ctx = setup();
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { window: { id: 4321, pid: 777 }, systemAudio: "app" });
    await vi.advanceTimersByTimeAsync(0);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await start;
    const native = (ctx.children.at(-1)!.sent.at(-1) as unknown as { native: Record<string, unknown> }).native;
    expect(native).toMatchObject({ displayId: 69733632, window: { id: 4321, pid: 777 }, systemAudio: "app", systemUi: { menuBar: false, dock: false, desktop: false } });
    expect(native).not.toHaveProperty("crop");
  });

  it("sends the session's camera changes with the position on its display, and none for another session", async () => {
    const ctx = setup();
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { camera: { layout } });
    await vi.advanceTimersByTimeAsync(0);
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    await start;
    ctx.host.setCamera("s1", { layout: { ...layout, mirror: false } }, true);
    ctx.host.setCamera("other", { layout }, false);
    expect(child.sent.filter((m) => m.type === "cameraLayout")).toEqual([{ type: "cameraLayout", sessionId: "s1",
      camera: { width: 0.3, height: 0.2, rounding: 0.5, x: 0.9, y: 0.8, mirror: false }, hidden: true }]);
  });

  it("sends the session's level watching and mutes, and none for another session (D19)", async () => {
    const ctx = setup();
    expect(ctx.host.watchLevels("s1", true), "no process yet").toBe(false);
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4");
    await vi.advanceTimersByTimeAsync(0);
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    await start;
    expect(ctx.host.watchLevels("other", true)).toBe(false);
    expect(ctx.host.watchLevels("s1", true)).toBe(true);
    ctx.host.setMuted("s1", true, false);
    ctx.host.setMuted("other", true, true);
    // Volumes go to the engine in dB: 200% about +6 dB, 0% its silence.
    ctx.host.setGains("s1", { system: 200, microphone: 0 });
    ctx.host.setGains("other", { system: 0, microphone: 0 });
    expect(child.sent.filter((m) => m.type === "levels" || m.type === "mute" || m.type === "gain")).toEqual([
      { type: "levels", sessionId: "s1", watching: true }, { type: "mute", sessionId: "s1", system: true, microphone: false },
      { type: "gain", sessionId: "s1", system: 20 * Math.log10(2), microphone: -60 }]);
  });

  it("sends a microphone switch to the session's process only (plan 079, D3)", async () => {
    const ctx = setup();
    expect(ctx.host.setMicrophone("s1", "usb"), "no process yet").toBe(false);
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { microphone: { enabled: true } });
    await vi.advanceTimersByTimeAsync(0);
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    await start;
    expect(ctx.host.setMicrophone("other", "usb")).toBe(false);
    expect(ctx.host.setMicrophone("s1", "usb")).toBe(true);
    expect(ctx.host.setMicrophone("s1", undefined)).toBe(true);
    expect(child.sent.filter((m) => m.type === "microphone")).toEqual([
      { type: "microphone", sessionId: "s1", deviceId: "usb" }, { type: "microphone", sessionId: "s1" }]);
  });

  it("hands Settings' port to the session's process and says whether its preview is watched (step 7, plan 081)", async () => {
    const ctx = setup();
    const port = { close: () => undefined } as unknown as Electron.MessagePortMain;
    expect(ctx.host.joinStudio("s1", port), "no process yet").toBe(false);
    expect(ctx.host.watchPreview("s1", true), "no process yet").toBe(false);
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { camera: { layout } });
    await vi.advanceTimersByTimeAsync(0);
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    await start;
    expect(ctx.host.joinStudio("other", port)).toBe(false);
    expect(ctx.host.watchPreview("other", true)).toBe(false);
    expect(ctx.host.joinStudio("s1", port)).toBe(true);
    expect(ctx.host.watchPreview("s1", true)).toBe(true);
    expect(ctx.host.watchPreview("s1", false)).toBe(true);
    expect(child.transferred).toEqual([[port]]);
    expect(child.sent.filter((m) => m.type === "cameraPreview" || (m as { type: string }).type === "cameraPreviewPort")).toEqual([
      { type: "cameraPreviewPort" }, { type: "cameraPreview", sessionId: "s1", watching: true }, { type: "cameraPreview", sessionId: "s1", watching: false }]);
  });
});

describe("NativeCaptureHost", () => {
  it("hands each recording attempt's process to onLaunch, and never the microphone list's (plan 075's prototype)", async () => {
    const launched: unknown[] = [];
    const ctx = setup(undefined, { onLaunch: (child) => launched.push(child) });
    const child = await started(ctx);
    expect(launched).toEqual([child]);
  });

  it("forks a host with the engine's path and posts start with the display, the file and what to leave out", async () => {
    const ctx = setup();
    const child = await started(ctx);
    expect(child.args).toEqual(["/out/native/recordstuff-capture.node"]);
    expect(child.sent).toEqual([{ type: "start", sessionId: "s1", quality: DEFAULT_QUALITY,
      native: { displayId: 69733632, recordingPath: "/out/a.recording.mp4", ownPids: [100, 101],
        systemUi: { menuBar: true, dock: true, desktop: true }, crop: { x: 0, y: 60, width: 3024, height: 1904 } } }]);
  });

  it("asks for an editable recording only for a session the recorder made editable (plan 087, plan 097)", async () => {
    const ctx = setup();
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { editable: true });
    await vi.advanceTimersByTimeAsync(0);
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    await start;
    expect(child.sent[0]).toMatchObject({ type: "start", native: { editable: true } });
    const sent = (await started(setup())).sent[0];
    expect(sent?.type === "start" && sent.native).not.toHaveProperty("editable");
  });


  it("posts the session's microphone choice with start, and none when the recorder gave none (plan 074)", async () => {
    const ctx = setup();
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { microphone: { enabled: true, deviceId: "usb-mic" } });
    await vi.advanceTimersByTimeAsync(0);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await start;
    expect(ctx.children.at(-1)!.sent[0]).toMatchObject({ native: { microphone: { enabled: true, deviceId: "usb-mic" } } });
    const other = setup();
    expect((await started(other)).sent[0]).not.toHaveProperty("native.microphone");
  });

  it("posts no system audio with start when the session records none, and nothing when it does (plan 101)", async () => {
    const ctx = setup();
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { systemAudio: false });
    await vi.advanceTimersByTimeAsync(0);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await start;
    expect(ctx.children.at(-1)!.sent[0]).toMatchObject({ native: { systemAudio: false } });
    expect((await started(setup())).sent[0]).not.toHaveProperty("native.systemAudio");
  });

  it("asks for the microphone before start only when it is on, and posts start after the answer (plan 074)", async () => {
    let answer: () => void = () => undefined;
    const prepareMicrophone = vi.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    const ctx = setup(undefined, { prepareMicrophone });
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4", { microphone: { enabled: true } });
    await vi.advanceTimersByTimeAsync(0);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    expect(prepareMicrophone).toHaveBeenCalledOnce();
    expect(ctx.children.at(-1)!.sent).toEqual([]);
    answer();
    await start;
    expect(ctx.children.at(-1)!.sent[0]).toMatchObject({ type: "start" });
    const off = setup(undefined, { prepareMicrophone });
    await started(off);
    expect(prepareMicrophone).toHaveBeenCalledOnce();
  });

  it("lists the audio inputs from a process of its own and ends it, whatever it answers (plan 074)", async () => {
    const ctx = setup();
    const listed = ctx.host.listMicrophones();
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    expect(child.sent).toEqual([{ type: "listMicrophones" }]);
    child.deliver({ type: "microphones", devices: [{ id: "mic", name: "MacBook Pro Microphone", default: true }] });
    await expect(listed).resolves.toEqual([{ id: "mic", name: "MacBook Pro Microphone", default: true }]);
    expect(child.killed).toBe(true);

    const refused = ctx.host.listMicrophones();
    ctx.children.at(-1)!.deliver({ type: "ready" });
    ctx.children.at(-1)!.deliver({ type: "microphones", error: "no audio media type" });
    await expect(refused).rejects.toThrow("no audio media type");

    const silent = ctx.host.listMicrophones();
    const rejected = expect(silent).rejects.toThrow("not listed within");
    await vi.advanceTimersByTimeAsync(8000);
    await rejected;
    expect(ctx.children.at(-1)!.killed).toBe(true);

    const crashed = ctx.host.listMicrophones();
    ctx.children.at(-1)!.emit("exit", 3);
    await expect(crashed).rejects.toThrow("exited with 3");
  });

  it("lists the windows from a process of its own the same way, and not once a recording started (plan 103, step 3)", async () => {
    const ctx = setup();
    const listed = ctx.host.listWindows();
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    expect(child.sent).toEqual([{ type: "listWindows" }]);
    // Another listing's answer is not this one's.
    child.deliver({ type: "microphones", devices: [] });
    child.deliver({ type: "windows", windows: [{ id: 4321, pid: 777, appId: "com.google.Chrome", appName: "Google Chrome", appPath: "/Applications/Google Chrome.app", title: "Spec", x: 0, y: 30, width: 800, height: 600, order: 0 }] });
    await expect(listed).resolves.toEqual([{ id: 4321, pid: 777, appId: "com.google.Chrome", appName: "Google Chrome", appPath: "/Applications/Google Chrome.app", title: "Spec", x: 0, y: 30, width: 800, height: 600, order: 0 }]);
    expect(child.killed).toBe(true);

    const refused = ctx.host.listWindows();
    ctx.children.at(-1)!.deliver({ type: "ready" });
    ctx.children.at(-1)!.deliver({ type: "windows", error: "a recording is in progress" });
    await expect(refused).rejects.toThrow("a recording is in progress");

    const late = ctx.host.listWindows(() => false);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await expect(late).rejects.toThrow("a recording started before the windows were listed");
    expect(ctx.children.at(-1)!.sent).toEqual([]);
  });

  it("takes window thumbnails from a process of its own, handing each as it comes, and ends them on a bound, a newer request or a recording (plan 103, step 4)", async () => {
    const ctx = setup();
    const heard: unknown[] = [];
    const taken = ctx.host.windowThumbnails([7, 8], 320, 200, (thumbnail) => heard.push(thumbnail));
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    expect(child.sent).toEqual([{ type: "windowThumbnails", ids: [7, 8], maxWidth: 320, maxHeight: 200 }]);
    const picture = { type: "windowThumbnail", id: 7, width: 1, height: 1, bgra: new Uint8Array([1, 2, 3, 255]) } as const;
    child.deliver(picture);
    // Another listing's answer is not this one's.
    child.deliver({ type: "windows", windows: [] });
    // Each answer restarts the bound, so a slow grid is not cut short.
    await vi.advanceTimersByTimeAsync(7000);
    child.deliver({ type: "windowThumbnail", id: 8, error: "gone", gone: true });
    await vi.advanceTimersByTimeAsync(7000);
    child.deliver({ type: "windowThumbnailsDone" });
    await expect(taken).resolves.toBeUndefined();
    expect(heard).toEqual([picture, { type: "windowThumbnail", id: 8, error: "gone", gone: true }]);
    expect(child.killed).toBe(true);

    // One that stops answering ends at the bound, keeping what was handed.
    const stalled = ctx.host.windowThumbnails([9], 320, 200, () => {});
    const rejected = expect(stalled).rejects.toThrow("a window thumbnail was not taken within 8000 ms");
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await vi.advanceTimersByTimeAsync(8000);
    await rejected;
    expect(ctx.children.at(-1)!.killed).toBe(true);

    // A newer request replaces the one in flight; a recording that starts ends it; a listing of windows does not.
    const older = ctx.host.windowThumbnails([1], 320, 200, () => {});
    const newer = ctx.host.windowThumbnails([2], 320, 200, () => {});
    await expect(older).rejects.toThrow("newer window thumbnails replaced them");
    void ctx.host.listWindows().catch(() => {});
    ctx.host.cancelListing();
    await expect(newer).rejects.toThrow("a recording started before the window thumbnails were taken");

    // Not asked once a recording holds the engine, and nothing to take answers at once.
    const late = ctx.host.windowThumbnails([3], 320, 200, () => {}, () => false);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await expect(late).rejects.toThrow("a recording started before the window thumbnails were taken");
    expect(ctx.children.at(-1)!.sent).toEqual([]);
    const none = ctx.host.windowThumbnails([], 320, 200, () => {});
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await expect(none).resolves.toBeUndefined();
  });

  it("lets a second request for the windows join the listing in flight, so neither reads the other's as missing (plan 103 step 6)", async () => {
    const ctx = setup();
    const first = ctx.host.listWindows();
    const second = ctx.host.listWindows();
    expect(second).toBe(first);
    expect(ctx.children).toHaveLength(1);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    ctx.children.at(-1)!.deliver({ type: "windows", windows: [] });
    await expect(second).resolves.toEqual([]);
    // Once answered, the next request is a listing of its own.
    void ctx.host.listWindows().catch(() => {});
    expect(ctx.children).toHaveLength(2);
  });

  it("lets listings of different kinds run together, a newer one replacing only its own kind (plan 103 step 4b-2, review pass 2)", async () => {
    const ctx = setup();
    const windows = ctx.host.listWindows();
    const windowsChild = ctx.children.at(-1)!;
    const microphones = ctx.host.listMicrophones();
    const microphonesChild = ctx.children.at(-1)!;
    expect(windowsChild.killed, "a device listing does not end the windows'").toBe(false);
    const newer = ctx.host.listMicrophones();
    await expect(microphones).rejects.toThrow("a newer listing replaced it");
    expect(microphonesChild.killed).toBe(true);
    windowsChild.deliver({ type: "ready" });
    windowsChild.deliver({ type: "windows", windows: [] });
    await expect(windows).resolves.toEqual([]);
    // A recording that starts ends every kind in flight.
    const cameras = ctx.host.listCameras();
    ctx.host.cancelListing();
    await expect(newer).rejects.toThrow("a recording started before the inputs were listed");
    await expect(cameras).rejects.toThrow("a recording started before the inputs were listed");
  });

  it("rejects a listing whose process cannot start, rather than throwing into its caller", async () => {
    const host = new NativeCaptureHost({ entryPath: "/out/main/native-host-process.js", addonPath: "/out/native/recordstuff-capture.node",
      resolveDisplay: async () => undefined, ownPids: () => [], systemUi: () => ({ hide: SHOW_SYSTEM_UI }), log: () => {},
      fork: () => { throw new Error("entry missing"); } });
    let listed: Promise<unknown> | undefined;
    expect(() => { listed = host.listCameras(); }).not.toThrow();
    await expect(listed).rejects.toThrow("entry missing");
  });

  it("runs Settings' monitor in a process of its own: messages wait for ready, its answers and its end are heard (plan 079)", async () => {
    const ctx = setup();
    const heard: unknown[] = [], ends: string[] = [];
    const monitor = ctx.host.openMonitor((message) => heard.push(message), (detail) => ends.push(detail));
    const child = ctx.children.at(-1)!;
    monitor.post({ type: "watchDevices", watching: true });
    expect(child.sent).toEqual([]);
    child.deliver({ type: "ready" });
    monitor.post({ type: "meter", watching: true });
    expect(child.sent).toEqual([{ type: "watchDevices", watching: true }, { type: "meter", watching: true }]);
    child.deliver({ type: "meterLevel", peak: 0.5, rms: 0.2 });
    child.deliver({ type: "bogus" });
    expect(heard).toEqual([{ type: "meterLevel", peak: 0.5, rms: 0.2 }]);
    child.emit("exit", 3);
    expect(ends).toEqual(["it exited with 3"]);
    expect(child.killed).toBe(true);
    // Closed by main: no end is told, and nothing is sent after.
    const closed = ctx.host.openMonitor(() => undefined, (detail) => ends.push(detail));
    const second = ctx.children.at(-1)!;
    closed.close();
    expect(second.killed).toBe(true);
    second.emit("exit", 0);
    closed.post({ type: "meter", watching: false });
    expect(second.sent).toEqual([]);
    // One that never starts is ended after the listing's bound.
    ctx.host.openMonitor(() => undefined, (detail) => ends.push(detail));
    await vi.advanceTimersByTimeAsync(8000);
    expect(ends.at(-1)).toBe("it did not start within 8000 ms");
    expect(ctx.children.at(-1)!.killed).toBe(true);
  });

  it("follows a chosen window in a process of its own: asked once ready, gone told once, closing says nothing (issue #53)", () => {
    const ctx = setup();
    const gone = vi.fn(), ends: string[] = [];
    ctx.host.watchWindow(7, 500, gone, (detail) => ends.push(detail));
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    expect(child.sent, "with its process, so a later window given its id is not taken for it").toEqual([{ type: "watchWindow", windowId: 7, pid: 500 }]);
    child.deliver({ type: "windowGone", windowId: 8 });
    expect(gone).not.toHaveBeenCalled();
    child.deliver({ type: "windowGone", windowId: 7 });
    child.deliver({ type: "windowGone", windowId: 7 });
    expect(gone).toHaveBeenCalledOnce();
    expect(child.killed).toBe(true);
    child.emit("exit", 0);
    expect(ends).toEqual([]);
    // Ended otherwise: told; closed by main: nothing.
    ctx.host.watchWindow(9, 500, gone, (detail) => ends.push(detail));
    ctx.children.at(-1)!.emit("exit", 1);
    expect(ends).toEqual(["it exited with 1"]);
    const closed = ctx.host.watchWindow(11, 500, gone, (detail) => ends.push(detail));
    closed.close();
    expect(ctx.children.at(-1)!.killed).toBe(true);
    ctx.children.at(-1)!.emit("exit", 0);
    expect(ends).toEqual(["it exited with 1"]);
    expect(gone).toHaveBeenCalledOnce();
  });

  it("asks the window watch now when a start did not find the window, and answers undefined when it cannot tell (review S2)", async () => {
    const ctx = setup();
    const gone = vi.fn();
    const watch = ctx.host.watchWindow(7, 500, gone, () => undefined);
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    const present = watch.check();
    expect(child.sent.at(-1)).toEqual({ type: "checkWindow", windowId: 7, request: 1 });
    child.deliver({ type: "windowPresent", windowId: 7, request: 1 });
    expect(await present).toBe(true);
    const silent = watch.check();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await silent).toBeUndefined();
    // The timed-out check's late answer does not answer the next one (review S7).
    const next = watch.check();
    child.deliver({ type: "windowPresent", windowId: 7, request: 2 });
    let settled = false;
    void next.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    child.deliver({ type: "windowPresent", windowId: 7, request: 3 });
    expect(await next).toBe(true);
    const missing = watch.check();
    child.deliver({ type: "windowGone", windowId: 7 });
    expect(await missing).toBe(false);
    expect(gone).toHaveBeenCalledOnce();
    expect(await watch.check()).toBeUndefined();
  });

  it("lists the cameras the same way, one listing at a time (plan 075)", async () => {
    const ctx = setup();
    const listed = ctx.host.listCameras();
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    expect(child.sent).toEqual([{ type: "listCameras" }]);
    // A microphones answer is not the cameras'.
    child.deliver({ type: "microphones", devices: [{ id: "mic", name: "Mic", default: true }] });
    child.deliver({ type: "cameras", devices: [{ id: "iphone", name: "iPhone Camera", default: false }] });
    await expect(listed).resolves.toEqual([{ id: "iphone", name: "iPhone Camera", default: false }]);
    expect(child.killed).toBe(true);

    const refused = ctx.host.listCameras();
    ctx.children.at(-1)!.deliver({ type: "ready" });
    ctx.children.at(-1)!.deliver({ type: "cameras", error: "no video media type" });
    await expect(refused).rejects.toThrow("no video media type");
  });

  it("never lists while a session runs: a start or cancelListing ends the listing, and a ready process asks again first (plan 074)", async () => {
    const ctx = setup();
    const pending = ctx.host.listMicrophones();
    const lister = ctx.children.at(-1)!;
    const cancelled = expect(pending).rejects.toThrow("a recording started");
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4");
    await cancelled;
    expect(lister.killed).toBe(true);
    expect(lister.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    ctx.children.at(-1)!.deliver({ type: "ready" });
    await start;

    let idle = true;
    const late = ctx.host.listMicrophones(() => idle);
    idle = false;
    const child = ctx.children.at(-1)!;
    child.deliver({ type: "ready" });
    await expect(late).rejects.toThrow("a recording started");
    expect(child.sent).toEqual([]);
    expect(child.killed).toBe(true);

    const direct = ctx.host.listMicrophones();
    ctx.host.cancelListing();
    await expect(direct).rejects.toThrow("a recording started");
  });

  it("on Windows passes a point on the display and keeps its own windows out of capture until torn down", async () => {
    const excluded: boolean[] = [];
    const ctx = setup("2779098405", {
      displayPoint: (id) => (id === "2779098405" ? { x: 960, y: 540 } : undefined),
      excludeOwnWindows: (on) => excluded.push(on),
    });
    const child = await started(ctx);
    expect(child.sent[0]).toMatchObject({ native: { displayId: 2779098405, displayPoint: { x: 960, y: 540 } } });
    expect(excluded).toEqual([true]);
    ctx.host.destroy();
    ctx.host.destroy();
    // Still excluded until the process has ended, since it may still be capturing.
    expect([excluded, child.killed]).toEqual([[true], true]);
    child.emit("exit", 0);
    expect(excluded).toEqual([true, false]);
  });

  it("rejects a start whose engine could not load for missing Windows media components with that code (plan 078)", async () => {
    const ctx = setup();
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4");
    await vi.advanceTimersByTimeAsync(0);
    ctx.children.at(-1)!.emit("exit", 4);
    await expect(start).rejects.toMatchObject({ name: "HostStartError", code: "media_components_missing" });
  });

  it("lets main make its window before the engine reads what it may capture (macOS lists only apps owning one)", async () => {
    const order: string[] = [];
    const ctx = setup("7", { beforeCapture: () => order.push(`before; ${ctx.children.at(-1)?.sent.length ?? 0} sent`) });
    const child = await started(ctx);
    expect(order).toEqual(["before; 0 sent"]);
    expect(child.sent[0]).toMatchObject({ type: "start" });
  });

  it("lets its windows back in after a bound when the process never reports its exit, unless a newer attempt excluded them", async () => {
    const excluded: boolean[] = [];
    const ctx = setup("7", { excludeOwnWindows: (on) => excluded.push(on) });
    await started(ctx);
    ctx.host.destroy();
    await vi.advanceTimersByTimeAsync(5000);
    expect(excluded).toEqual([true, false]);

    const first = await started(ctx);
    ctx.host.destroy();
    await started(ctx);
    first.emit("exit", 0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(excluded).toEqual([true, false, true, true]);
  });

  it("drops an earlier attempt's late release even after a later attempt was torn down", async () => {
    const excluded: boolean[] = [];
    const ctx = setup("7", { excludeOwnWindows: (on) => excluded.push(on) });
    const first = await started(ctx);
    ctx.host.destroy();
    const second = await started(ctx);
    ctx.host.destroy();
    // The first attempt's process ends while the second may still be capturing: windows stay out.
    first.emit("exit", 0);
    expect(excluded).toEqual([true, true]);
    second.emit("exit", 0);
    expect(excluded).toEqual([true, true, false]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(excluded).toEqual([true, true, false]);
  });

  it("lets its windows back in when the process exits during a session", async () => {
    const excluded: boolean[] = [];
    const ctx = setup("7", { excludeOwnWindows: (on) => excluded.push(on) });
    const child = await started(ctx);
    child.emit("exit", 1);
    expect(excluded).toEqual([true, false]);
    expect(ctx.failures).toEqual(["capture_host_crashed"]);
  });

  it("chooses the display while the process starts, and logs how long each took", async () => {
    let chosen = false;
    const children: Child[] = [];
    const logs: string[] = [];
    const host = new NativeCaptureHost({
      entryPath: "/e.js", addonPath: "/a.node", ownPids: () => [1], systemUi: () => ({ hide: SHOW_SYSTEM_UI }), log: (line) => logs.push(line),
      resolveDisplay: async () => { chosen = true; return "7"; },
      fork: () => { const child = new Child(); children.push(child); return child as unknown as UtilityProcess; },
    });
    const start = host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4");
    await vi.advanceTimersByTimeAsync(0);
    // Not ready yet, and the display is already chosen.
    expect(chosen).toBe(true);
    expect(children[0]!.sent).toEqual([]);
    children[0]!.deliver({ type: "ready" });
    await start;
    expect(children[0]!.sent[0]).toMatchObject({ type: "start", native: { displayId: 7 } });
    expect(logs.some((line) => /^capture host: timing: process ready \d+ ms, display chosen \d+ ms$/.test(line))).toBe(true);
  });

  it("rejects the start when choosing the display fails, after the process is ready", async () => {
    const children: Child[] = [];
    const host = new NativeCaptureHost({
      entryPath: "/e.js", addonPath: "/a.node", ownPids: () => [1], systemUi: () => ({ hide: SHOW_SYSTEM_UI }),
      resolveDisplay: async () => { throw new Error("no answer"); },
      fork: () => { const child = new Child(); children.push(child); return child as unknown as UtilityProcess; },
    });
    const start = host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4").catch((cause: Error) => cause);
    await vi.advanceTimersByTimeAsync(0);
    children[0]!.deliver({ type: "ready" });
    expect(await start).toMatchObject({ message: "no answer" });
  });

  it("reports a refused display as a start error the recorder's mapping explains", async () => {
    const ctx = setup("");
    const child = await started(ctx);
    expect(child.sent).toEqual([]);
    expect(ctx.messages.at(-1)).toMatchObject({ type: "error", sessionId: "s1", code: "capture_start_failed" });
  });

  it("rejects a start whose host never reports ready, and ends it", async () => {
    const ctx = setup();
    const start = ctx.host.start("s1", DEFAULT_QUALITY, "/out/a.recording.mp4").catch((cause: Error) => cause);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await start).toBeInstanceOf(Error);
    expect(ctx.children[0]!.killed).toBe(true);
  });

  it("drops malformed messages and passes valid ones on", async () => {
    const ctx = setup();
    const child = await started(ctx);
    child.deliver({ type: "progress", sessionId: "s1", bytes: -1 });
    child.deliver({ type: "progress", sessionId: "s1", bytes: 512 });
    expect(ctx.messages.filter((m) => m.type === "progress")).toEqual([{ type: "progress", sessionId: "s1", bytes: 512 }]);
    expect(ctx.logs.some((line) => line.includes("dropped malformed message"))).toBe(true);
  });

  it("keeps a stopped process until it finished the file, and hands the writer its report once", async () => {
    const excluded: boolean[] = [];
    const ctx = setup("7", { excludeOwnWindows: (on) => excluded.push(on) });
    const child = await started(ctx);
    const outcome = ctx.host.fileOutcome("/out/a.recording.mp4");
    child.deliver({ type: "stopped", sessionId: "s1" });
    // The recorder goes idle at `stopped` and tears the attempt down; capture has ended, so windows come back at once.
    ctx.host.destroy();
    expect([child.killed, excluded]).toEqual([false, [true, false]]);
    child.deliver({ type: "finished", sessionId: "s1", file: { bytes: 99, finalizeMs: 3 } });
    await expect(outcome).resolves.toEqual({ bytes: 99, finalizeMs: 3 });
    expect(child.killed).toBe(true);
    expect(ctx.logs).toContain("capture host: engine finished 99 bytes 3 ms after the stop, plain MP4");
    await expect(ctx.host.fileOutcome("/out/a.recording.mp4")).rejects.toThrow("never stopped a recording into this file");
  });

  it("gives the writer the engine's write error when the file could not be finished", async () => {
    const ctx = setup();
    const child = await started(ctx);
    child.deliver({ type: "stopped", sessionId: "s1" });
    ctx.host.destroy();
    child.deliver({ type: "writeError", sessionId: "s1", code: "disk_full", detail: "No space left" });
    await expect(ctx.host.fileOutcome("/out/a.recording.mp4")).rejects.toMatchObject({ name: "FileWriteError", code: "disk_full", filePath: "/out/a.recording.mp4" });
    expect(child.killed).toBe(true);
    // The recorder heard the stop already; the file's outcome is the writer's alone.
    expect(ctx.messages.map((m) => m.type)).toEqual(["ready", "stopped"]);
  });

  it("fails the file, not the session, when the process exits while finishing it", async () => {
    const ctx = setup();
    const child = await started(ctx);
    child.deliver({ type: "stopped", sessionId: "s1" });
    ctx.host.destroy();
    child.emit("exit", 11);
    await expect(ctx.host.fileOutcome("/out/a.recording.mp4")).rejects.toThrow("capture process exited with 11 before the file was finished");
    expect(ctx.failures).toEqual([]);
  });

  it("ends a process that never reports the file, after a bound past the engine's own", async () => {
    const ctx = setup();
    const child = await started(ctx);
    child.deliver({ type: "stopped", sessionId: "s1" });
    ctx.host.destroy();
    const outcome = expect(ctx.host.fileOutcome("/out/a.recording.mp4")).rejects.toThrow("did not finish the file within 150000 ms");
    await vi.advanceTimersByTimeAsync(149_000);
    expect(child.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    await outcome;
    expect(child.killed).toBe(true);
  });

  it("starts the next recording while the last one's file is still being finished", async () => {
    const ctx = setup();
    const first = await started(ctx);
    first.deliver({ type: "stopped", sessionId: "s1" });
    ctx.host.destroy();
    const start = ctx.host.start("s2", DEFAULT_QUALITY, "/out/b.recording.mp4");
    await vi.advanceTimersByTimeAsync(0);
    const second = ctx.children.at(-1)!;
    second.deliver({ type: "ready" });
    await start;
    expect([first.killed, second === first]).toEqual([false, false]);
    first.deliver({ type: "finished", sessionId: "s1", file: { bytes: 5, finalizeMs: 1 } });
    await expect(ctx.host.fileOutcome("/out/a.recording.mp4")).resolves.toMatchObject({ bytes: 5 });
    expect([first.killed, second.killed]).toEqual([true, false]);
  });

  it("has no file to hand over for an attempt torn down before it stopped", async () => {
    const ctx = setup();
    const child = await started(ctx);
    ctx.host.destroy();
    expect(child.killed).toBe(true);
    await expect(ctx.host.fileOutcome("/out/a.recording.mp4")).rejects.toThrow("never stopped a recording into this file");
  });

  it("reports a crash when the process exits during a session, and not after it ended", async () => {
    const ctx = setup();
    let child = await started(ctx);
    child.emit("exit", 9);
    expect(ctx.failures).toEqual(["capture_host_crashed"]);

    child = await started(ctx);
    child.deliver({ type: "stopped", sessionId: "s1" });
    child.emit("exit", 0);
    expect(ctx.failures).toEqual(["capture_host_crashed"]);
  });

  it("reports a host that stops answering pings while a session runs", async () => {
    const ctx = setup();
    const child = await started(ctx);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(child.sent.filter((m) => m.type === "ping")).toHaveLength(2);
    expect(ctx.failures).toEqual(["capture_host_unresponsive"]);
    expect(child.killed).toBe(true);
  });

  it("ends the process on destroy and refuses record afterwards", async () => {
    const ctx = setup();
    const child = await started(ctx);
    ctx.host.record("s1");
    expect(child.sent.at(-1)).toEqual({ type: "record", sessionId: "s1" });
    ctx.host.destroy();
    expect(child.killed).toBe(true);
    expect(() => ctx.host.record("s1")).toThrow();
  });

  it("logs the host's own output", async () => {
    const ctx = setup();
    const child = await started(ctx);
    child.stderr.emit("data", Buffer.from("engine could not be loaded\n"));
    expect(ctx.logs).toContain("capture host: engine could not be loaded");
  });

  it("keeps a line whole across output chunks, including a character split between them, and gives the last line at the end", () => {
    const stream = new EventEmitter();
    const lines: string[] = [];
    pipeLines(stream, (line) => lines.push(line));
    const text = Buffer.from("microphone: 麥克風 ready\ncapture host: timing frames=3\n\npartial");
    const split = text.indexOf(Buffer.from("風")) + 1;
    stream.emit("data", text.subarray(0, split));
    stream.emit("data", text.subarray(split, split + 30));
    expect(lines).toEqual(["microphone: 麥克風 ready"]);
    stream.emit("data", text.subarray(split + 30));
    expect(lines).toEqual(["microphone: 麥克風 ready", "capture host: timing frames=3"]);
    stream.emit("end");
    expect(lines).toEqual(["microphone: 麥克風 ready", "capture host: timing frames=3", "partial"]);
  });
});

describe("the bounds main and the engine keep, in their order (council review, 2026-12-03)", () => {
  it("waits for a finishing file longer than the engine's own bound, and fails a stall only after warning of it", async () => {
    const fs = await import("node:fs");
    const { RECORDING_HEALTH } = await import("./recording-health");
    // The engine's finish bound, read from its source with comments left out: main must outlast it, or a slow finish is
    // cut short as a hang. Exactly one live declaration, in seconds, or the test fails rather than read the wrong one.
    const core = fs.readFileSync(new URL("../../../native/capture/src/core/mod.rs", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const found = [...core.matchAll(/\bconst FINISH_TIMEOUT: Duration = Duration::from_secs\((\d+)\);/g)];
    expect(found, "one FINISH_TIMEOUT in seconds in native/capture/src/core/mod.rs").toHaveLength(1);
    const engineSeconds = Number(found[0]![1]);
    expect(engineSeconds).toBeGreaterThan(0);
    expect(FINISH_BOUND_MS).toBeGreaterThan(engineSeconds * 1000);
    expect(RECORDING_HEALTH.stallFailMs).toBeGreaterThan(RECORDING_HEALTH.stallWarnMs);
  });
});
