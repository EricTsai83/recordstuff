import { describe, expect, it } from "vitest";
import { DEFAULT_QUALITY } from "../../shared/quality";
import type { RecordingState } from "../../shared/state";
import { DEFAULT_HOTKEY } from "../../shared/hotkey";
import {
  trayHintNotification,
  updateAvailableNotification,
  hotkeyRegistrationFailedNotification,
  microphoneDeniedNotification,
  cameraDeniedNotification,
  cameraLostNotification,
  cameraNotReadyNotification,
  microphoneLostNotification,
  recordingFailureNotification,
  savedNotification,
  recordMenu,
  trayModel,
  sourcesPopup,
  type TrayMenuItem,
} from "./tray-model";
import type { AppContext } from "../app/ui-model";
import { startProblems } from "../settings/model/inputs";

const mac: AppContext = {
  platform: "darwin",
  language: "zh-TW",
  outputDir: "/Users/eric/Movies/RecordStuff",
  homeDir: "/Users/eric",
  quality: DEFAULT_QUALITY,
  countdown: 3, countdownSound: true,
  hotkey: { ...DEFAULT_HOTKEY, registered: true },
  updates: { state: { kind: "idle" }, enabled: true },
  notifications: true,
  displays: [], display: { kind: "primary" },
  // On, so the menus below show no Start editable recording; "idle" covers the setting off.
  editableRecording: true,
};
const win: AppContext = {
  platform: "win32",
  // As mac's: the two menus compare alike; Start editable recording is tested on its own.
  editableRecording: true,
  language: "zh-TW",
  outputDir: "C:\\Users\\eric\\Videos\\RecordStuff",
  homeDir: "C:\\Users\\eric",
  quality: DEFAULT_QUALITY,
  countdown: 3, countdownSound: true,
  hotkey: { ...DEFAULT_HOTKEY, registered: true },
  updates: { state: { kind: "idle" }, enabled: true },
  notifications: true,
  displays: [], display: { kind: "primary" },
};
const STATES: RecordingState[] = [
  { type: "needsPermission", needsRelaunch: false },
  { type: "needsPermission", needsRelaunch: true },
  { type: "idle" },
  { type: "starting" },
  { type: "countdown", remaining: 3 },
  { type: "recording", startedAt: "2026-09-14T00:00:00Z" },
  { type: "stopping" },
];

const labels = (menu: TrayMenuItem[]) => menu.map((m) => (m.kind === "separator" ? "—" : m.label));
const enabledActions = (menu: TrayMenuItem[]) =>
  menu.flatMap((m) => (m.kind === "item" && m.enabled && m.action ? [m.action] : []));
// Each state's full menu is pinned once, in its own test below; the others name only what they are about, by neighbour
// or group, so a line added elsewhere in the menu does not fail them.
/** The entry right below the item labelled `label`. */
const below = (menu: TrayMenuItem[], label: string) => menu[menu.findIndex((m) => m.kind === "item" && m.label === label) + 1];
/** The status group: the one between the window's group and Quit's, empty when there is none. */
const statusGroup = (menu: TrayMenuItem[]) => {
  const groups = menu.reduce<Extract<TrayMenuItem, { kind: "item" }>[][]>((all, m) => (m.kind === "separator" ? [...all, []] : (all.at(-1)!.push(m), all)), [[]]);
  const window = groups.findIndex((group) => group.some((m) => m.action === "openSettings"));
  const next = groups[window + 1] ?? [];
  return next.some((m) => m.action === "quit") ? [] : next;
};
const statusLabels = (menu: TrayMenuItem[]) => statusGroup(menu).map((m) => m.label);

describe("trayModel per state (docs/system-design/desktop.md)", () => {
  it("needsPermission shows the permission actions above Open RecordStuff", () => {
    const m = trayModel({ type: "needsPermission", needsRelaunch: false }, mac);
    expect(m.icon).toBe("idle");
    expect(m.title).toBe("");
    expect(labels(m.menu)).toEqual(["需要螢幕錄製權限", "開啟系統設定", "已經允許了？重新啟動 RecordStuff", "—", "開啟 RecordStuff", "開啟錄影工作室…", "顯示最後一個錄影", "—", "結束 RecordStuff"]);
    expect(m.menu[0]).toMatchObject({ enabled: false });
    expect(enabledActions(m.menu)).toEqual(["openPermissionSettings", "relaunch", "openSettings", "openStudio", "showLastRecording", "quit"]);
  });

  // after the user grants the permission, macOS keeps refusing this
  // process, so stage 1 never reports granted and `needsRelaunch` stays false.
  // A restart is the only way out, so it must be reachable in this state too.
  it("needsPermission offers the relaunch even while needsRelaunch is false", () => {
    const m = trayModel({ type: "needsPermission", needsRelaunch: false }, mac);
    const relaunch = m.menu.find((entry) => entry.kind === "item" && entry.action === "relaunch");
    expect(relaunch).toMatchObject({ kind: "item", enabled: true });
    // The wording must not claim a grant we cannot see, and must say why a
    // restart is needed.
    expect(relaunch && relaunch.kind === "item" ? relaunch.toolTip : undefined).toContain("重新啟動");
  });

  it("needsPermission with needsRelaunch shows only the relaunch", () => {
    const m = trayModel({ type: "needsPermission", needsRelaunch: true }, mac);
    expect(below(m.menu, "需要螢幕錄製權限")).toMatchObject({ label: "重新啟動", action: "relaunch" });
    expect(enabledActions(m.menu)).toContain("relaunch");
    expect(enabledActions(m.menu)).not.toContain("openPermissionSettings");
  });

  it("idle", () => {
    const m = trayModel({ type: "idle" }, mac);
    expect(m.icon).toBe("idle");
    expect(m.title).toBe("");
    // A plain "Ready" is left to the tooltip: Start recording already says it (2026-10-05).
    expect(labels(m.menu)).toEqual(["開始錄影", "錄一個視窗…", "—", "錄影時包含", "系統聲音", "麥克風", "—", "開啟 RecordStuff", "開啟錄影工作室…", "顯示最後一個錄影", "—", "結束 RecordStuff"]);
    expect(m.tooltip).toBe("RecordStuff: 待命中");
    expect(enabledActions(m.menu)).toEqual(["start", "pickWindow", { setSystemAudio: false }, { setMicrophone: true }, "openSettings", "openStudio", "showLastRecording", "quit"]);
  });

  it("idle with editable recordings off offers one editable recording under Start, on macOS and Windows", () => {
    const m = trayModel({ type: "idle" }, { ...mac, editableRecording: false });
    expect(below(m.menu, "開始錄影")).toMatchObject({ label: "開始可編輯錄影", action: "startEditable" });
    expect(enabledActions(m.menu)).toContain("startEditable");
    expect(enabledActions(trayModel({ type: "idle" }, { ...win, editableRecording: false }).menu)).toContain("startEditable");
    expect(enabledActions(trayModel({ type: "idle" }, { ...win, editableRecording: true }).menu)).not.toContain("startEditable");
    expect(enabledActions(trayModel({ type: "idle" }, { ...mac, platform: "linux", editableRecording: false }).menu)).not.toContain("startEditable");
    expect(enabledActions(trayModel({ type: "recording", startedAt: "2026-09-14T00:00:00Z" }, { ...mac, editableRecording: false }).menu)).not.toContain("startEditable");
  });

  it("idle with an unusable output dir offers its fix beside Start and says why under RecordStuff", () => {
    const m = trayModel({ type: "idle", outputDirUnavailable: true }, mac);
    expect(below(m.menu, "開始錄影")).toMatchObject({ label: "更改儲存位置…", action: "changeOutputDir", toolTip: mac.outputDir });
    expect(statusGroup(m.menu)).toEqual([expect.objectContaining({ label: "儲存位置無法使用", enabled: false })]);
  });

  it("starting: hourglass, no title, Open RecordStuff and quit", () => {
    const m = trayModel({ type: "starting" }, mac);
    expect(m.icon).toBe("busy");
    expect(m.title).toBe("");
    expect(labels(m.menu)).toEqual(["取消錄影", "—", "開啟 RecordStuff", "開啟錄影工作室…", "顯示最後一個錄影", "—", "啟動中，請留意系統權限提示…", "—", "結束 RecordStuff"]);
    expect(enabledActions(m.menu)).toEqual(["cancelCountdown", "openSettings", "openStudio", "showLastRecording", "quit"]);
  });

  it("starting names the shortcut on Cancel recording, as the countdown does (plan 065)", () => {
    const cancel = (ctx: AppContext) => trayModel({ type: "starting" }, ctx).menu.find((i) => i.kind === "item" && i.action === "cancelCountdown");
    expect(cancel(mac)).toMatchObject({ label: "取消錄影", toolTip: "以 ⇧⌘1 取消錄影", accelerator: "CommandOrControl+Shift+1" });
    expect(cancel({ ...mac, language: "en" })).toMatchObject({ label: "Cancel recording", toolTip: "Cancel recording with ⇧⌘1", accelerator: "CommandOrControl+Shift+1" });
    for (const hotkey of [{ ...DEFAULT_HOTKEY, registered: false }, { ...DEFAULT_HOTKEY, enabled: false, registered: true }]) {
      expect(cancel({ ...mac, hotkey })).not.toHaveProperty("toolTip");
      expect(cancel({ ...mac, hotkey })).not.toHaveProperty("accelerator");
    }
  });

  it("recording: red icon, REC title, Stop, Open RecordStuff and quit", () => {
    const m = trayModel({ type: "recording", startedAt: "2026-09-11T06:30:00Z" }, mac);
    expect(m.icon).toBe("recording");
    expect(m.title).toBe("REC");
    expect(labels(m.menu)).toEqual(["停止", "—", "開啟 RecordStuff", "開啟錄影工作室…", "顯示最後一個錄影", "—", "結束 RecordStuff"]);
    expect(m.tooltip).toBe("RecordStuff: 錄影中");
    expect(enabledActions(m.menu)).toEqual(["stop", "openSettings", "openStudio", "showLastRecording", "quit"]);
  });

  it("idle: System audio first under Include in recordings, a checkbox toggling the stored switch, without a device or a problem line (plan 101)", () => {
    const isSwitch = (entry: TrayMenuItem): boolean => entry.kind === "item" && typeof entry.action === "object" && "setSystemAudio" in entry.action;
    const item = (ctx: AppContext) => trayModel({ type: "idle" }, ctx).menu.find(isSwitch);
    expect(item(mac)).toMatchObject({ label: "系統聲音", enabled: true, checked: true, action: { setSystemAudio: false } });
    expect(item({ ...mac, language: "en", systemAudio: false })).toMatchObject({ label: "System audio", checked: false, action: { setSystemAudio: true } });
    const all = labels(trayModel({ type: "idle" }, { ...mac, language: "en", microphone: { enabled: true }, camera: { enabled: true, available: true } }).menu);
    const heading = all.indexOf("Include in recordings");
    expect(all.slice(heading, heading + 4)).toEqual(["Include in recordings", "System audio", "Microphone — System default", "Camera — System default"]);
    // Locked while recording as the microphone: the switch is idle's only, and not in the Record menu.
    for (const state of STATES.filter((candidate) => candidate.type !== "idle")) expect(trayModel(state, mac).menu.some(isSwitch), state.type).toBe(false);
    expect(recordMenu({ type: "idle" }, mac).some(isSwitch)).toBe(false);
  });

  it("idle: Camera beside Microphone, under Include in recordings, where the camera is available (plan 075, D10)", () => {
    const shown = trayModel({ type: "idle" }, { ...mac, camera: { enabled: true, available: true } });
    // On, named with its device (plan 097): the system default's name while none is listed.
    const item = shown.menu.find((entry) => entry.kind === "item" && entry.label === "相機：跟隨系統");
    expect(item).toMatchObject({ checked: true, action: { setCamera: false } });
    expect(trayModel({ type: "idle" }, { ...mac, camera: { enabled: false, available: true } }).menu
      .find((entry) => entry.kind === "item" && entry.label === "相機")).toMatchObject({ checked: false, action: { setCamera: true } });
    expect(labels(trayModel({ type: "idle" }, { ...mac, camera: { enabled: true, available: false } }).menu)).not.toContain("相機");
    // The Record menu keeps no checkbox, as for the microphone.
    expect(recordMenu({ type: "idle" }, { ...mac, camera: { enabled: true, available: true } }).map((entry) => entry.kind === "item" ? entry.label : "—")).not.toContain("相機");
  });

  it("recording with the camera: Hide camera, then Show camera once it is hidden (plan 075, D13)", () => {
    const recording = { type: "recording" as const, startedAt: "2026-10-17T00:00:00Z" };
    const shown = trayModel(recording, { ...mac, camera: { enabled: true, available: true, session: { hidden: false } } });
    expect(below(shown.menu, "停止")).toMatchObject({ label: "隱藏相機", action: { setCameraHidden: true } });
    const hidden = trayModel(recording, { ...mac, language: "en", camera: { enabled: true, available: true, session: { hidden: true } } });
    expect(below(hidden.menu, "Stop")).toMatchObject({ label: "Show camera", action: { setCameraHidden: false } });
    // No camera in the recording: nothing to hide.
    expect(labels(trayModel(recording, { ...mac, camera: { enabled: true, available: true } }).menu)).not.toContain("隱藏相機");
  });

  it("stopping: hourglass, no title, Open RecordStuff and quit", () => {
    const m = trayModel({ type: "stopping" }, mac);
    expect(m.icon).toBe("busy");
    expect(m.title).toBe("");
    expect(labels(m.menu)).toEqual(["開啟 RecordStuff", "開啟錄影工作室…", "顯示最後一個錄影", "—", "儲存中…", "—", "結束 RecordStuff"]);
    expect(enabledActions(m.menu)).toEqual(["openSettings", "openStudio", "showLastRecording", "quit"]);
  });

  it("countdown: stopwatch without a title, a status line and Cancel recording naming the shortcut", () => {
    const ctx = { ...mac, hotkey: { ...DEFAULT_HOTKEY, registered: true } };
    const m = trayModel({ type: "countdown", remaining: 3 }, ctx);
    expect(m.icon).toBe("countdown");
    expect(m.title).toBe("");
    expect(m.tooltip).toBe("RecordStuff: 3 秒後開始錄影");
    // No seconds line: an open menu keeps its items, so it would go stale; the tooltip keeps them.
    expect(labels(m.menu)).toEqual(["取消錄影", "—", "開啟 RecordStuff", "開啟錄影工作室…", "顯示最後一個錄影", "—", "結束 RecordStuff"]);
    expect(enabledActions(m.menu)).toEqual(["cancelCountdown", "openSettings", "openStudio", "showLastRecording", "quit"]);
    expect(m.menu.find((i) => i.kind === "item" && i.action === "cancelCountdown")).toMatchObject({ toolTip: "以 ⇧⌘1 取消錄影", accelerator: "CommandOrControl+Shift+1" });
    expect(trayModel({ type: "countdown", remaining: 1 }, ctx).tooltip).toBe("RecordStuff: 1 秒後開始錄影");
    const english = trayModel({ type: "countdown", remaining: 2 }, { ...ctx, language: "en" });
    expect(english.tooltip).toBe("RecordStuff: Recording starts in 2 s");
    expect(labels(english.menu)[0]).toBe("Cancel recording");
  });

  it("Cancel recording has no shortcut tooltip when none is registered", () => {
    for (const hotkey of [{ ...DEFAULT_HOTKEY, registered: false }, { ...DEFAULT_HOTKEY, enabled: false, registered: true }]) {
      const cancel = trayModel({ type: "countdown", remaining: 3 }, { ...mac, hotkey }).menu.find((i) => i.kind === "item" && i.action === "cancelCountdown");
      expect(cancel).not.toHaveProperty("toolTip");
    }
  });

  it("the warning badge replaces only the idle ring, never busy, countdown or recording", () => {
    const unread = { ...mac, recordingResults: [{ id: "f", code: "disk_full" as const, detail: "", occurredAt: "2026-09-26T00:00:00Z", outcome: "empty" as const, acknowledged: false }] };
    const icons = STATES.map((state) => [state.type, trayModel(state, unread).icon]);
    expect(icons).toEqual([
      ["needsPermission", "warning"], ["needsPermission", "warning"], ["idle", "warning"],
      ["starting", "busy"], ["countdown", "countdown"], ["recording", "recording"], ["stopping", "busy"],
    ]);
    // Only REC changes the item width: every other state has an empty title.
    expect(STATES.map((state) => trayModel(state, mac).title)).toEqual(["", "", "", "", "", "REC", ""]);
  });

  it("keeps the output folder, the last recording and the log out of every menu: RecordStuff holds them (2026-10-04)", () => {
    for (const state of STATES) {
      const actions = trayModel(state, { ...mac, recordingResults: [{ id: "f", code: "disk_full" as const, detail: "", occurredAt: "2026-09-26T00:00:00Z", outcome: "empty" as const, acknowledged: true }] }).menu
        .flatMap((m) => (m.kind === "item" && m.action ? [m.action] : []));
      for (const gone of ["openOutputDir", "changeOutputDir", "revealLog", "openRecordingResult"]) expect(actions, `${state.type} ${gone}`).not.toContain(gone);
    }
  });

  it("a quit waiting on recording work says so with the busy icon instead of looking ready (plan 035)", () => {
    const unread = [{ id: "f", code: "disk_full" as const, detail: "", occurredAt: "2026-09-26T00:00:00Z", outcome: "empty" as const, acknowledged: false }];
    for (const state of [{ type: "idle" } as const, { type: "needsPermission", needsRelaunch: false } as const]) {
      const m = trayModel(state, { ...mac, quitting: true, recordingResults: unread });
      expect(m.icon).toBe("busy");
      expect(m.tooltip.split("\n")[0]).toBe("RecordStuff: 錄影存檔或清理完成後即結束…");
      // No state action is left above the window's items, and the quit's line leads the status group.
      expect(m.menu[0]).toMatchObject({ action: "openSettings" });
      expect(statusLabels(m.menu)).toEqual(["錄影存檔或清理完成後即結束…", "尚未確認的錄影失敗：1 筆", "查看失敗紀錄…"]);
    }
    const statusLine = (ctx: AppContext) => statusGroup(trayModel({ type: "idle" }, ctx).menu)[0];
    expect(statusLine({ ...mac, language: "en", quitting: true })).toMatchObject({ label: "Quitting once the recording is saved or cleaned up…", enabled: false });
    // Once recording work has settled, a quit still waiting names the saves it waits on, not a recording.
    expect(statusLine({ ...mac, language: "en", quitting: true, quitStep: "metadata" }))
      .toMatchObject({ label: "Quitting once settings and failure history are saved…", enabled: false });
    expect(statusLine({ ...mac, quitting: true, quitStep: "metadata" })).toMatchObject({ label: "設定與失敗紀錄儲存完成後即結束…" });
    // A capture still running keeps its own state; the quit stops it, so its Stop is shown but not offered.
    const recording = trayModel({ type: "recording", startedAt: "2026-09-14T00:00:00Z" }, { ...mac, quitting: true });
    expect(recording.title).toBe("REC");
    expect(labels(recording.menu)).toContain("停止");
  });

  it("offers only Quit while a quit is in progress, since every other action is ignored until it ends", () => {
    for (const state of STATES) {
      const quitting = trayModel(state, { ...mac, quitting: true, recordingResults: [{ id: "f", code: "disk_full", detail: "", occurredAt: "2026-09-26T00:00:00Z", outcome: "empty", acknowledged: false }] });
      expect(enabledActions(quitting.menu), state.type).toEqual(["quit"]);
    }
    expect(enabledActions(trayModel({ type: "idle" }, mac).menu)).toContain("openSettings");
  });

  it("says in every state that a quit was postponed, after the state's lines, since its banner may not be seen (plan 056)", () => {
    const zh = trayModel({ type: "idle" }, { ...mac, quitDeferred: "media" });
    expect(statusGroup(zh.menu)).toEqual([expect.objectContaining({ label: "錄影工作仍在進行，暫不結束或重新啟動；完成後請再試一次。", enabled: false })]);
    expect(zh.tooltip.split("\n").slice(0, 2)).toEqual(["RecordStuff: 待命中", "錄影工作仍在進行，暫不結束或重新啟動；完成後請再試一次。"]);
    const saving = trayModel({ type: "stopping" }, { ...mac, language: "en", quitDeferred: "metadata" });
    expect(statusLabels(saving.menu)).toEqual(["Saving…", "Quit or relaunch postponed: settings or the log are being written. Try again in a moment."]);
    expect(labels(trayModel({ type: "idle" }, mac).menu)).not.toContain("錄影工作仍在進行，暫不結束或重新啟動；完成後請再試一次。");
  });

  it("says an error box is waiting for the recording, even while it records (plan 056)", () => {
    const m = trayModel({ type: "recording", startedAt: "2026-09-14T00:00:00Z" }, { ...mac, language: "en", errorBoxHeld: true, quitDeferred: "media" });
    expect(m.title).toBe("REC");
    expect(statusLabels(m.menu)).toEqual(["An unexpected error occurred. See the log for details.",
      "Quit or relaunch postponed: recording work is pending. Try again when it finishes."]);
    expect(m.tooltip.split("\n")[1]).toBe("An unexpected error occurred. See the log for details.");
    // The log is in RecordStuff → General, which stays open to reach mid-recording.
    expect(enabledActions(m.menu)).toContain("openSettings");
  });

  it("keeps a Windows tooltip within the 127 characters the notification area shows, marking the cut", () => {
    const english = { ...win, language: "en" as const, errorBoxHeld: true, quitDeferred: "metadata" as const };
    const recording = trayModel({ type: "recording", startedAt: "2026-09-14T00:00:00Z" }, english).tooltip;
    expect(recording.length).toBeLessThanOrEqual(127);
    expect(recording.startsWith("RecordStuff: Recording\nAn unexpected error occurred.")).toBe(true);
    expect(recording.endsWith("…")).toBe(true);
    // A tooltip that fits, and every macOS tooltip, stays whole.
    expect(trayModel({ type: "idle" }, { ...win, language: "en" }).tooltip).toBe("RecordStuff: Ready");
    const macTooltip = trayModel({ type: "recording", startedAt: "2026-09-14T00:00:00Z" }, { ...english, platform: "darwin" }).tooltip;
    expect(macTooltip.length).toBeGreaterThan(127);
    expect(macTooltip).not.toContain("…\n");
  });

  it("Windows offers the same short menu, the folder's fix keeping its full path as toolTip", () => {
    expect(labels(trayModel({ type: "idle" }, win).menu)).toEqual(labels(trayModel({ type: "idle" }, mac).menu));
    expect(trayModel({ type: "idle", outputDirUnavailable: true }, win).menu.find((i) => i.kind === "item" && i.action === "changeOutputDir")).toMatchObject({ toolTip: win.outputDir });
  });

  it("Windows without Media Foundation names why recording is unavailable and offers Optional features instead of a start (plan 078)", () => {
    const m = trayModel({ type: "idle" }, { ...win, mediaComponentsMissing: true });
    // Windows shows the status in the tooltip, not as a line of the menu.
    expect(m.tooltip).toContain("Windows 缺少媒體元件，無法開始錄影");
    expect(below(m.menu, "開始錄影")).toMatchObject({ label: "開啟選用功能…" });
    expect(m.menu.find((i) => i.kind === "item" && i.label === "開始錄影")).toMatchObject({ enabled: false });
    expect(m.menu.some((i) => i.kind === "item" && i.action === "start")).toBe(false);
    expect(m.menu.find((i) => i.kind === "item" && i.label === "開啟選用功能…")).toMatchObject({ action: "openOptionalFeatures" });
  });

  it("idle: a known problem adds a line under its input that opens the Recording Studio, in the picker's words (plan 097)", () => {
    const ctx: AppContext = { ...mac, language: "en", microphone: { enabled: true, device: { id: "usb", label: "USB Mic" }, devices: [{ id: "built-in", name: "MacBook Pro Microphone", default: true }] },
      camera: { enabled: true, available: true, access: "denied" } };
    const menu = trayModel({ type: "idle" }, ctx).menu;
    expect(below(menu, "Microphone — USB Mic")).toMatchObject({ label: "USB Mic not found", enabled: true, action: "openStudio" });
    expect(below(menu, "Camera — System default")).toMatchObject({ label: "No camera access", enabled: true, action: "openStudio" });
    expect(trayModel({ type: "idle" }, ctx).tooltip).toContain("USB Mic not found");
    // Fine: no line under either.
    const fine = trayModel({ type: "idle" }, { ...ctx, microphone: { enabled: true }, camera: { enabled: true, available: true, access: "granted" } }).menu;
    expect(fine.filter((entry) => entry.kind === "item" && entry.action === "openStudio").map((entry) => entry.kind === "item" && entry.label)).toEqual(["Open Recording Studio…"]);
  });

  it("idle: a listing that found no camera says so, and the countdown names it, so the recording starts without one (QA on Windows, 2026-12-07)", () => {
    const ctx: AppContext = { ...win, language: "en", camera: { enabled: true, available: true, devices: [] } };
    expect(below(trayModel({ type: "idle" }, ctx).menu, "Camera — System default")).toMatchObject({ label: "No camera connected", action: "openStudio" });
    expect(startProblems({ type: "idle" }, ctx)).toEqual(["No camera connected"]);
    // Not yet listed, or a camera listed: nothing to say.
    expect(startProblems({ type: "idle" }, { ...ctx, camera: { enabled: true, available: true } })).toEqual([]);
    expect(startProblems({ type: "idle" }, { ...ctx, camera: { enabled: true, available: true, devices: [{ id: "c", name: "USB Camera", default: true }] } })).toEqual([]);
    // The camera off: no problem.
    expect(startProblems({ type: "idle" }, { ...ctx, camera: { enabled: false, available: true, devices: [] } })).toEqual([]);
  });

  it("recording: a problem that starts mid-recording and an input left out are said in the menu and tooltip, never for an editable one's mutes (plan 097, D5, D6)", () => {
    const recording = { type: "recording" as const, startedAt: "2026-10-27T00:00:00Z" };
    const ctx: AppContext = { ...mac, language: "en", microphone: { enabled: true }, camera: { enabled: true, available: true, session: { hidden: false, state: "lost" } },
      audioSession: { systemMuted: true, microphone: { muted: false } } };
    const m = trayModel(recording, ctx);
    const alerts = m.menu.filter((entry) => entry.kind === "item" && entry.action === "openStudio" && entry.label !== "Open Recording Studio…");
    expect(alerts.map((entry) => entry.kind === "item" && entry.label)).toEqual(["The camera dropped out", "System audio not recorded"]);
    expect(m.tooltip.split("\n")).toEqual(["RecordStuff: Recording", "The camera dropped out", "System audio not recorded"]);
    // The camera starting is no problem to warn of.
    const waiting = trayModel(recording, { ...ctx, camera: { enabled: true, available: true, session: { hidden: false, state: "waiting" } }, audioSession: { systemMuted: false } });
    expect(waiting.tooltip).toBe("RecordStuff: Recording");
    // An editable recording records every input: no Hide camera, and no input left out.
    const editable = trayModel(recording, { ...ctx, camera: { enabled: true, available: true, session: { hidden: false } }, audioSession: { systemMuted: true, editable: true } });
    expect(labels(editable.menu)).not.toContain("Hide camera");
    expect(labels(editable.menu)).not.toContain("System audio not recorded");
  });

  it("is a flat command list in every state: no preference renders in the tray but idle's inputs (plan 074, plan 101)", () => {
    for (const state of STATES) {
      const menu = trayModel(state, { ...mac, hotkey: { ...DEFAULT_HOTKEY, registered: true }, updates: { state: { kind: "available", version: "9.0.0" }, enabled: true } }).menu;
      expect(menu.every((entry) => entry.kind === "separator" || entry.kind === "item"), state.type).toBe(true);
      const actions = menu.flatMap((entry) => (entry.kind === "item" && entry.action ? [entry.action] : []));
      const preferences = actions.filter((action) => typeof action !== "string");
      // Record screen (plan 103, D2) is a start, not a preference.
      expect(preferences.filter((action) => !("recordDisplay" in action)), state.type).toEqual(state.type === "idle" ? [{ setSystemAudio: false }, { setMicrophone: true }] : []);
    }
  });

  it("offers the microphone as a checkbox in idle only, toggling the stored switch (plan 074)", () => {
    const find = (state: RecordingState, ctx: AppContext) => trayModel(state, ctx).menu.find((entry) => entry.kind === "item" && entry.checked !== undefined
      && typeof entry.action === "object" && "setMicrophone" in entry.action);
    expect(find({ type: "idle" }, mac)).toMatchObject({ label: "麥克風", enabled: true, checked: false, action: { setMicrophone: true } });
    // On, named with its device (plan 097).
    expect(find({ type: "idle" }, { ...mac, language: "en", microphone: { enabled: true } }))
      .toMatchObject({ label: "Microphone — System default", checked: true, action: { setMicrophone: false } });
    expect(find({ type: "idle" }, { ...mac, language: "en", microphone: { enabled: true, devices: [{ id: "a", name: "MacBook Pro Microphone", default: true }] } }))
      .toMatchObject({ label: "Microphone — MacBook Pro Microphone" });
    for (const state of STATES.filter((candidate) => candidate.type !== "idle")) expect(find(state, { ...mac, microphone: { enabled: true } }), state.type).toBeUndefined();
    // Not in the Record menu: the window it stands beside has the switch.
    expect(recordMenu({ type: "idle" }, mac).some((entry) => entry.kind === "item" && entry.checked !== undefined)).toBe(false);
  });

  it("every state offers Open RecordStuff and Show last recording right after its actions, and ends with Quit RecordStuff in its own group", () => {
    for (const state of STATES) {
      const menu = trayModel(state, mac).menu;
      const at = menu.findIndex(entry => entry.kind === "item" && entry.action === "openSettings");
      // Only actions stand above them, and the permission line its steps need: no status line pushes them down (2026-10-09).
      // (The microphone's and camera's heading is a group's title, not a status line.)
      const above = menu.slice(0, at).filter(entry => entry.kind === "item" && !entry.enabled && !entry.header);
      expect(above.map(entry => entry.kind === "item" && entry.label), state.type).toEqual(state.type === "needsPermission" ? ["需要螢幕錄製權限"] : []);
      expect(menu[at]).toMatchObject({ label: "開啟 RecordStuff", enabled: true });
      // The Recording Studio (plan 075, D19) in every state, as the window it opens.
      expect(menu[at + 1]).toMatchObject({ label: "開啟錄影工作室…", action: "openStudio", enabled: true });
      // The window on Recordings with the newest take focused, in every state, as Open RecordStuff is.
      expect(menu[at + 2]).toMatchObject({ label: "顯示最後一個錄影", action: "showLastRecording", enabled: true });
      expect(menu.at(-2)).toEqual({ kind: "separator" });
      expect(menu.at(-1)).toMatchObject({ label: "結束 RecordStuff", action: "quit", enabled: true });
    }
  });
});

describe("saves in the background (2026-10-09)", () => {
  const en = { ...mac, language: "en" as const };
  it("names each save in every state, slow ones as such, without taking Start recording's place", () => {
    const saving = [{ file: "2026-10-09 10-00-00.mp4", slow: false }, { file: "Demo.mp4", slow: true }];
    for (const state of [{ type: "idle" }, { type: "recording", startedAt: "2026-10-09T00:00:00Z" }] as RecordingState[]) {
      const m = trayModel(state, { ...en, saving });
      expect(labels(m.menu)).toEqual(expect.arrayContaining(["Saving 2026-10-09 10-00-00.mp4…", "Still saving Demo.mp4. The drive may not be responding."]));
      expect(m.tooltip).toContain("Still saving Demo.mp4. The drive may not be responding.");
    }
    expect(enabledActions(trayModel({ type: "idle" }, { ...en, saving }).menu)).toContain("start");
  });

  it("offers quitting without waiting only while a quit waits for saves alone, and keeps it usable during the quit", () => {
    expect(enabledActions(trayModel({ type: "idle" }, en).menu)).not.toContain("quitWithoutWaiting");
    const quitting = trayModel({ type: "idle" }, { ...en, quitting: true, quitStep: "media", quitWithoutWaiting: true });
    expect(enabledActions(quitting.menu)).toEqual(["quitWithoutWaiting", "quit"]);
    const item = quitting.menu.find(entry => entry.kind === "item" && entry.action === "quitWithoutWaiting");
    expect(item).toMatchObject({ label: "Quit Without Waiting for the Save", toolTip: "The recording is kept as it is and reported when RecordStuff opens again." });
  });
});

describe("notification text", () => {
  it("tells a refused microphone and one lost partway in both languages (plan 074)", () => {
    expect(microphoneDeniedNotification("en").body).toBe("RecordStuff cannot use the microphone. Click to open System Settings.");
    expect(microphoneDeniedNotification("zh-TW").body).toBe("RecordStuff 無法使用麥克風。按一下以開啟系統設定。");
    expect(cameraDeniedNotification("en").body).toBe("RecordStuff cannot use the camera. Click to open System Settings.");
    expect(cameraDeniedNotification("zh-TW").body).toBe("RecordStuff 無法使用相機。按一下以開啟系統設定。");
    expect(cameraLostNotification("en").body).toBe("The camera dropped out during the recording. The screen was recorded without it while it was out.");
    expect(cameraLostNotification("zh-TW").body).toBe("錄影途中相機曾中斷，中斷期間只錄到螢幕畫面。");
    expect(cameraNotReadyNotification("en").body).toBe("The camera was not ready when the recording started. The screen was recorded without it until the camera sent a picture.");
    expect(cameraNotReadyNotification("zh-TW").body).toBe("錄影開始時相機尚未就緒，在相機送出畫面前只錄到螢幕畫面。");
    expect(microphoneLostNotification("en").body).toBe("The microphone dropped out during the recording. Only system audio was recorded while it was out.");
    expect(microphoneLostNotification("zh-TW").body).toBe("錄影途中麥克風曾中斷，中斷期間只錄到系統聲音。");
  });

  it("saved notification uses the file name", () => {
    expect(savedNotification("/Users/eric/Movies/RecordStuff/2026-09-11 14-30-00.mp4", "darwin", "zh-TW").body).toBe(
      "已儲存 2026-09-11 14-30-00.mp4",
    );
  });

  it("a recording stopped by the disk guard says so in the saved notification", () => {
    expect(savedNotification("/Volumes/Small/demo.mp4", "darwin", "en", "lowDisk").body).toBe(
      "Saved demo.mp4. Stopped early: the disk is almost full.",
    );
    expect(savedNotification("/Volumes/Small/demo.mp4", "darwin", "zh-TW", "lowDisk").body).toBe("已儲存 demo.mp4。磁碟空間即將用盡，已提前停止錄影。");
    // The recorded window closed (plan 103, D12).
    expect(savedNotification("/Users/eric/Movies/RecordStuff/2026-11-29 15-42-11 Chrome.mp4", "darwin", "en", "windowClosed").body)
      .toBe("Window closed — recording saved as 2026-11-29 15-42-11 Chrome.mp4.");
    expect(savedNotification("/Users/eric/Movies/RecordStuff/a.mp4", "win32", "zh-TW", "windowClosed").body).toBe("視窗已關閉，錄影已儲存為 a.mp4。");
  });

  it("a recording stopped because the Mac went to sleep says so in the saved notification (plan 050)", () => {
    expect(savedNotification("/Users/eric/Movies/RecordStuff/demo.mp4", "darwin", "en", "sleep").body).toBe(
      "Saved demo.mp4. Stopped because the Mac went to sleep.",
    );
    expect(savedNotification("/Users/eric/Movies/RecordStuff/demo.mp4", "darwin", "zh-TW", "sleep").body).toBe("已儲存 demo.mp4。Mac 進入睡眠，已停止錄影。");
  });

  it("an editable recording whose Video could not be prepared says so, and what to do, in its saved notification (plan 100, D6)", () => {
    expect(savedNotification("/Users/eric/Movies/RecordStuff/Talk.recordstuff.mp4", "darwin", "en", undefined, true).body).toBe(
      "Saved Talk.recordstuff.mp4, but its video could not be prepared. Drag it again to retry.",
    );
    expect(savedNotification("/Users/eric/Movies/RecordStuff/Talk.recordstuff.mp4", "darwin", "zh-TW", "lowDisk", true).body).toBe(
      "已儲存 Talk.recordstuff.mp4，但影片無法準備，再拖曳一次可重試。",
    );
    // Short enough for a banner: ⌥-drag is the card's to say (2026-11-01).
    expect(savedNotification("C:\\Videos\\Talk.mp4", "win32", "en", undefined, true).body).not.toContain("drag to give");
  });

  it("off macOS the sleep notice names the computer, not the Mac (plan 064)", () => {
    expect(savedNotification("/home/eric/Videos/RecordStuff/demo.mp4", "win32", "en", "sleep").body).toBe(
      "Saved demo.mp4. Stopped because the computer went to sleep.",
    );
    expect(savedNotification("/home/eric/Videos/RecordStuff/demo.mp4", "win32", "zh-TW", "sleep").body).toBe("已儲存 demo.mp4。電腦進入睡眠，已停止錄影。");
  });

  it("a failure notification joins its reason and the result hint as sentences in each language (plan 035 D1)", () => {
    expect(recordingFailureNotification("output_write_failed", "zh-TW")).toEqual({ title: "錄影失敗", body: "寫入錄影失敗。點此查看詳情。" });
    expect(recordingFailureNotification("output_open_failed", "zh-TW").body).toBe("無法寫入儲存位置。點此查看詳情。");
    expect(recordingFailureNotification("output_write_failed", "en")).toEqual({ title: "Recording failed", body: "Could not write the recording. Click for details." });
  });
  it("a refused shortcut registration points at RecordStuff's window, in the user's language", () => {
    expect(hotkeyRegistrationFailedNotification(DEFAULT_HOTKEY.accelerator, "darwin", "zh-TW").body).toBe(
      "無法註冊 ⇧⌘1，可能被其他 App 佔用。請開啟 RecordStuff 改用其他快捷鍵。",
    );
    expect(hotkeyRegistrationFailedNotification(DEFAULT_HOTKEY.accelerator, "win32").body).toContain("Ctrl+Shift+1");
  });
});

describe("English default and language switching", () => {
  it("renders the explicit English context", () => {
    const ctx = { ...mac, language: "en" as const };
    const m = trayModel({ type: "idle" }, ctx);
    expect(m.tooltip).toBe("RecordStuff: Ready");
    expect(labels(m.menu)).toContain("Open RecordStuff");
    expect(labels(m.menu)[0]).toBe("Start recording");
    expect(labels(m.menu).at(-1)).toBe("Quit RecordStuff");
    expect(savedNotification("/tmp/demo.mp4", "darwin").body).toBe("Saved demo.mp4");
  });

  it("changes presentation during recording without changing recording controls", () => {
    const state: RecordingState = { type: "recording", startedAt: "2026-09-14T00:00:00Z" };
    const english = trayModel(state, { ...mac, language: "en" });
    const chinese = trayModel(state, { ...mac, language: "zh-TW" });
    expect(english.title).toBe("REC");
    expect(chinese.title).toBe("REC");
    expect(english.tooltip).toBe("RecordStuff: Recording");
    expect(chinese.tooltip).toBe("RecordStuff: 錄影中");
    expect(enabledActions(english.menu)).toEqual(enabledActions(chinese.menu));
    expect(state.type).toBe("recording");
  });
});

describe("Stop tooltip (plan 016)", () => {
  const withHotkey = (registered = true, enabled = true): AppContext => ({
    ...mac,
    language: "en",
    hotkey: { ...DEFAULT_HOTKEY, enabled, registered },
  });
  const stop = (ctx: AppContext) =>
    trayModel({ type: "recording", startedAt: "2026-09-14T00:00:00Z" }, ctx).menu.find(
      (i) => i.kind === "item" && i.action === "stop",
    );

  it("names the registered accelerator with macOS symbols", () => {
    expect(stop(withHotkey())).toMatchObject({ toolTip: "Start / stop recording with ⇧⌘1" });
  });

  it("says nothing when the shortcut is off or unregistered", () => {
    expect(stop(withHotkey(false))).not.toHaveProperty("toolTip");
    expect(stop(withHotkey(true, false))).not.toHaveProperty("toolTip");
  });
});

describe("updates live in settings", () => {
  it("keeps settings reachable without update commands in the tray", () => {
    const ctx: AppContext = { ...mac, updates: { state: { kind: "available", version: "0.2.0" }, enabled: true } };
    const actions = enabledActions(trayModel({ type: "idle" }, ctx).menu);
    expect(actions).toContain("openSettings");
    expect(actions).not.toContain("checkUpdates");
    expect(actions).not.toContain("openUpdate");
  });
});

describe("first-run hint", () => {
  /** The same notification spends macOS's one authorization prompt, in context. */
  it("names the surface the app actually lives in on each platform", () => {
    expect(trayHintNotification("darwin", "en").body).toContain("menu bar");
    expect(trayHintNotification("win32", "en").body).toContain("system tray");
    expect(trayHintNotification("darwin", "zh-TW").body).toContain("選單列");
    expect(trayHintNotification("win32", "zh-TW").body).toContain("系統匣");
  });
});

it("only advertises a working Settings key and explains unavailable access in both languages", () => {
  for (const language of ["en", "zh-TW"] as const) {
    const ctx = { ...mac, language, settingsShortcut: { kind: "registered" as const, accelerator: "CommandOrControl+Alt+," } };
    // Shown as the native right-aligned accelerator, not typed into the label (plan 048).
    expect(trayModel({ type: "recording", startedAt: 0 } as any, ctx).menu).toContainEqual(expect.objectContaining({ action: "openSettings", enabled: true,
      label: language === "en" ? "Open RecordStuff" : "開啟 RecordStuff", accelerator: "CommandOrControl+Alt+," }));
    for (const status of [{ kind: "conflict" as const }, { kind: "failed" as const, accelerator: "CommandOrControl+Alt+,", reason: "OS" }]) {
      const menu = trayModel({ type: "idle" }, { ...ctx, settingsShortcut: status }).menu;
      const settings = menu.find(item => item.kind === "item" && item.action === "openSettings");
      expect(settings).toMatchObject({ enabled: true, label: language === "en" ? "Open RecordStuff" : "開啟 RecordStuff" });
      expect(settings).not.toHaveProperty("accelerator");
      expect(menu.some(item => item.kind === "item" && !item.enabled && item.label.includes(language === "en" ? "The shortcut for RecordStuff" : "開啟 RecordStuff 的快捷鍵"))).toBe(true);
    }
  }
  // Off macOS it is Ctrl+Shift+,: Windows sends AltGr as Ctrl+Alt (2026-10-05).
  const windows = trayModel({ type: "idle" }, { ...mac, platform: "win32", settingsShortcut: { kind: "registered", accelerator: "Control+Shift+," } }).menu;
  expect(windows).toContainEqual(expect.objectContaining({ action: "openSettings", accelerator: "Control+Shift+," }));
});

describe("display tray feedback", () => {
  it("leaves the default Ready to the tooltip and names an explicit target in the menu", () => {
    const ctx: AppContext = { ...mac, language: "en", displays: [{ id: "7", label: "Studio", logicalWidth: 100, logicalHeight: 100, scaleFactor: 1, internal: false, primary: true }] };
    // Start recording names the display it records (plan 103, D2), so a chosen one needs no line of its own.
    expect(trayModel({ type: "idle" }, ctx).menu[0]).toMatchObject({ label: "Start recording: Studio — Default" });
    expect(trayModel({ type: "idle" }, ctx).tooltip).toBe("RecordStuff: Ready");
    const chosen = trayModel({ type: "idle" }, { ...ctx, display: { kind: "display", id: "7", label: "Old label" } });
    expect(chosen.menu[0]).toMatchObject({ label: "Start recording: Studio — Default" });
    expect(statusGroup(chosen.menu)).toEqual([]);
    expect(chosen.tooltip).toBe("RecordStuff: Ready — Studio");
  });
  it("distinguishes current absence from last source failure with notifications off", () => {
    const ctx: AppContext = { ...mac, language: "en", notifications: false, display: { kind: "display", id: "7", label: "Studio" }, displayFailure: "source_missing" };
    const menu = trayModel({ type: "idle" }, ctx).menu;
    expect(statusLabels(menu)).toEqual(["Selected display is unavailable. Choose another screen.",
      "Last display failure: The display's capture source is unavailable. Retry or choose another screen."]);
  });
  it("offers Use Primary display as the way back from a chosen display that is gone, as Settings does", () => {
    const primary = { id: "1", label: "Built-in", logicalWidth: 1512, logicalHeight: 982, scaleFactor: 2, internal: true, primary: true };
    const gone: AppContext = { ...mac, language: "en", display: { kind: "display", id: "7", label: "Studio" }, displays: [primary] };
    const labels = (ctx: AppContext): string[] => trayModel({ type: "idle" }, ctx).menu.flatMap(entry => entry.kind === "item" ? [entry.label] : []);
    expect(below(trayModel({ type: "idle" }, gone).menu, "Start recording")).toMatchObject({ label: "Use Primary display", enabled: true, action: { setDisplay: { kind: "primary" } } });
    expect(statusLabels(trayModel({ type: "idle" }, gone).menu)).toEqual(["Selected display is unavailable. Choose another screen."]);
    expect(labels({ ...gone, language: "zh-TW" })).toContain("使用主螢幕");
    // No primary to go back to, or the display is back: nothing to offer.
    expect(labels({ ...gone, displays: [] })).not.toContain("Use Primary display");
    expect(labels({ ...gone, displays: [primary, { ...primary, primary: false }] })).not.toContain("Use Primary display");
    expect(labels({ ...gone, displays: [primary, { ...primary, id: "7", primary: false }] })).not.toContain("Use Primary display");
    // An unavailable folder's fix is the one shown; a busy recorder offers no settings change.
    expect(trayModel({ type: "idle", outputDirUnavailable: true }, gone).menu.some(entry => entry.kind === "item" && entry.label === "Use Primary display")).toBe(false);
    expect(trayModel({ type: "recording", startedAt: "x" }, gone).menu.some(entry => entry.kind === "item" && entry.label === "Use Primary display")).toBe(false);
  });
});

it("uses one badged idle icon, prioritizes REC and leaves reviewed failures to RecordStuff", () => {
  const result = { id: "f", code: "disk_full" as const, detail: "", occurredAt: "2026-09-24T12:00:00Z", outcome: "empty" as const, acknowledged: false };
  const ctx = { ...mac, notifications: false, recordingResults: [result] };
  expect(trayModel({ type: "idle" }, ctx).icon).toBe("warning");
  const recording = trayModel({ type: "recording", startedAt: "" }, ctx);
  expect(recording.icon).toBe("recording");
  expect(recording.title).toBe("REC");
  expect(recording.menu).toContainEqual(expect.objectContaining({ action: "openRecordingResult" }));
  expect(trayModel({ type: "idle" }, ctx).icon).toBe("warning");
  const acknowledged = trayModel({ type: "idle" }, { ...ctx, recordingResults: [{ ...result, acknowledged: true }] });
  expect(acknowledged.icon).toBe("idle");
  // Nothing is left to do about them: the Failures tab keeps them (2026-10-04).
  expect(acknowledged.menu).not.toContainEqual(expect.objectContaining({ action: "openRecordingResult" }));
});

it("keeps the warning while an older failure is unread and counts unread results", () => {
  const a = { id: "a", code: "disk_full" as const, detail: "", occurredAt: "2026-09-25T00:00:00Z", outcome: "empty" as const, acknowledged: false };
  const ctx = { ...mac, recordingResults: [{ ...a, id: "b", acknowledged: true }, a] };
  expect(trayModel({ type: "idle" }, ctx)).toMatchObject({ icon: "warning", tooltip: expect.stringContaining("1") });
  expect(trayModel({ type: "idle" }, { ...ctx, recordingResults: [a, { ...a, id: "b" }] }).tooltip).toContain("2");
  expect(trayModel({ type: "idle" }, { ...ctx, recordingResults: [] }).icon).toBe("idle");
});

describe("one group order in every state (plan 048)", () => {
  const failure = { id: "f", code: "disk_full" as const, detail: "", occurredAt: "2026-09-27T12:00:00Z", outcome: "empty" as const };
  const histories = { none: [], unread: [{ ...failure, acknowledged: false }], reviewed: [{ ...failure, acknowledged: true }] };

  it("puts the state's actions first, then RecordStuff, unread failures and Quit, in both languages", () => {
    const idle = (history: keyof typeof histories, language: "en" | "zh-TW") =>
      labels(trayModel({ type: "idle" }, { ...mac, language, recordingResults: histories[history] }).menu);
    expect(idle("unread", "en")).toEqual([
      "Start recording", "Record a window…", "—", "Include in recordings", "System audio", "Microphone", "—",
      "Open RecordStuff", "Open Recording Studio…", "Show last recording", "—",
      "Unreviewed recording failures: 1", "View recording failures…", "—",
      "Quit RecordStuff",
    ]);
    // Reviewed failures leave the menu: no way back here, and no "Recent failure" line.
    expect(idle("reviewed", "zh-TW")).toEqual(idle("none", "zh-TW"));
    const recording = trayModel({ type: "recording", startedAt: "" }, { ...mac, language: "en", recordingResults: histories.unread }).menu;
    expect(statusLabels(recording)).toEqual(["Unreviewed recording failures: 1", "View recording failures…"]);
    const countdown = (history: keyof typeof histories) => labels(trayModel({ type: "countdown", remaining: 3 }, { ...mac, recordingResults: histories[history] }).menu);
    expect(countdown("reviewed")).toEqual(countdown("none"));
    for (const history of Object.keys(histories) as Array<keyof typeof histories>) {
      for (const state of STATES) {
        const menu = labels(trayModel(state, { ...mac, recordingResults: histories[history] }).menu);
        expect(menu.some((label) => label.startsWith("最近一次失敗")), `${state.type}/${history}`).toBe(false);
      }
    }
  });

  it("never leads, trails or doubles a separator, whatever the state, history, language or shortcut", () => {
    const shortcuts = [undefined, { kind: "registered" as const, accelerator: "CommandOrControl+Alt+," }, { kind: "conflict" as const }];
    for (const state of STATES) for (const history of Object.values(histories)) for (const language of ["en", "zh-TW"] as const) for (const settingsShortcut of shortcuts) {
      for (const quitting of [false, true]) {
        const menu = trayModel(state, { ...mac, language, recordingResults: history, ...(settingsShortcut ? { settingsShortcut } : {}), quitting,
          ...(quitting ? {} : { quitDeferred: "media" as const, errorBoxHeld: true }) }).menu;
        const kinds = menu.map((entry) => entry.kind).join(",");
        expect(menu[0]?.kind, kinds).toBe("item");
        expect(menu.at(-1)?.kind, kinds).toBe("item");
        expect(kinds.includes("separator,separator"), kinds).toBe(false);
      }
    }
  });

  it("offers Start recording exactly where a left click would start: idle", () => {
    for (const state of STATES) {
      const offered = enabledActions(trayModel(state, mac).menu).includes("start");
      expect(offered, state.type).toBe(state.type === "idle");
    }
    expect(enabledActions(trayModel({ type: "idle", outputDirUnavailable: true }, mac).menu)).toContain("start");
  });

  it("shows right-aligned accelerators only for registered shortcuts, keeping the tooltips", () => {
    const primary = (state: RecordingState, ctx: AppContext) => trayModel(state, ctx).menu.find((i) => i.kind === "item" && ["start", "stop", "cancelCountdown"].includes(String(i.action)));
    const states: RecordingState[] = [{ type: "idle" }, { type: "recording", startedAt: "" }, { type: "countdown", remaining: 3 }];
    for (const state of states) {
      expect(primary(state, mac), state.type).toMatchObject({ accelerator: "CommandOrControl+Shift+1", toolTip: expect.stringContaining("⇧⌘1") });
      for (const hotkey of [{ ...DEFAULT_HOTKEY, registered: false }, { ...DEFAULT_HOTKEY, enabled: false, registered: true }]) {
        const entry = primary(state, { ...mac, hotkey });
        expect(entry, state.type).not.toHaveProperty("accelerator");
        expect(entry, state.type).not.toHaveProperty("toolTip");
      }
    }
    // Settings… carries its own shortcut only while it is registered; nothing else has one.
    const registered = trayModel({ type: "idle" }, { ...mac, settingsShortcut: { kind: "registered", accelerator: "CommandOrControl+Alt+," } }).menu;
    expect(registered.filter((i) => i.kind === "item" && i.accelerator).map((i) => i.kind === "item" ? [i.action, i.accelerator] : [])).toEqual([
      ["start", "CommandOrControl+Shift+1"], ["openSettings", "CommandOrControl+Alt+,"],
    ]);
  });
});

describe("update notification", () => {
  it("names the version and what a click does, in both languages", () => {
    expect(updateAvailableNotification("1.3.0", "en")).toEqual({ title: "RecordStuff", body: "RecordStuff 1.3.0 is available. Click to open the download page." });
    expect(updateAvailableNotification("1.3.0", "zh-TW").body).toBe("RecordStuff 1.3.0 已推出，按一下開啟下載頁。");
  });
});

describe("the icon's left click in the tray's own words (2026-10-04)", () => {
  it("keeps the icon's tooltip to the state, the same whatever the click does", () => {
    const menu = { ...mac, language: "en" as const, trayClick: "menu" as const };
    const record = { ...menu, trayClick: "record" as const };
    const { trayClick: _choice, ...older } = menu;
    for (const state of [{ type: "idle" }, { type: "countdown", remaining: 2 }, { type: "recording", startedAt: "x" }] as RecordingState[]) {
      const tooltips = [menu, record, older].map(ctx => trayModel(state, ctx).tooltip);
      expect(new Set(tooltips).size, state.type).toBe(1);
      expect(tooltips[0]).not.toMatch(/click/i);
    }
    expect(trayModel({ type: "countdown", remaining: 2 }, record).tooltip).toBe("RecordStuff: Recording starts in 2 s");
  });
  it("first-run hint tells a new install to choose Start recording from the menu", () => {
    expect(trayHintNotification("darwin", "en", "menu").body).toBe("RecordStuff is ready in the menu bar. Click its icon and choose Start recording.");
    expect(trayHintNotification("win32", "zh-TW", "menu").body).toBe("RecordStuff 在系統匣待命。點圖示並選「開始錄影」即可開始。");
    expect(trayHintNotification("darwin", "en").body).toBe("RecordStuff is ready in the menu bar. Click to start recording; click again to stop.");
  });
});

describe("the menu bar's Record menu while the window is open (2026-10-04)", () => {
  const actions = (menu: TrayMenuItem[]) => menu.map(m => m.kind === "separator" ? "—" : `${m.label}${m.enabled ? "" : " (disabled)"}${m.accelerator ? ` ${m.accelerator}` : ""}`);
  it("holds the tray's state actions without their lines, Stop in full, then the newest take", () => {
    const shortcut = mac.hotkey.accelerator;
    expect(actions(recordMenu({ type: "idle" }, mac))).toEqual([`開始錄影 ${shortcut}`, "錄一個視窗…", "—", "顯示最後一個錄影"]);
    expect(actions(recordMenu({ type: "recording", startedAt: "2026-10-04T00:00:00Z" }, mac))).toEqual([`停止錄影 ${shortcut}`, "—", "顯示最後一個錄影"]);
    expect(actions(recordMenu({ type: "needsPermission", needsRelaunch: false }, mac))).toEqual(["開啟系統設定", "已經允許了？重新啟動 RecordStuff", "—", "顯示最後一個錄影"]);
    // Saving has no action: its line stays, so the menu never stands empty.
    expect(actions(recordMenu({ type: "stopping" }, mac))).toEqual(["儲存中… (disabled)", "—", "顯示最後一個錄影"]);
  });
  it("stays the same through a countdown, so a menu held open is not rebuilt every second", () => {
    expect(recordMenu({ type: "countdown", remaining: 3 }, mac)).toEqual(recordMenu({ type: "countdown", remaining: 2 }, mac));
    expect(actions(recordMenu({ type: "countdown", remaining: 3 }, mac))[0]).toBe(`取消錄影 ${mac.hotkey.accelerator}`);
  });
  it("names no shortcut while it is not registered, as while the editor records a new one", () => {
    const suspended = { ...mac, hotkey: { ...mac.hotkey, registered: false } };
    expect(actions(recordMenu({ type: "idle" }, suspended))[0]).toBe("開始錄影");
  });
  it("offers nothing to act on while a quit is in progress", () => {
    const quitting = recordMenu({ type: "recording", startedAt: "2026-10-04T00:00:00Z" }, { ...mac, quitting: true });
    expect(quitting.every(m => m.kind === "separator" || !m.enabled)).toBe(true);
  });
});

describe("the sources in the menu bar (plan 103, step 4)", () => {
  const builtIn = { id: "1", label: "Built-in", logicalWidth: 1512, logicalHeight: 982, scaleFactor: 2, internal: true, primary: true };
  const benq = { id: "2", label: "BenQ", logicalWidth: 2560, logicalHeight: 1440, scaleFactor: 1, internal: false, primary: false };
  const en: AppContext = { ...mac, language: "en", displays: [builtIn] };
  const item = (menu: readonly TrayMenuItem[], label: string) => menu.find((entry) => entry.kind === "item" && entry.label === label);

  it("names the window chosen for one recording, by its app alone when it has no title, the default screen marked (D2; issue #53)", () => {
    const window = (title: string): AppContext => ({ ...en, sourceChoice: "once", source: { kind: "window", app: { id: "com.google.Chrome", name: "Chrome" }, title } });
    expect(trayModel({ type: "idle" }, window("Product spec")).menu[0]).toMatchObject({ label: "Start recording: “Chrome — Product spec”", action: "start" });
    expect(trayModel({ type: "idle" }, window(" ")).menu[0]).toMatchObject({ label: "Start recording: “Chrome”" });
    expect(trayModel({ type: "idle" }, { ...window("規格"), language: "zh-TW" }).menu[0]).toMatchObject({ label: "開始錄影：「Chrome — 規格」" });
    // A long title is cut in the middle, its quotation marks kept.
    const long = trayModel({ type: "idle" }, window("A very long document title that keeps going and going")).menu[0];
    expect(long).toMatchObject({ label: "Start recording: “Chrome — A very long…eps going and going”" });
    expect(trayModel({ type: "idle" }, en).menu[0]).toMatchObject({ label: "Start recording: Built-in — Default" });
    expect(trayModel({ type: "idle" }, { ...en, returnToDefaultScreen: false, sourceChoice: "once", source: { kind: "display", id: "1", label: "Built-in" } }).menu[0])
      .toMatchObject({ label: "Start recording: Built-in" });
  });

  it("offers Record a window… and the screens, each starting at once: a submenu when there are several, the default marked (issue #53)", () => {
    const one = trayModel({ type: "idle" }, en).menu;
    expect(item(one, "Record a window…")).toMatchObject({ action: "pickWindow", enabled: true });
    // One screen, which the first item already records: no item of its own.
    expect(one.some((entry) => entry.kind === "item" && entry.label.startsWith("Record Built-in"))).toBe(false);
    // One screen, a window chosen: the screen is a way back.
    const windowChosen: AppContext = { ...en, sourceChoice: "once", source: { kind: "window", app: { id: "com.google.Chrome", name: "Chrome" }, title: "Spec" } };
    expect(item(trayModel({ type: "idle" }, windowChosen).menu, "Record Built-in — Default")).toMatchObject({ action: { recordDisplay: { kind: "display", id: "1", label: "Built-in" } } });
    const several = item(trayModel({ type: "idle" }, { ...en, displays: [benq, builtIn] }).menu, "Record a screen");
    expect(several).toMatchObject({ enabled: true });
    expect(several?.kind === "item" && several.action).toBeFalsy();
    expect(several?.kind === "item" ? several.submenu : undefined).toEqual([
      expect.objectContaining({ label: "Built-in — Default", action: { recordDisplay: { kind: "display", id: "1", label: "Built-in" } } }),
      expect.objectContaining({ label: "BenQ", action: { recordDisplay: { kind: "display", id: "2", label: "BenQ" } } }),
    ]);
    for (const state of STATES.filter((candidate) => candidate.type !== "idle")) {
      const actions = enabledActions(trayModel(state, { ...en, displays: [benq, builtIn] }).menu);
      expect(actions, state.type).not.toContain("pickWindow");
    }
  });

  it("says nothing of an unavailable default screen while a source chosen for one recording comes next (council round 4)", () => {
    const gone: AppContext = { ...en, display: { kind: "display", id: "9", label: "Studio Display" } };
    expect(labels(trayModel({ type: "idle" }, gone).menu)).toContain("Use Primary display");
    const window: AppContext = { ...gone, sourceChoice: "once", source: { kind: "window", app: { id: "com.google.Chrome", name: "Chrome" }, title: "Spec" } };
    const menu = trayModel({ type: "idle" }, window);
    expect(labels(menu.menu)).not.toContain("Use Primary display");
    expect(statusLabels(menu.menu)).toEqual([]);
  });

  it("lists the sources under a heading when nothing is chosen, editable recording offering the same list (issue #53)", () => {
    const none: AppContext = { ...en, displays: [builtIn, benq], editableRecording: false, returnToDefaultScreen: false, sourceChoice: "none" };
    const menu = trayModel({ type: "idle" }, none).menu;
    expect(labels(menu).slice(0, 5)).toEqual(["Choose a source to start recording", "Built-in", "BenQ", "Record a window…", "Start editable recording"]);
    expect(menu[0]).toMatchObject({ enabled: false, header: true });
    // With no default, a screen is chosen by its id, never as "the primary display" (council round 1).
    expect(menu[1]).toMatchObject({ action: { recordDisplay: { kind: "display", id: "1", label: "Built-in" } } });
    const editable = menu[4];
    expect(editable?.kind === "item" ? editable.submenu?.map((entry) => entry.kind === "item" && entry.action) : undefined).toEqual([
      { recordDisplayEditable: { kind: "display", id: "1", label: "Built-in" } }, { recordDisplayEditable: { kind: "display", id: "2", label: "BenQ" } }, "pickWindowEditable",
    ]);
    // Something went: the heading says what, and the default stays marked while recordings go back to it.
    const lost: AppContext = { ...none, returnToDefaultScreen: true, lost: { kind: "window", app: "Chrome", title: "Spec" } };
    const lostMenu = trayModel({ type: "idle" }, lost).menu;
    expect(lostMenu.slice(0, 2)).toEqual([expect.objectContaining({ label: "“Chrome — Spec” is no longer open.", header: true }),
      expect.objectContaining({ label: "Choose a source to start recording", header: true })]);
    expect(labels(lostMenu).slice(2, 4)).toEqual(["Built-in — Default", "BenQ"]);
    // The shortcut's popup shows the same heading and sources.
    expect(labels(sourcesPopup(lost))).toEqual(["“Chrome — Spec” is no longer open.", "Choose a source to start recording", "Built-in — Default", "BenQ", "Record a window…"]);
  });

  it("keeps Stop first while a window records, the window and its time under it, which brings it forward (D9, D10)", () => {
    const recording = { type: "recording" as const, startedAt: "2026-12-01T00:00:00Z" };
    const ctx: AppContext = { ...en, recordingWindow: { app: "Chrome", title: "Spec", elapsedSeconds: 192.7 } };
    const menu = trayModel(recording, ctx);
    expect(menu.menu[0]).toMatchObject({ action: "stop" });
    expect(menu.menu[1]).toMatchObject({ label: "Recording: Chrome — Spec · 03:12", action: "showRecordedWindow", enabled: true });
    expect(menu.tooltip).toContain("Recording: Chrome — Spec");
    expect(trayModel(recording, { ...ctx, recordingWindow: { app: "Chrome", title: "Spec", elapsedSeconds: 3725 } }).menu[1])
      .toMatchObject({ label: "Recording: Chrome — Spec · 1:02:05" });
    // Windows raises the window itself (step 5).
    expect(trayModel(recording, { ...ctx, platform: "win32" }).menu[1]).toMatchObject({ label: "Recording: Chrome — Spec · 03:12", action: "showRecordedWindow", enabled: true });
    // The application menu's Record menu keeps the same order.
    expect(recordMenu(recording, ctx).slice(0, 2)).toMatchObject([{ action: "stop" }, { action: "showRecordedWindow" }]);
    // A display's recording has no window line.
    expect(trayModel(recording, en).menu[0]).toMatchObject({ action: "stop" });
  });
});
