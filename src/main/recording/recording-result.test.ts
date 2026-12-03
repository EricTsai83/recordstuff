import { describe, expect, it, vi } from "vitest";
import { RecordingResults, failureGuidance, failureOutcome, failureReason, isPermissionFailure } from "./recording-result";
import type { RecordingFailure } from "../../shared/recording-result";
import { ERROR_CODES } from "../../shared/state";

const a: RecordingFailure = { id: "a", code: "disk_full", detail: "ENOSPC", occurredAt: "2026-09-24T12:00:00Z", outcome: "pending" };
const partial = { ...a, outcome: "partial" as const, partialPath: "/a.mp4" };
/** The copy as written, which the test's stat reports for any `recovered` path. */
const COPY = { ino: 7, dev: 1, size: 5 };
function effects() {
  return { stat: vi.fn(async (_file: string): Promise<{ isFile(): boolean; size: number; ino?: number; dev?: number; mtimeMs?: number; ctimeMs?: number }> => ({ isFile: (): boolean => true, size: 1 })), refresh: vi.fn(), notify: vi.fn(),
    settled: () => true, platform: "darwin" as NodeJS.Platform, reveal: vi.fn(), folder: vi.fn(async () => {}),
    permission: vi.fn(async () => {}), relaunch: vi.fn(async () => {}),
    inputPrivacy: vi.fn(async (_input: "microphone" | "camera") => true), inputSettings: vi.fn(async () => {}),
    recover: vi.fn(async (file: string): Promise<{ file: string; copy?: { ino: number; dev: number; size: number } } | { failed?: string }> =>
      ({ file: file.replace(/\.recording\.mp4$|\.mp4$/, " recovered.mp4"), copy: COPY })),
    trash: vi.fn(async (_file: string) => {}), log: vi.fn(), language: () => "en" as const };
}
it("notifies immediately only on pending and discards a stale asynchronous confirmation", async () => {
  const store = new RecordingResults(), io = effects();
  const pending = store.receive(a, io);
  expect(io.notify).toHaveBeenCalledExactlyOnceWith("disk_full");
  expect(store.current?.outcome).toBe("pending");
  await pending;
  let resolve!: (value: { isFile(): boolean; size: number }) => void;
  io.stat.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const old = store.receive(partial, io);
  await store.receive({ ...a, id: "b" }, io);
  resolve({ isFile: () => true, size: 1 });
  await old;
  expect(store.current?.id).toBe("b");
  expect(io.notify).toHaveBeenCalledTimes(2);
});
it.each(["missing", "empty", "directory"])("downgrades unconfirmed %s partial files and never repeats notification", async kind => {
  const store = new RecordingResults(), io = effects();
  await store.receive(a, io);
  io.stat.mockImplementation(async () => {
    if (kind === "missing") throw new Error("missing");
    return { isFile: () => kind !== "directory", size: 0 };
  });
  await store.receive(partial, io);
  expect(store.current).toMatchObject({ outcome: "unknown", acknowledged: false });
  expect(store.current?.partialPath).toBeUndefined();
  expect(io.notify).toHaveBeenCalledTimes(1);
});
it("rechecks reveal, downgrades a missing file and preserves acknowledgement", async () => {
  const store = new RecordingResults(), io = effects();
  store.update(partial); await store.acknowledge("a");
  expect(await store.act("a", "reveal", io)).toBe(true);
  expect(io.reveal).toHaveBeenCalledWith("/a.mp4");
  io.stat.mockRejectedValueOnce(new Error("unmounted"));
  expect(await store.act("a", "reveal", io)).toBe(false);
  expect(store.current).toMatchObject({ outcome: "unknown", acknowledged: true });
  expect(store.current?.partialPath).toBeUndefined();
});
it("refuses stale identities, pending destructive actions and recording recovery actions", async () => {
  const store = new RecordingResults(), io = effects();
  store.update(a);
  for (const action of ["acknowledge", "folder", "relaunch"] as const)
    expect(await store.act("a", action, io)).toBe(false);
  store.update(partial);
  expect(await store.act("old", "folder", io)).toBe(false);
  expect(await store.act("a", "folder", { ...io, settled: () => false })).toBe(false);
  expect(await store.act("a", "folder", io)).toBe(true);
  expect(io.folder).toHaveBeenCalledTimes(1);
  store.update({ ...a, code: "permission_denied" });
  expect(await store.act("a", "relaunch", io)).toBe(false);
  store.update({ ...a, code: "permission_denied", outcome: "empty" });
  expect(await store.act("a", "permission", { ...io, platform: "win32" })).toBe(false);
  expect(await store.act("a", "relaunch", io)).toBe(true);
});
it("keeps unread failure through cleanup and only acknowledges the exact settled result", async () => {
  const store = new RecordingResults();
  store.update(a);
  expect(await store.acknowledge("a")).toBe(false);
  store.update({ ...a, outcome: "partial", partialPath: "/a.recording.mp4" });
  expect(await store.acknowledge("other")).toBe(false);
  expect(store.current?.acknowledged).toBe(false);
  expect(await store.acknowledge("a")).toBe(true);
  expect(store.current?.partialPath).toBe("/a.recording.mp4");
  store.update({ ...a, outcome: "partial", partialPath: "/a.recording.mp4" });
  expect(store.current?.acknowledged).toBe(true);
  store.update({ ...a, id: "b" });
  expect(store.current?.acknowledged).toBe(false);
  expect(store.update({ ...a, outcome: "empty" })).toBe(true);
  expect(await store.acknowledge("a")).toBe(true);
  expect(store.current?.id).toBe("b");
});
it("distinguishes unknown from empty and does not promise recoverability", () => {
  expect(failureOutcome({ ...a, outcome: "unknown" }, "en")).toContain("Could not confirm");
  expect(failureOutcome({ ...a, outcome: "partial" }, "zh-TW")).toContain("可能無法播放");
  expect(failureGuidance("disk_full", "zh-TW")).toContain("釋放磁碟");
});
it("does not tell a Primary display failure to choose Primary display", () => {
  expect(failureGuidance("display_unavailable", "en")).toBe("Choose Primary display or another screen.");
  // A start that kept nothing has nothing to recover: the guidance does not say content was lost.
  expect([failureGuidance("capture_start_failed", "en"), failureGuidance("capture_start_failed", "zh-TW")]).toEqual([
    "Try again. If it keeps failing, choose a lower video quality or relaunch RecordStuff.", "請再試一次；若持續失敗，請選擇較低的影像品質，或重新啟動 RecordStuff。"]);
  expect([failureGuidance("no_display", "en"), failureGuidance("no_display", "zh-TW")]).toEqual([
    "Check that a display is connected and awake, then try again or choose another screen.",
    "請確認螢幕已連接且未進入睡眠後再試，或選擇其他螢幕。",
  ]);
});
it("tells a Mac too old to record to update, not to change settings or that content was lost", () => {
  expect([failureGuidance("unsupported_os_version", "en", "darwin"), failureGuidance("unsupported_os_version", "zh-TW", "darwin")])
    .toEqual(["Update macOS, then record again.", "請更新 macOS 後再錄影。"]);
});

it("names the Media Feature Pack and a restart for a Windows without media components, not a quality setting", () => {
  expect([failureGuidance("media_components_missing", "en", "win32"), failureGuidance("media_components_missing", "zh-TW", "win32")]).toEqual([
    "Install the Media Feature Pack from Optional features in Windows Settings, then restart Windows and record again.",
    "請在 Windows 設定的「選用功能」安裝 Media Feature Pack，重新啟動 Windows 後再錄影。",
  ]);
});

it("names both causes of missing system audio on macOS, a very busy Mac first, and keeps the permission actions", () => {
  expect(failureReason("no_audio_track", "en")).toBe("System audio was unavailable at start, so nothing was recorded.");
  expect(failureReason("no_audio_track", "zh-TW")).toBe("開始時無法取得系統聲音，未錄到任何內容");
  const en = failureGuidance("no_audio_track", "en", "darwin");
  expect(en.indexOf("Heavy load")).toBeLessThan(en.indexOf("System Settings"));
  expect(en).toContain("then relaunch");
  expect(failureGuidance("no_audio_track", "zh-TW", "darwin")).toContain("負載過重");
  // A missing permission grant keeps its own guidance; other platforms keep the device hint.
  expect(failureGuidance("permission_denied", "en", "darwin")).toBe("Check recording permissions in System Settings. Relaunch if access was recently granted.");
  // Windows loopback records the default playback device (plan 064); other platforms keep the device hint.
  expect(failureGuidance("no_audio_track", "en", "win32")).toContain("default playback device");
  expect(failureGuidance("no_audio_track", "zh-TW", "win32")).toBe("系統聲音取自預設的播放裝置。請確認已連接播放裝置，並在 Windows 音效設定中啟用後再試。");
  expect(failureGuidance("no_audio_track", "en", "linux")).toContain("audio devices");
  expect(failureGuidance("permission_denied", "en", "win32")).toContain("audio devices");
  expect(isPermissionFailure("no_audio_track")).toBe(true);
});

it("opens a missing input's privacy page or Recording settings, and refuses them for other failures and pages the system lacks (2026-10-31)", async () => {
  const store = new RecordingResults(), io = effects();
  const failure = (id: string, code: "microphone_unavailable" | "camera_unavailable" | "disk_full") =>
    ({ id, occurredAt: "2026-10-31T12:00:00Z", code, detail: "", outcome: "empty" as const, acknowledged: false });
  // Each arrives pending, as the recorder reports it, then settles.
  for (const [id, code] of [["mic", "microphone_unavailable"], ["cam", "camera_unavailable"], ["disk", "disk_full"]] as const) {
    store.update({ ...failure(id, code), outcome: "pending" });
    store.update(failure(id, code));
  }
  expect(await store.act("mic", "inputPrivacy", io)).toBe(true);
  expect(await store.act("cam", "inputPrivacy", io)).toBe(true);
  expect(io.inputPrivacy.mock.calls).toEqual([["microphone"], ["camera"]]);
  expect(await store.act("mic", "inputSettings", io)).toBe(true);
  expect(io.inputSettings).toHaveBeenCalledTimes(1);
  expect([await store.act("disk", "inputPrivacy", io), await store.act("disk", "inputSettings", io)]).toEqual([false, false]);
  // Windows: the camera's page opens, the microphone has none RecordStuff opens.
  const windows = { ...io, platform: "win32" as NodeJS.Platform };
  expect([await store.act("cam", "inputPrivacy", windows), await store.act("mic", "inputPrivacy", windows)]).toEqual([true, false]);
  expect(io.inputPrivacy).toHaveBeenCalledTimes(3);
  // A page that did not open is said to the row (review F1).
  io.inputPrivacy.mockResolvedValueOnce(false);
  expect(await store.act("mic", "inputPrivacy", io)).toBe(false);
  // They only open a page: a recording under way and a record still pending hold neither (review F2).
  const recording = { ...io, settled: () => false };
  expect([await store.act("mic", "inputPrivacy", recording), await store.act("mic", "inputSettings", recording)]).toEqual([true, true]);
  store.update({ ...failure("cam2", "camera_unavailable"), outcome: "pending" });
  expect([await store.act("cam2", "inputPrivacy", io), await store.act("cam2", "inputSettings", io)]).toEqual([true, true]);
});

it("explains an unavailable microphone on each platform, with turning it off as the way to record without it (plan 074)", () => {
  expect(failureReason("microphone_unavailable", "en")).toBe("The microphone was unavailable, so recording did not start.");
  expect(failureReason("microphone_unavailable", "zh-TW")).toBe("麥克風無法使用，因此沒有開始錄影");
  expect(failureGuidance("microphone_unavailable", "en", "darwin")).toContain("System Settings → Privacy & Security → Microphone");
  expect(failureGuidance("microphone_unavailable", "en", "win32")).toContain("Settings → Privacy & security → Microphone");
  for (const platform of ["darwin", "win32"] as const) expect(failureGuidance("microphone_unavailable", "en", platform)).toContain("turn Microphone off");
  expect(failureGuidance("microphone_unavailable", "zh-TW", "darwin")).toContain("關閉「麥克風」");
  // Not a screen-permission failure: its Open System Settings would open the wrong pane.
  expect(isPermissionFailure("microphone_unavailable")).toBe(false);
  expect(failureReason("camera_unavailable", "en")).toBe("The camera was unavailable, so recording did not start.");
  expect(failureReason("camera_unavailable", "zh-TW")).toBe("相機無法使用，因此沒有開始錄影");
  expect(failureGuidance("camera_unavailable", "en", "darwin")).toContain("System Settings → Privacy & Security → Camera");
  expect(failureGuidance("camera_unavailable", "en", "win32")).toContain("Settings → Privacy & security → Camera");
  for (const platform of ["darwin", "win32"] as const) expect(failureGuidance("camera_unavailable", "en", platform)).toContain("turn Camera off");
  expect(failureGuidance("camera_unavailable", "zh-TW", "darwin")).toContain("關閉「相機」");
  expect(isPermissionFailure("camera_unavailable")).toBe(false);
});

it("does not relaunch again for a restored permission error unless current permission needs it", async () => {
  const io = effects();
  const store = new RecordingResults({ load: async () => [{ ...a, code: "permission_denied", outcome: "empty", acknowledged: false }], save: async () => {} });
  await store.ready;
  expect(await store.act("a", "relaunch", io)).toBe(false);
  expect(io.relaunch).not.toHaveBeenCalled();
  expect(await store.act("a", "relaunch", { ...io, needsRelaunch: () => true })).toBe(true);
});

it("retains two failures independently, including late cleanup and exact-ID reveal", async () => {
  const results = new RecordingResults(), io = effects();
  await results.receive(a, io);
  let finish!: (value: { isFile(): boolean; size: number }) => void;
  io.stat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const cleanup = results.receive(partial, io);
  await results.receive({ ...a, id: "b" }, io);
  await results.receive({ ...a, id: "b", outcome: "empty" }, io);
  finish({ isFile: () => true, size: 10 }); await cleanup;
  expect(results.all.map(r => [r.id, r.outcome])).toEqual([["b", "empty"], ["a", "partial"]]);
  expect(await results.acknowledge("b")).toBe(true);
  expect(results.all[1]?.acknowledged).toBe(false);
  expect(await results.act("a", "reveal", io)).toBe(true);
  expect(io.reveal).toHaveBeenCalledWith("/a.mp4");
});
it("keeps every unread failure but only the latest twenty acknowledged records", async () => {
  const results = new RecordingResults();
  results.update(a); results.update({ ...a, outcome: "empty" });
  for (let i = 0; i < 25; i++) {
    results.update({ ...a, id: String(i) }); results.update({ ...a, id: String(i), outcome: "empty" });
    expect(await results.acknowledge(String(i))).toBe(true);
  }
  expect(results.all).toHaveLength(21);
  expect(results.all.at(-1)).toMatchObject({ id: "a", acknowledged: false });
  expect(results.all[0]?.id).toBe("24");
  expect(results.all[19]?.id).toBe("5");
  expect(await results.acknowledge("a")).toBe(true);
  expect(results.all).toHaveLength(20);
  expect(results.all.at(-1)).toMatchObject({ id: "a", acknowledged: true, acknowledgedAt: expect.any(String) });
  expect(results.all.some(r => r.id === "5")).toBe(false);
});
it("removes only acknowledged metadata and rejects late cleanup or reveal after removal", async () => {
  const results = new RecordingResults(), io = effects();
  results.update(partial);
  expect(await results.act("a", "remove", io)).toBe(false);
  await results.acknowledge("a");
  let finish!: (value: { isFile(): boolean; size: number }) => void;
  io.stat.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const reveal = results.act("a", "reveal", io);
  expect(await results.act("a", "remove", io)).toBe(true);
  finish({ isFile: () => true, size: 10 });
  expect(await reveal).toBe(false);
  expect(io.reveal).not.toHaveBeenCalled();
  expect(results.update(partial)).toBe(false);
  expect(results.all).toEqual([]);
});

it("joins a duplicate submission and refuses a conflicting action on the same row while it waits", async () => {
  let release!: () => void;
  const save = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  const results = new RecordingResults({ load: async () => [], save }), io = effects();
  await results.ready;
  results.update({ ...a, outcome: "empty" });
  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1)); release();
  await results.persist();
  const first = results.act("a", "acknowledge", io), second = results.act("a", "acknowledge", io);
  expect(await results.act("a", "remove", io)).toBe(false);
  expect(results.current).toMatchObject({ acknowledged: false, saving: "acknowledge" });
  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2)); release();
  expect(await first).toBe(true); expect(await second).toBe(true);
  expect(save).toHaveBeenCalledTimes(2);
  expect(results.current).toMatchObject({ acknowledged: true });
  expect(results.current?.saving).toBeUndefined();
});

it("Traditional Chinese failure reasons end without 。, since they also head a row (plan 035 D1)", () => {
  for (const code of ERROR_CODES) {
    expect(failureReason(code, "zh-TW"), code).not.toMatch(/[。．.]$/);
    expect(failureReason(code, "en"), code).not.toMatch(/\s$/);
  }
});

describe("action log (plan 047)", () => {
  const empty = { ...a, outcome: "empty" as const };
  /** Storage whose saves can fail or wait at a gate until it opens. */
  function logged(options: { fail?: () => Error | undefined } = {}) {
    const logs: string[] = [];
    let gate: { promise: Promise<void>; open: () => void } | undefined;
    const store = new RecordingResults({ load: async () => [], save: async () => {
      if (gate) await gate.promise;
      const error = options.fail?.();
      if (error) throw error;
    } }, message => logs.push(message));
    return {
      store,
      lines: () => logs.filter(line => line.startsWith("recording result:")),
      hold: () => { let open!: () => void; gate = { promise: new Promise<void>(resolve => { open = resolve; }), open }; },
      release: () => { gate?.open(); gate = undefined; },
    };
  }

  it("logs a saved acknowledgement, removal and retry with the record ID and no path or detail", async () => {
    const h = logged(), io = effects();
    await h.store.ready;
    h.store.update({ ...partial, detail: "ENOSPC: secret detail" });
    await h.store.persist();
    expect(await h.store.act("a", "acknowledge", io)).toBe(true);
    expect(await h.store.act("a", "retry", io)).toBe(true);
    expect(await h.store.act("a", "remove", io)).toBe(true);
    expect(h.lines()).toEqual(["recording result: acknowledge a saved", "recording result: retry a saved", "recording result: remove a saved"]);
    expect(h.lines().join("\n")).not.toMatch(/\/a\.mp4|secret|ENOSPC/);
  });

  it("logs a failed save with its storage error class", async () => {
    let failing: Error | undefined = new Error("EIO");
    const h = logged({ fail: () => failing }), io = effects();
    await h.store.ready;
    h.store.update(empty);
    expect(await h.store.act("a", "acknowledge", io)).toBe(false);
    expect(h.lines()).toEqual(["recording result: acknowledge a failed (io)"]);
    failing = undefined;
    expect(await h.store.act("a", "retry", io)).toBe(true);
    expect(h.lines().at(-1)).toBe("recording result: retry a saved");
  });

  it("logs refusals: a pending row, a row not reviewed, another action in flight and an unknown ID", async () => {
    const h = logged(), io = effects();
    await h.store.ready;
    h.store.update(a);
    expect(await h.store.act("a", "acknowledge", io)).toBe(false);
    expect(await h.store.act("a", "remove", io)).toBe(false);
    h.store.update(empty);
    expect(await h.store.act("a", "remove", io)).toBe(false);
    expect(await h.store.act("missing", "acknowledge", io)).toBe(false);
    expect(await h.store.act("a", "acknowledge", io)).toBe(true);
    h.hold();
    const removing = h.store.act("a", "remove", io);
    expect(await h.store.act("a", "acknowledge", io)).toBe(false);
    h.release();
    expect(await removing).toBe(true);
    expect(h.lines()).toEqual([
      "recording result: acknowledge a refused (pending record)",
      "recording result: remove a refused (pending record)",
      "recording result: remove a refused (not reviewed)",
      "recording result: acknowledge missing refused (unknown record)",
      "recording result: acknowledge a saved",
      "recording result: acknowledge a refused (remove in flight)",
      "recording result: remove a saved",
    ]);
  });

  it("logs an action that waits for a durable save when it settles, not when it is chosen", async () => {
    const h = logged(), io = effects();
    await h.store.ready;
    h.store.update(empty);
    await h.store.persist();
    h.hold();
    const acknowledging = h.store.act("a", "acknowledge", io);
    await vi.waitFor(() => expect(io.refresh).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.lines()).toEqual([]);
    h.release();
    expect(await acknowledging).toBe(true);
    expect(h.lines()).toEqual(["recording result: acknowledge a saved"]);
  });
});

describe("rows a launch sentinel keeps (an unreadable history)", () => {
  const interrupted: RecordingFailure = { id: "interrupted-s1", code: "app_terminated", detail: "", occurredAt: "2026-10-05T00:00:00Z",
    outcome: "unknown", recordingPath: "/s1.recording.mp4", previouslyPartial: true };
  it("neither prompts at quit nor warns that a row its sentinel keeps is lost, until it is saved", async () => {
    // A history from a newer version: it loads as unreadable and is never overwritten.
    let blocked = true;
    const store = new RecordingResults({ load: async () => [], save: async () => { if (blocked) throw new Error("EACCES"); }, get loadIssue() { return blocked; } },
      () => {}, () => {}, [60_000]);
    const io = effects();
    io.stat.mockRejectedValue(new Error("missing"));
    expect(await store.restore(io.stat, io.refresh, [interrupted])).toBe(false);
    expect([store.unsaved().map(row => row.id), store.all[0]!.persistenceFailed]).toEqual([["interrupted-s1"], "blocked"]);
    store.hold(["interrupted-s1"]);
    expect([store.unsaved(), store.all[0]!.persistenceFailed]).toEqual([[], undefined]);
    expect(await store.flush(50)).toBe("safe");
    store.close();
  });
});

describe("recovering a partial recording (2026-12-03)", () => {
  const cut = { ...partial, partialPath: "/Movies/a.recording.mp4" };
  /** The partial's identity: the same file unless `replaced` says it was swapped for another under its name. */
  const identified = (io: ReturnType<typeof effects>, replaced = () => false) =>
    io.stat.mockImplementation(async (file: string) => (file.includes("recovered") || file === "/Movies/a.mp4"
      ? { isFile: () => true, ...COPY } : { isFile: () => true, size: 1, ino: replaced() ? 2 : 1, dev: 1 }) as never);
  it("claims the row at once, says it is recovering, then where it went, and moves the partial to the Trash", async () => {
    const store = new RecordingResults(), io = effects();
    identified(io);
    store.update(cut);
    let finish!: (outcome: { file: string; copy: typeof COPY }) => void;
    io.recover.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const acting = store.act("a", "recover", io);
    // A second request before the first's checks finish finds the row busy.
    expect(await store.act("a", "recover", io)).toBe(false);
    await vi.waitFor(() => expect(io.recover).toHaveBeenCalledOnce());
    expect(store.current?.recovering).toBe(true);
    finish({ file: "/Movies/a.mp4", copy: COPY } as never);
    expect(await acting).toBe(true);
    expect(io.recover).toHaveBeenCalledExactlyOnceWith("/Movies/a.recording.mp4");
    expect(io.trash).toHaveBeenCalledExactlyOnceWith("/Movies/a.recording.mp4");
    expect(store.current).toMatchObject({ outcome: "unknown", recoveredPath: "/Movies/a.mp4" });
    expect(store.current?.partialPath).toBeUndefined();
    expect(store.current?.recordingPath).toBeUndefined();
    expect(store.current?.recovering).toBeUndefined();
    expect(failureOutcome(store.current!, "en")).toBe("Recovered as a.mp4. The partial recording was moved to the Trash.");
    expect(await store.act("a", "reveal", io)).toBe(true);
    expect(io.reveal).toHaveBeenCalledWith("/Movies/a.mp4");
  });
  it("saves where the copy went before anything goes to the Trash, and keeps the partial when that save fails", async () => {
    const saves: Array<Array<{ recoveredPath?: string; recordingPath?: string }>> = [];
    let failing = false;
    const store = new RecordingResults({ load: async () => [], save: async (rows) => { if (failing) throw new Error("ENOSPC"); saves.push(rows.map((r) => ({ ...r }))); } }, () => {}, () => {}, []);
    const io = effects();
    identified(io);
    store.update(cut);
    io.trash.mockImplementationOnce(async () => { expect(saves.at(-1)?.[0]).toMatchObject({ recoveredPath: "/Movies/a recovered.mp4", recordingPath: "/Movies/a.recording.mp4" }); });
    expect(await store.act("a", "recover", io)).toBe(true);
    expect(io.trash).toHaveBeenCalledOnce();
    expect(saves.at(-1)?.[0]?.recordingPath).toBeUndefined();
    const other = new RecordingResults({ load: async () => [], save: async () => { if (failing) throw new Error("ENOSPC"); } }, () => {}, () => {}, []), io2 = effects();
    identified(io2);
    other.update(cut);
    failing = true;
    expect(await other.act("a", "recover", io2)).toBe(true);
    expect(io2.trash).not.toHaveBeenCalled();
    expect(other.current).toMatchObject({ recoveredPath: "/Movies/a recovered.mp4", recordingPath: "/Movies/a.recording.mp4" });
  });
  it("leaves a partial replaced under its name meanwhile, and one the Trash refuses, and says so", async () => {
    for (const how of ["replaced", "refused"] as const) {
      const store = new RecordingResults(), io = effects();
      let swapped = false;
      identified(io, () => swapped);
      store.update(cut);
      io.recover.mockImplementationOnce(async () => { swapped = how === "replaced"; return { file: "/Movies/a.mp4", copy: COPY }; });
      if (how === "refused") io.trash.mockRejectedValueOnce(new Error("no Trash on this volume"));
      expect(await store.act("a", "recover", io)).toBe(true);
      if (how === "replaced") expect(io.trash).not.toHaveBeenCalled();
      expect(store.current).toMatchObject({ outcome: "unknown", recoveredPath: "/Movies/a.mp4", recordingPath: "/Movies/a.recording.mp4" });
      expect(failureOutcome(store.current!, "en")).toBe("Recovered as a.mp4. The partial recording could not be moved to the Trash.");
    }
  });
  it("keeps the partial when its copy went or changed after it was published, or the partial was rewritten in place", async () => {
    for (const how of ["copy gone", "copy replaced", "copy rewritten", "partial rewritten"] as const) {
      const store = new RecordingResults(), io = effects();
      store.update(cut);
      let saved = false;
      io.stat.mockImplementation(async (file: string) => {
        const late = saved;
        if (file.endsWith("recovered.mp4")) {
          if (late && how === "copy gone") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return { isFile: () => true, size: 5, ino: late && how === "copy replaced" ? 9 : 7, dev: 1, mtimeMs: late && how === "copy rewritten" ? 2 : 1, ctimeMs: 1 } as never;
        }
        return { isFile: () => true, size: 1, ino: 1, dev: 1, mtimeMs: late && how === "partial rewritten" ? 2 : 1, ctimeMs: 1 } as never;
      });
      io.recover.mockImplementationOnce(async (file: string) => ({ file: file.replace(/\.recording\.mp4$/, " recovered.mp4"), copy: { ino: 7, dev: 1, size: 5, mtimeMs: 1 } }));
      const persist = store.persist.bind(store);
      store.persist = async () => { const done = await persist(); saved = true; return done; };
      expect(await store.act("a", "recover", io)).toBe(true);
      expect(io.trash, how).not.toHaveBeenCalled();
      // A copy that is not the one written leaves the row partial, to recover again; a partial that changed keeps both named.
      if (how === "partial rewritten") expect(store.current, how).toMatchObject({ recoveredPath: "/Movies/a recovered.mp4", recordingPath: "/Movies/a.recording.mp4" });
      else {
        expect(store.current, how).toMatchObject({ outcome: "partial", partialPath: "/Movies/a.recording.mp4",
          recoverFailure: "The recovered copy changed before the partial recording could be moved. Recover it again." });
        expect(store.current?.recoveredPath, how).toBeUndefined();
      }
    }
  });
  it("never undoes a recovery whose copy only could not be checked, and reopens one whose copy went even when the history could not be saved", async () => {
    vi.useFakeTimers();
    try {
      const store = new RecordingResults(), io = effects();
      store.update(cut);
      let saved = false;
      io.stat.mockImplementation(async (file: string) => {
        if (file.includes("recovered") && saved) return await new Promise(() => {});
        return (file.includes("recovered") ? { isFile: () => true, ...COPY } : { isFile: () => true, size: 1, ino: 1, dev: 1 }) as never;
      });
      const persist = store.persist.bind(store);
      store.persist = async () => { const done = await persist(); saved = true; return done; };
      const acting = store.act("a", "recover", io);
      await vi.advanceTimersByTimeAsync(4000);
      expect(await acting).toBe(true);
      expect(io.trash).not.toHaveBeenCalled();
      expect(store.current).toMatchObject({ recoveredPath: "/Movies/a recovered.mp4", recordingPath: "/Movies/a.recording.mp4" });
    } finally {
      vi.useRealTimers();
    }
    const failing = new RecordingResults({ load: async () => [], save: async () => { throw new Error("ENOSPC"); } }, () => {}, () => {}, []), io = effects();
    failing.update(cut);
    let gone = false;
    io.stat.mockImplementation(async (file: string) => {
      if (file.includes("recovered")) { if (gone) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return { isFile: () => true, ...COPY } as never; }
      return { isFile: () => true, size: 1, ino: 1, dev: 1 } as never;
    });
    io.recover.mockImplementationOnce(async () => { gone = true; return { file: "/Movies/a recovered.mp4", copy: COPY }; });
    expect(await failing.act("a", "recover", io)).toBe(true);
    expect(io.trash).not.toHaveBeenCalled();
    expect(failing.current).toMatchObject({ outcome: "partial", partialPath: "/Movies/a.recording.mp4" });
  });
  it("checks the partial last, right before the Trash: one replaced while its copy is checked stays", async () => {
    const store = new RecordingResults(), io = effects();
    store.update(cut);
    let replaced = false;
    io.stat.mockImplementation(async (file: string) => {
      if (file.includes("recovered")) { replaced = true; return { isFile: () => true, ...COPY } as never; }
      return { isFile: () => true, size: 1, ino: replaced ? 2 : 1, dev: 1 } as never;
    });
    expect(await store.act("a", "recover", io)).toBe(true);
    expect(io.trash).not.toHaveBeenCalled();
    expect(store.current).toMatchObject({ recordingPath: "/Movies/a.recording.mp4" });
  });
  it("never moves the partial when the copy's identity is not known", async () => {
    const store = new RecordingResults(), io = effects();
    identified(io);
    store.update(cut);
    io.recover.mockResolvedValueOnce({ file: "/Movies/a.mp4" });
    expect(await store.act("a", "recover", io)).toBe(true);
    expect(io.trash).not.toHaveBeenCalled();
    expect(store.current).toMatchObject({ outcome: "partial", partialPath: "/Movies/a.recording.mp4" });
  });
  it("keeps the row partial with the reason when the recovery is refused or fails, and without one when it is cancelled", async () => {
    const store = new RecordingResults(), io = effects();
    identified(io);
    store.update(cut);
    io.recover.mockResolvedValueOnce({ failed: "Another copy is being saved. Try again when it finishes." });
    expect(await store.act("a", "recover", io)).toBe(true);
    expect(store.current).toMatchObject({ outcome: "partial", partialPath: "/Movies/a.recording.mp4", recoverFailure: "Another copy is being saved. Try again when it finishes." });
    expect(store.current?.recovering).toBeUndefined();
    io.recover.mockResolvedValueOnce({});
    expect(await store.act("a", "recover", io)).toBe(true);
    expect(store.current?.recoverFailure).toBeUndefined();
    expect(io.trash).not.toHaveBeenCalled();
  });
  it("keeps the partial when the saved history does not hold the copy, as when the row was trimmed meanwhile", async () => {
    const store = new RecordingResults({ load: async () => [], save: async () => {} }, () => {}, () => {}, []), io = effects();
    identified(io);
    store.update(cut);
    expect(await store.acknowledge("a")).toBe(true);
    io.recover.mockImplementationOnce(async () => { expect(await store.remove("a")).toBe(true); return { file: "/Movies/a.mp4", copy: COPY }; });
    expect(await store.act("a", "recover", io)).toBe(true);
    expect(io.trash).not.toHaveBeenCalled();
  });
  it("keeps the partial when the row leaves the saved history while its last check runs, or that check does not answer", async () => {
    for (const how of ["removed", "silent"] as const) {
      vi.useFakeTimers();
      try {
        const store = new RecordingResults({ load: async () => [], save: async () => {} }, () => {}, () => {}, []), io = effects();
        store.update(cut);
        expect(await store.acknowledge("a")).toBe(true);
        let checks = 0;
        io.stat.mockImplementation(async () => {
          checks++;
          if (checks === 2) {
            if (how === "removed") await store.remove("a");
            else await new Promise(() => {});
          }
          return { isFile: () => true, size: 1, ino: 1, dev: 1 } as never;
        });
        const acting = store.act("a", "recover", io);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await acting).toBe(true);
        expect(io.trash, how).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    }
  });
  it("lets a Show partial recording that ends after a recovery leave the recovered row as it is", async () => {
    const store = new RecordingResults(), io = effects();
    identified(io);
    store.update(cut);
    let answer!: () => void;
    io.stat.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ isFile: () => false, size: 0 } as never); }));
    const revealing = store.act("a", "reveal", io);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    expect(await store.act("a", "recover", io)).toBe(true);
    answer();
    expect(await revealing).toBe(false);
    expect(store.current).toMatchObject({ outcome: "unknown", recoveredPath: "/Movies/a recovered.mp4" });
  });
  it("leaves the row to try again when the partial could not be read, and makes it unknown only once it is gone", async () => {
    const store = new RecordingResults(), io = effects();
    store.update(cut);
    io.stat.mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
    expect(await store.act("a", "recover", io)).toBe(true);
    expect(store.current).toMatchObject({ outcome: "partial", recoverFailure: "The partial recording could not be read. Try again." });
    io.stat.mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    expect(await store.act("a", "recover", io)).toBe(false);
    expect(store.current?.outcome).toBe("unknown");
    expect(io.recover).not.toHaveBeenCalled();
  });
  it("leaves the row to try again when the partial's volume does not answer", async () => {
    vi.useFakeTimers();
    try {
      const store = new RecordingResults(), io = effects();
      store.update(cut);
      io.stat.mockImplementationOnce(() => new Promise(() => {}));
      const acting = store.act("a", "recover", io);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await acting).toBe(true);
      expect(store.current).toMatchObject({ outcome: "partial", recoverFailure: "The partial recording's volume did not answer. Try again." });
      expect(store.current?.recovering).toBeUndefined();
      expect(io.recover).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("is refused while a recording is settling, and makes a partial gone meanwhile unknown", async () => {
    const store = new RecordingResults(), io = effects();
    store.update(cut);
    expect(await store.act("a", "recover", { ...io, settled: () => false })).toBe(false);
    io.stat.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
    expect(await store.act("a", "recover", io)).toBe(false);
    expect(store.current?.outcome).toBe("unknown");
    expect(store.current?.recovering).toBeUndefined();
    expect(io.recover).not.toHaveBeenCalled();
  });
});
