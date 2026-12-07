import { describe, expect, it, vi } from "vitest";
import type { CameraDevice, MicrophoneDevice } from "../../shared/protocol";
import { DeviceLists, type DeviceListsDeps } from "./device-lists";

const mic: MicrophoneDevice = { id: "mic", name: "MacBook Pro Microphone", default: true };
const cam: CameraDevice = { id: "cam", name: "FaceTime HD Camera", default: true };

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function setup(overrides: Partial<DeviceListsDeps> = {}) {
  const order: string[] = [];
  const deps = {
    listMicrophones: vi.fn(async () => { order.push("microphones"); return [mic]; }),
    listCameras: vi.fn(async () => { order.push("cameras"); return [cam]; }),
    allowed: vi.fn(() => true),
    cameraAvailable: vi.fn(() => true),
    changed: vi.fn(),
    log: vi.fn(),
    ...overrides,
  };
  return { lists: new DeviceLists(deps), deps, order };
}

describe("DeviceLists", () => {
  it("lists only the inputs that are on, with Settings closed, and nothing while a session runs (plan 097)", async () => {
    const both = setup();
    await both.lists.refreshInUse({ microphone: true, camera: true });
    expect(both.order).toEqual(["microphones", "cameras"]);
    expect([both.lists.microphones, both.lists.cameras]).toEqual([[mic], [cam]]);
    const camera = setup();
    await camera.lists.refreshInUse({ microphone: false, camera: true });
    expect(camera.order, "the microphone off: not listed").toEqual(["cameras"]);
    const none = setup();
    await none.lists.refreshInUse({ microphone: false, camera: false });
    expect(none.order).toEqual([]);
    const busy = setup({ allowed: vi.fn(() => false) });
    await busy.lists.refreshInUse({ microphone: true, camera: true });
    expect(busy.order, "a recording runs: nothing listed").toEqual([]);
  });

  it("lists each kind once at a time: a second request waits for the listing in flight", async () => {
    const pending = deferred<MicrophoneDevice[]>();
    const { lists, deps } = setup({ listMicrophones: vi.fn(() => pending.promise) });
    const first = lists.refreshMicrophones(), second = lists.refreshMicrophones();
    expect(second).toBe(first);
    pending.resolve([mic]);
    await first;
    expect(deps.listMicrophones).toHaveBeenCalledOnce();
    expect(lists.microphones).toEqual([mic]);
    expect(deps.changed).toHaveBeenCalledOnce();
  });

  it("takes the kinds in turn, and a listing that fails leaves the next its turn", async () => {
    const pending = deferred<MicrophoneDevice[]>();
    const { lists, deps, order } = setup({ listMicrophones: vi.fn(() => { order.push("microphones"); return pending.promise; }) });
    lists.refresh();
    await Promise.resolve();
    expect(order).toEqual(["microphones"]);
    pending.reject(new Error("no audio media type"));
    await lists.refreshCameras();
    expect(order).toEqual(["microphones", "cameras"]);
    expect([lists.microphones, lists.cameras]).toEqual([undefined, [cam]]);
    expect(deps.log).toHaveBeenCalledWith("microphone: the inputs could not be listed: no audio media type");
  });

  it("forgets the last cameras when a listing fails, so an empty list always means none connected (2026-12-07)", async () => {
    const listCameras = vi.fn<DeviceListsDeps["listCameras"]>(async () => []);
    const log = vi.fn<(message: string) => void>();
    const { lists } = setup({ listCameras, log });
    await lists.refreshCameras();
    expect(lists.cameras).toEqual([]);
    // Said once as it changes, for a log a tester sends.
    await lists.refreshCameras();
    expect(log.mock.calls.filter(([line]) => line === "camera: none connected")).toHaveLength(1);
    // Ended by a session starting (no longer allowed): the last list stands.
    let allowed = true;
    const ended = setup({ listCameras, allowed: () => allowed });
    await ended.lists.refreshCameras();
    allowed = false;
    listCameras.mockRejectedValueOnce(new Error("a recording started before the inputs were listed"));
    await ended.lists.refreshCameras().catch(() => undefined);
    expect(ended.lists.cameras).toEqual([]);
    listCameras.mockRejectedValueOnce(new Error("camera_unavailable|the cameras could not be listed"));
    await lists.refreshCameras();
    expect(lists.cameras).toBeUndefined();
  });

  it("lists nothing while a session runs, and no cameras where the engine records none", async () => {
    const locked = setup({ allowed: () => false });
    await locked.lists.refreshMicrophones();
    await locked.lists.search();
    expect(locked.deps.listMicrophones).not.toHaveBeenCalled();
    expect(locked.lists.searching).toBe(false);
    const noCamera = setup({ cameraAvailable: () => false });
    await noCamera.lists.refreshCameras();
    expect(noCamera.deps.listCameras).not.toHaveBeenCalled();
  });

  it("shows Searching… while a search lists the inputs, and takes the monitor's list as it changes", async () => {
    const pending = deferred<MicrophoneDevice[]>();
    const { lists, deps } = setup({ listMicrophones: vi.fn(() => pending.promise) });
    const search = lists.search();
    expect(lists.searching).toBe(true);
    await lists.search();
    expect(deps.listMicrophones).toHaveBeenCalledOnce();
    pending.resolve([mic]);
    await search;
    expect([lists.searching, lists.microphones]).toEqual([false, [mic]]);
    lists.setMicrophones([]);
    expect(lists.microphones).toEqual([]);
    expect(deps.changed).toHaveBeenCalledTimes(4);
  });
});
