/** Build-only instrumentation. No production module imports this file or the fixture. */
import assert from "node:assert/strict";
import { replaceOnce } from "./replace-once.mts";
import fs from "node:fs";
import path from "node:path";
import type { TrayModel } from "../../../src/main/menus/tray-model.ts";
import type { SettingsView } from "../../../src/shared/settings-panel.ts";
import type { RecordingState } from "../../../src/shared/state.ts";

export function instrumentUpdateAcceptance(source: string, runDir: string): string {
  source = replaceOnce(source, 'let appLanguage: () => Language = () => DEFAULT_LANGUAGE;',
    `import { configureAcceptance, attachAcceptance } from "../../scripts/fixtures/update-acceptance";\nconst acceptance = configureAcceptance(${JSON.stringify(runDir)});\nlet appLanguage: () => Language = () => DEFAULT_LANGUAGE;`);
  source = replaceOnce(source, 'defaultOutputDir: defaultOutputDir(),', 'defaultOutputDir: acceptance.outputDir || defaultOutputDir(),');
  source = replaceOnce(source, 'localVersion: app.getVersion(), settled,', 'localVersion: app.getVersion(), settled, now: acceptance.now,');
  source = replaceOnce(source, 'fetch: (signal) => fetchVersion(process.platform, process.arch, signal, (url, init) => net.fetch(url, init), log),',
    'fetch: (signal) => acceptance.fetch(signal),');
  // Remove only the now-unused production imports from this throwaway copy.
  source = replaceOnce(source, '  net,\n', '');
  source = replaceOnce(source, 'UpdateChecker, fetchVersion, downloadPageUrl', 'UpdateChecker, downloadPageUrl');
  source = replaceOnce(source, '  updates.flush();\n  log(`ready;',
    '  attachAcceptance(acceptance, { recorder, updates, settings, tray, handleAction });\n  updates.flush();\n  log(`ready;');
  // The fixture intercepts this exact lazy call; stop if production bypasses it.
  source = replaceOnce(source, 'show: (savedPath, stoppedEarly, videoFailed) => tray.notifySaved(savedPath, stoppedEarly, videoFailed),', 'show: (savedPath, stoppedEarly, videoFailed) => tray.notifySaved(savedPath, stoppedEarly, videoFailed),');
  return source;
}
/** A buildable copy of the app for instrumentation; the checkout itself is never modified. */
export function copySourceWorkspace(root: string, workspace: string): void {
  for (const name of ['src', 'resources', 'build', 'scripts']) fs.cpSync(path.join(root, name), path.join(workspace, name), { recursive: true });
  for (const name of ['package.json', 'pnpm-lock.yaml', 'electron-builder.yml', 'electron-builder.local.yml', 'electron.vite.config.ts', 'tsconfig.node.json', 'tsconfig.web.json', 'tsconfig.base.json']) {
    fs.copyFileSync(path.join(root, name), path.join(workspace, name));
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(workspace, 'node_modules'), 'dir');
}
export function prepareUpdateAcceptance(root: string, workspace: string, runDir: string): void {
  copySourceWorkspace(root, workspace);
  const entry = path.join(workspace, 'src/main/index.ts');
  fs.writeFileSync(entry, instrumentUpdateAcceptance(fs.readFileSync(entry, 'utf8'), runDir));
}
export type CaseResult = { name: string; status: 'pass' | 'fail' | 'blocked' | 'not-run'; detail: string; required: boolean };
export function acceptanceExitCode(cases: CaseResult[]): number {
  if (cases.some(c => c.required && c.status === 'fail')) return 1;
  if (!cases.some(c => c.required) || cases.some(c => c.required && c.status !== 'pass')) return 2;
  return 0;
}

/** Do not send a system-wide shortcut unless it belongs to our sole fixture process. */
export function safeCaptureShortcut(pid: number, runningPids: number[], hotkey: { enabled: boolean; registered: boolean; accelerator: string } | null | undefined): string {
  if (runningPids.length !== 1 || runningPids[0] !== pid) throw new Error('Another RecordStuff process appeared; refusing global input.');
  if (!hotkey?.enabled || !hotkey.registered) throw new Error('Fixture does not own its recording shortcut.');
  return hotkey.accelerator;
}

/**
 * What a starting, recording or saving recorder must do to each settings group, from product intent
 * (docs/system-design/desktop.md), not from what the model currently returns: preferences and update
 * actions lock; language, appearance, the icon's click (nothing a session holds depends on it) and the
 * About links and read-only shortcut lists stay usable; the output folder keeps Show in Finder and locks only Change…. A group missing
 * from this table, or a listed group the panel no longer offers, fails until someone classifies it here.
 */
/**
 * `session`: usable while a recording in progress offers it, whatever the lock (the Recording Studio's mutes, plan 075
 * D19). `{ session: true, lockedChoices }`: the same while busy, its listed choices locked then, and judged as any
 * preference between recordings (the input device, switched while recording, plan 079 D3).
 */
export type BusyPolicy = "locked" | "available" | "session" | { lockedChoices: readonly string[]; session?: true };
export const BUSY_SETTINGS_POLICY: Readonly<Record<string, BusyPolicy>> = {
  // The Recording source control's screens and windows (issue #53), locked together.
  screen: "locked", window: "locked", returnToDefaultScreen: "locked", outputFolder: { lockedChoices: ["change"] }, fileName: "locked", countdown: "locked", countdownSound: "locked", studioOnStart: "locked", raiseWindow: "locked", hideMenuBar: "locked", hideDock: "locked", hideDesktop: "locked", hideTaskbar: "locked", editableRecording: "locked", recordSystemAudio: "locked", microphone: "locked", videoQuality: "locked", resolutionCap: "locked", frameRate: "locked", hotkey: "locked",
  openAtLogin: "locked", notifications: "locked", updateChecks: "locked", updates: "locked", localData: "locked", versionCache: "locked", keptEdits: "locked",
  language: "available", appearance: "available", trayClick: "available", log: "available", about: "available",
  // The first-launch guide's way back (2026-10-26): opening it changes nothing a recording holds; its inputs lock in it.
  setupGuide: "available",
  // The Recording Studio's Start, Cancel and Stop (plan 075, D19) act on the session itself.
  studioControls: { lockedChoices: ["saving"] },
  systemAudio: "session", microphoneAudio: "session",
  // Switches the microphone of a recording that records one (plan 079, D3); Search for devices waits for the end. The
  // Studio's microphone picker is the same choice (plan 097).
  microphoneDevice: { session: true, lockedChoices: ["search"] }, studioMicrophoneDevice: { session: true, lockedChoices: ["search"] },
  // The Studio's choices over the preview (plan 097, D1): the recording type, the screen, the system audio's picker (plan
  // 101) and the microphone's switch, the same settings as Recording settings', locked with them.
  studioType: "locked", studioScreen: "locked", studioSystemAudio: "locked", studioMicrophone: "locked",
  studioHideMenuBar: "locked", studioHideDock: "locked", studioHideDesktop: "locked", studioHideTaskbar: "locked",
  // The Source picker's windows and the app's sound alone (plan 103, D4 and D14; issue #53): sources, locked with them.
  studioWindow: "locked", studioOtherAppsAudio: "locked",
  // The input's level between recordings (plan 079, D1): at rest while busy.
  microphoneLevel: "locked",
  // Its faders are settings a recording takes from its next sound on (D21), so they stay usable.
  systemGain: "available", microphoneGain: "available",
  "shortcutList:global": "available", "shortcutList:window": "available", "shortcutList:recordings": "available",
  "shortcutList:player": "available", "shortcutList:fullScreen": "available", "shortcutList:editor": "available",
};
/**
 * Groups offered only in some contexts: the system audio's and the microphone's meters and faders while they are on
 * (plan 075, D19; plan 101), the microphone's input
 * level while it is on and allowed (plan 079, D1), the setup guide's row on macOS only (2026-10-26), and the system's
 * chrome: three switches on macOS, the taskbar's unavailable one on Windows (plan 099), and the edits kept for
 * recordings out of the Recordings tab, only while there are any (plan 100), and Bring the recorded window to the front
 * on macOS only (2026-12-02).
 */
const OPTIONAL_GROUPS: ReadonlySet<string> = new Set(["systemAudio", "systemGain", "microphoneAudio", "microphoneGain", "microphoneLevel", "setupGuide", "keptEdits", "raiseWindow",
  ...["hideMenuBar", "hideDock", "hideDesktop", "hideTaskbar"].flatMap(id => [id, `studio${id[0]!.toUpperCase()}${id.slice(1)}`])]);
export type LockSnapshot = { recording: RecordingState; model: TrayModel; settings: SettingsView };

/**
 * The tray and settings contract of one recorder state. Only recording shows REC and Stop; every busy
 * state, the countdown included, locks preferences, including the tray's output-folder change; a
 * settled recorder unlocks them. The tray never offers update actions, and the panel disables a
 * locked group's controls with it.
 */
export function assertLockContract(s: LockSnapshot): void {
  const state = s.recording.type;
  const busy = state === "starting" || state === "countdown" || state === "recording" || state === "stopping";
  assert.equal(s.model.title, state === "recording" ? "REC" : "", `tray title while ${state}`);
  const items = s.model.menu.flatMap(i => i.kind === "item" ? [i] : []);
  // Located by action: failure-history lines may precede the recording status.
  const stops = items.filter(i => i.action === "stop");
  if (state === "recording") assert(stops.length === 1 && stops[0]!.enabled, "one enabled Stop while recording");
  else assert.equal(stops.length, 0, `no Stop while ${state}`);
  for (const i of items) {
    assert(i.action !== "checkUpdates" && i.action !== "openUpdate" && !i.label.startsWith("Download "), `tray update action while ${state}: ${i.label}`);
    if (busy) assert(!(i.action === "changeOutputDir" && i.enabled), `output folder change enabled while ${state}`);
  }
  const ids = s.settings.groups.map(g => g.id);
  const unknown = ids.filter(id => !Object.hasOwn(BUSY_SETTINGS_POLICY, id));
  assert.deepEqual(unknown, [], `settings groups without a lock policy: ${unknown.join(", ")}`);
  const missing = Object.keys(BUSY_SETTINGS_POLICY).filter(id => !ids.includes(id) && !OPTIONAL_GROUPS.has(id));
  assert.deepEqual(missing, [], `settings groups no longer offered: ${missing.join(", ")}`);
  for (const group of s.settings.groups) {
    const policy = BUSY_SETTINGS_POLICY[group.id]!;
    const lockedChoices: readonly string[] = typeof policy === "object" ? policy.lockedChoices : [];
    const available = policy !== "locked";
    // Turning the countdown off disables its sound control even when idle.
    const countdownOff = s.settings.groups.find(g => g.id === "countdown")?.choices.some(c => c.checked && c.id === "0");
    // Shown unavailable with why on Windows, where the engine cannot (Hide taskbar, plan 076's D6; editableRecording, plan 087).
    // Open at login is the same in a build that is not the installed app, such as the `dist/` bundle these rounds run (2026-12-07).
    const unavailable = (group.id === "hideTaskbar" || group.id === "studioHideTaskbar" || group.id === "editableRecording" || group.id === "openAtLogin") && group.note !== undefined;
    // The input device follows the microphone's switch even when idle (plan 074).
    const microphoneOff = s.settings.groups.find(g => g.id === "microphone")?.choices.some(c => c.checked && c.id === "off");
    const enabled = (available || !busy) && !(group.id === "countdownSound" && countdownOff) && !((group.id === "microphoneDevice" || group.id === "studioMicrophoneDevice") && microphoneOff) && !unavailable;
    const session = policy === "session" || (typeof policy === "object" && policy.session === true);
    if (!session || (typeof policy === "object" && !busy)) assert.equal(group.enabled, enabled, `settings group ${group.id} while ${state}`);
    // A permitted group must stay usable choice by choice, not only as a group; a partly locked one locks exactly its listed choices.
    // The Recording Studio's Start (plan 075, D19) is usable exactly when the tray's is.
    const trayStarts = s.model.menu.some(item => item.kind === "item" && item.action === "start" && item.enabled);
    if (available) for (const choice of [...group.choices, ...group.actions ?? []]) {
      const locked = group.id === "studioControls" && choice.id === "start" ? !trayStarts : busy && lockedChoices.includes(choice.id);
      assert.equal(choice.enabled, !locked, `settings choice ${group.id}/${choice.id} while ${state}`);
    }
  }
}

/** Refuse existing evidence without invoking any app/build work. */
export function createAcceptanceOutput(dir: string): void {
  fs.mkdirSync(dir);
}
