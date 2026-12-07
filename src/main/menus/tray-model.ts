/**
 * Pure state-to-presentation projection for the native tray. See
 * docs/system-design/desktop.md.
 *
 * The tray holds only what is to be done now: the state's primary action (start, stop or cancel,
 * and the fix when permission, the output folder or an unavailable display blocks recording),
 * Open RecordStuff with Show last recording (the window on Recordings, the newest take focused),
 * the status lines with unread failures, and Quit. The recordings, reviewed failures, the output
 * folder, the log and every preference but the microphone's switch (plan 074) live in the app's window ([settings-model.ts](../settings/settings-model.ts)); this model never builds a
 * submenu, so what it returns is exactly what the menu shows.
 */
import { failureReason } from "../recording/recording-result";
import { displayLabel, displayFailureText, windowName } from "../../shared/display";
import { editableRecordingsAvailable } from "../../shared/editable";
import { displayResolution, primaryDisplayChoosable, uniqueDisplay, type DisplayResolution } from "../display/display-source";
import type { EarlyStop } from "../../shared/session-record";
import type { TrayClick } from "../../shared/appearance";
import type { QuitDeferral } from "../app/quit-feedback";
import path from "node:path";
import { DEFAULT_LANGUAGE, sentences, translate as t, type Language, type PlainMessageKey } from "../../shared/i18n";
import type { ErrorCode, RecordingState } from "../../shared/state";
import { describeAccelerator, settingsShortcut as openShortcut, type HotkeyAccelerator } from "../../shared/hotkey";

import { QUITTING_TEXT, abbreviateHome, type AppAction, type AppContext } from "../app/ui-model";
import { defaultIsNext, inputNames, inputProblems, screenName } from "../settings/model/inputs";
import { lostText, sourceName } from "../settings/model/recording";
import { APP_NAME } from "../lib/app-name";
import { preferencesUnlocked } from "../recording/recording-lock";

/**
 * One same-size template per state (plan 040): only `REC` changes the item
 * width. `busy` is starting or saving; `countdown` shows no title because the
 * corner of the recorded screen carries the digits.
 */
export type TrayIcon = "idle" | "busy" | "countdown" | "recording" | "warning";
export type TrayMenuItem =
  | { kind: "separator" }
  | {
      kind: "item"; label: string; enabled: boolean; action?: AppAction; toolTip?: string;
      /** A registered shortcut shown right-aligned in the native menu (plan 048); the menu never registers it. */
      accelerator?: string;
      /** A checkbox item, checked or not (plan 074's microphone); absent is a plain item. */
      checked?: boolean;
      /** A group's heading (2026-10-26): macOS's section header, elsewhere a line that cannot be chosen. */
      header?: true;
      /** Record screen ▸'s displays (plan 103, D2): the one submenu the tray has. */
      submenu?: TrayMenuItem[];
    };
export interface TrayModel {
  icon: TrayIcon;
  title: string;
  tooltip: string;
  menu: TrayMenuItem[];
}

function disabled(label: string): TrayMenuItem {
  return { kind: "item", label, enabled: false };
}
function item(label: string, action: AppAction, toolTip?: string, accelerator?: string): TrayMenuItem {
  return {
    kind: "item", label, enabled: true, action,
    ...(toolTip === undefined ? {} : { toolTip }),
    ...(accelerator === undefined ? {} : { accelerator }),
  };
}
const SEPARATOR: TrayMenuItem = { kind: "separator" };

/**
 * One group order for every state (plan 048): the state's actions, the window, the status
 * lines with unread failures, then the app. Actions lead so Start recording is the first item
 * and the status never pushes it or the window down (2026-10-09). An empty group is omitted,
 * so no separator leads, trails or doubles and an item never changes places.
 */
function grouped(...groups: TrayMenuItem[][]): TrayMenuItem[] {
  return groups.filter((group) => group.length > 0).flatMap((group, index) => (index ? [SEPARATOR, ...group] : group));
}
/** The registered recording shortcut: the native menu's right-aligned column and the tooltips name only this one. */
function registeredShortcut(ctx: AppContext): HotkeyAccelerator | undefined {
  return ctx.hotkey.enabled && ctx.hotkey.registered ? ctx.hotkey.accelerator : undefined;
}
/**
 * The app's window, reachable in every state, under the shortcut that opens it (2026-10-04: it holds the
 * recordings, so the menu opens RecordStuff rather than its settings). Reviewed failures, the output folder
 * and the log live there; the menu keeps only what is to be done now.
 */
function windowsGroup(ctx: AppContext): TrayMenuItem[] {
  const { language, settingsShortcut } = ctx;
  const explanation = settingsShortcut?.kind === "conflict"
    ? t("The shortcut for RecordStuff is the recording shortcut: open RecordStuff above to change it.", language)
    : settingsShortcut?.kind === "failed" ? t("The shortcut for RecordStuff is unavailable: another app may use it. Open RecordStuff above.", language) : undefined;
  return [
    item(t("Open RecordStuff", language), "openSettings", undefined, settingsShortcut?.kind === "registered" ? openShortcut(ctx.platform) : undefined),
    // The window at its Recording Studio (plan 075, D19): the preview, the camera's place and the controls.
    item(t("Open Recording Studio…", language), "openStudio"),
    // The window itself, on Recordings with the newest take focused: never the folder.
    item(t("Show last recording", language), "showLastRecording"),
    ...(explanation ? [disabled(explanation)] : []),
  ];
}
const QUIT_DEFERRED = {
  media: "Quit or relaunch postponed: recording work is pending. Try again when it finishes.",
  metadata: "Quit or relaunch postponed: settings or the log are being written. Try again in a moment.",
} as const satisfies Record<QuitDeferral, PlainMessageKey>;
/** Windows keeps only the first 127 UTF-16 units of a notification-area tooltip (`NOTIFYICONDATA.szTip`) and drops the rest unmarked. */
const WINDOWS_TOOLTIP_MAX = 127;
/** Over that limit the cut is marked: the menu repeats every line in full. */
function fitTooltip(platform: NodeJS.Platform, text: string): string {
  if (platform !== "win32" || text.length <= WINDOWS_TOOLTIP_MAX) return text;
  return `${text.slice(0, WINDOWS_TOOLTIP_MAX - 1).trimEnd()}…`;
}
/**
 * Quit alone ends the menu: Show log moved to RecordStuff → General (2026-10-04). While a quit waits only for saves in
 * the background, the way out without them stands beside it (2026-10-09).
 */
function appGroup(ctx: AppContext): TrayMenuItem[] {
  const language = ctx.language;
  return [
    ...(ctx.quitWithoutWaiting ? [item(t("Quit Without Waiting for the Save", language), "quitWithoutWaiting",
      t("The recording is kept as it is and reported when RecordStuff opens again.", language))] : []),
    item(t("Quit RecordStuff", language), "quit"),
  ];
}
function permissionActions(needsRelaunch: boolean, language: Language): TrayMenuItem[] {
  const hint = t(
    "If capture still fails after you allow access, relaunch RecordStuff.",
    language,
  );
  return needsRelaunch
    ? [item(t("Relaunch", language), "relaunch", hint)]
    : [
        item(t("Open System Settings", language), "openPermissionSettings"),
        item(t("Already allowed? Relaunch RecordStuff", language), "relaunch", hint),
      ];
}
/** Tooltip naming the registered shortcut, if any: Start recording and Stop share one text, Cancel recording has its own. */
function shortcutHint(ctx: AppContext, key: "Start / stop recording with {value}" | "Cancel recording with {value}"): string | undefined {
  const accelerator = registeredShortcut(ctx);
  return accelerator ? t(key, ctx.language, { value: describeAccelerator(accelerator, ctx.platform) }) : undefined;
}
export function trayModel(state: RecordingState, ctx: AppContext): TrayModel {
  return trayParts(state, ctx).model;
}
/** The model with the state's actions and first status line, which `recordMenu` takes on their own. */
function trayParts(state: RecordingState, ctx: AppContext): { model: TrayModel; actions: TrayMenuItem[]; line?: TrayMenuItem } {
  const language = ctx.language;
  const text = (key: PlainMessageKey): string => t(key, language);
  const results = ctx.recordingResults ?? [];
  const unread = results.filter(r => !r.acknowledged);
  const unreadText = t("Unreviewed recording failures: {value}", language, { value: String(unread.length) });
  // Unread failures close the status group; reviewed ones live in the window's Failures tab.
  const unreadGroup: TrayMenuItem[] = unread.length ? [disabled(unreadText), item(text("View recording failures…"), "openRecordingResult")] : [];
  const windows = windowsGroup(ctx);
  const app = appGroup(ctx);
  const shortcut = registeredShortcut(ctx);
  // What a notification alone may not have told (plan 056): they sit with the state, in every state.
  const notes = [
    ...(ctx.errorBoxHeld ? [text("An unexpected error occurred. See the log for details.")] : []),
    ...(ctx.quitDeferred ? [text(QUIT_DEFERRED[ctx.quitDeferred])] : []),
    // Saves go on in the background whatever the state, a new recording's included (2026-10-09).
    ...(ctx.saving ?? []).map(({ file, slow }) => t(slow ? "Still saving {file}. The drive may not be responding." : "Saving {file}…", language, { file })),
  ];
  // A quit in progress ignores every other action (the quit stops capture itself), so none looks available.
  const settled = (entries: TrayMenuItem[]): TrayMenuItem[] => ctx.quitting
    ? entries.map(entry => entry.kind === "item" && entry.action !== "quit" && entry.action !== "quitWithoutWaiting" ? { ...entry, enabled: false } : entry)
    : entries;
  /**
   * `lines` are the state's own status lines, shown under the window with the notes after them (2026-10-09).
   * `lead` puts them above the actions instead, which only the permission line needs: its steps mean nothing
   * without it, and nothing can be recorded.
   */
  const model = (icon: TrayIcon, title: string, status: string, actions: TrayMenuItem[], lines: string[] = [], lead = false, alerts: string[] = []) => {
    const leading = lead ? lines.map(disabled) : [];
    const statusGroup = [...(lead ? [] : lines), ...notes].map(disabled);
    return {
      model: {
        icon: icon === "idle" && unread.length > 0 ? "warning" : icon,
        title,
        // The state and what it holds back, nothing about clicking: what a click does is the user's choice (2026-10-04).
        tooltip: fitTooltip(ctx.platform, [`${APP_NAME}: ${status}`, ...alerts, ...notes, ...(unread.length > 0 ? [unreadText] : [])].join("\n")),
        menu: settled(grouped([...leading, ...actions], windows, [...statusGroup, ...unreadGroup], app)),
      },
      actions: settled(actions),
      ...(lines[0] === undefined ? {} : { line: disabled(lines[0]) }),
    };
  };
  // A settled recorder shows no work of its own, so a quit waiting on cleanup would look like nothing happened.
  if (ctx.quitting && preferencesUnlocked(state)) {
    const quitting = text(QUITTING_TEXT[ctx.quitStep ?? "media"]);
    return model("busy", "", quitting, [], [quitting]);
  }
  switch (state.type) {
    case "needsPermission":
      return model("idle", "", text("Screen recording permission required"), permissionActions(state.needsRelaunch, language),
        [text("Screen recording permission required")], true);
    case "idle": {
      const resolution = displayResolution(ctx.displays, ctx.display);
      // Whether the default screen is connected matters only while it is what comes next: with the setting off there is
      // none, and a source chosen for one recording is not it (issue #53, council round 4).
      const defaultMatters = defaultIsNext(ctx);
      const status = state.outputDirUnavailable ? text("Output folder unavailable")
        : !resolution.ok && defaultMatters ? displayFailureText(resolution.detail, language)
        : ctx.display.kind === "display" && resolution.ok && defaultMatters ? t("Ready — {label}", language, { label: displayLabel(resolution, language) }) : text("Ready");
      // A plain "Ready" says no more than Start recording below, so the line shows only when it says more: what stops
      // the next recording (2026-10-05). Start recording names the source since plan 103 (D2), so a chosen display
      // needs no line of its own either. The tooltip keeps the status.
      const plain = !state.outputDirUnavailable && (resolution.ok || !defaultMatters);
      const lines = plain ? [] : [status];
      if (ctx.displayFailure) lines.push(t("Last display failure: {reason}", language, { reason: displayFailureText(ctx.displayFailure, language) }));
      // Windows without Media Foundation (plan 078): nothing can encode, so the menu names why and the fix instead.
      if (ctx.mediaComponentsMissing) {
        const missing = text("Windows's media components are missing, so recording cannot start.");
        return model("idle", "", missing, [
          disabled(text("Start recording")),
          item(text("Open Optional features…"), "openOptionalFeatures"),
        ], [missing]);
      }
      // With editable recordings off, one recording can be editable all the same (2026-10-25, the maintainer's
      // request): the setting stays off, and the next recording is plain again. macOS and Windows, where the engine records tracks.
      const offerEditable = editableRecordingsAvailable(ctx.platform) && !ctx.editableRecording;
      const editableTip = text("This recording keeps the camera and each sound apart, so Edit… can change them. Editable recordings stay off.");
      // Nothing chosen (issue #53, 2026-12-05: the setting off, or the chosen source went): the sources themselves start,
      // under a heading that says so, and what went if anything did; editable recording offers the same list.
      if (ctx.sourceChoice === "none") {
        const actions: TrayMenuItem[] = [...chooseHeadings(ctx), ...sourceItems(ctx, "menu")];
        if (offerEditable) actions.push({ kind: "item", label: text("Start editable recording"), enabled: true, toolTip: editableTip, submenu: sourceItems(ctx, "editable") });
        if (state.outputDirUnavailable) actions.push(item(text("Change output folder…"), "changeOutputDir", ctx.outputDir));
        return model("idle", "", status, [...actions, ...inputItems()], lines, false, inputAlerts());
      }
      // Whenever a left click would start: the same toggle, countdown included (plan 048), naming what it records
      // (plan 103, D2; issue #53), the default screen marked as such.
      const source = startSourceName(ctx, resolution);
      const actions = [item(source === undefined ? text("Start recording") : t("Start recording: {source}", language, { source }), "start",
        shortcutHint(ctx, "Start / stop recording with {value}"), shortcut)];
      if (offerEditable) actions.push(item(text("Start editable recording"), "startEditable", editableTip));
      // The one folder item left: the fix, while the folder is what stops the next recording.
      if (state.outputDirUnavailable) actions.push(item(text("Change output folder…"), "changeOutputDir", ctx.outputDir));
      // Likewise the way back from a chosen display that is gone, as Settings offers it.
      else if (!resolution.ok && defaultMatters && primaryDisplayChoosable(ctx.displays)) actions.push(item(text("Use Primary display"), { setDisplay: { kind: "primary" } }));
      // Then the other sources (D2), each starting at once: a window picked by click, or a screen. No window is listed
      // here: a menu has no thumbnails or highlight to tell windows with the same title apart.
      actions.push(...otherSources(ctx));
      return model("idle", "", status, [...actions, ...inputItems()], lines, false, inputAlerts());
      // The one preference in the menu (plan 074, the maintainer's choice): narrating is decided per recording, where
      // recordings start. Idle's only, since a session locks it as Settings does. Under a heading that says what the
      // ticks mean (2026-10-26, the maintainer's request: "Record microphone" read as an action, or as a permission), the
      // inputs by name alone, as macOS menus group their choices.
      // Each input on is named with its device (plan 097), and a known problem adds a line under it that opens the
      // Recording Studio, where it is fixed; a problem only a session can tell waits for one.
      function inputItems(): TrayMenuItem[] {
        const items: TrayMenuItem[] = [];
        const microphone = ctx.microphone?.enabled ?? false;
        const names = inputNames(ctx);
        const problems = inputProblems(state, ctx);
        const named = (input: PlainMessageKey, on: boolean, device: string): string => on ? t("{input} — {device}", language, { input: text(input), device }) : text(input);
        const problemLine = (problem: { text: string; waiting?: true } | undefined): TrayMenuItem[] =>
          problem && !problem.waiting ? [item(problem.text, "openStudio", text("Opens the Recording Studio."))] : [];
        items.push(SEPARATOR, { kind: "item", label: text("Include in recordings"), enabled: false, header: true });
        // The system's sound first (plan 101): no device and no permission of its own, so no name and no problem line.
        const systemAudio = ctx.systemAudio ?? true;
        items.push({ kind: "item", label: text("System audio"), enabled: true, action: { setSystemAudio: !systemAudio }, checked: systemAudio });
        items.push({ kind: "item", label: named("Microphone", microphone, names.microphone), enabled: true, action: { setMicrophone: !microphone }, checked: microphone });
        items.push(...problemLine(problems.microphone));
        // The camera's switch beside it (plan 075, D10), where the camera is available.
        if (ctx.camera?.available) {
          const camera = ctx.camera.enabled;
          items.push({ kind: "item", label: named("Camera", camera, names.camera), enabled: true, action: { setCamera: !camera }, checked: camera });
          items.push(...problemLine(problems.camera));
        }
        return items;
      }
      function inputAlerts(): string[] {
        const problems = inputProblems(state, ctx);
        return [problems.microphone, problems.camera].filter((problem) => problem && !problem.waiting).map((problem) => problem!.text);
      }
    }
    case "starting":
      // The shortcut cancels too once the start has lasted a second (plan 065), so it is named as in the countdown.
      return model("busy", "", text("Starting… Check for system permission prompts"), [
        item(text("Cancel recording"), "cancelCountdown", shortcutHint(ctx, "Cancel recording with {value}"), shortcut),
      ], [text("Starting… Check for system permission prompts")]);
    case "countdown": {
      const seconds = { seconds: state.remaining };
      // No status line: an open menu keeps its items, so its seconds would go stale, and the
      // stopwatch and Cancel recording already say it (2026-10-05).
      return model("countdown", "", t("Recording starts in {seconds} s", language, seconds), [
        item(text("Cancel recording"), "cancelCountdown", shortcutHint(ctx, "Cancel recording with {value}"), shortcut),
      ]);
    }
    case "recording": {
      // A problem that starts mid-recording, and an input a plain recording leaves out (plan 097, D5): said here, with
      // the Studio closed too, and in the tooltip; each opens the Recording Studio. No notification over the recording.
      const problems = inputProblems(state, ctx);
      const audio = ctx.audioSession;
      const alerts = [
        ...[problems.camera, problems.microphone].filter((problem) => problem?.session && !problem.waiting).map((problem) => problem!.text),
        ...(audio && !audio.editable && audio.microphone?.muted ? [text("Microphone not recorded")] : []),
        ...(audio && !audio.editable && audio.systemMuted ? [text("System audio not recorded")] : []),
      ];
      // `REC` beside the icon and Stop say it; the line is gone (2026-10-05). A window's recording names the window
      // and the time it has recorded (plan 103, D9); choosing it brings the window forward (D10): its app on macOS, the
      // window itself on Windows. Stop stays first, as Start recording is in idle, and the window's line follows it
      // (2026-12-03, the maintainer's request).
      const window = ctx.recordingWindow;
      const windowLine: TrayMenuItem[] = window ? [item(recordingWindowLine(window, language), "showRecordedWindow")] : [];
      return model("recording", "REC", window ? recordingWindowLine(window, language) : text("Recording"), [
        item(text("Stop"), "stop", shortcutHint(ctx, "Start / stop recording with {value}"), shortcut),
        ...windowLine,
        // Hide and show the camera while a plain recording runs (plan 075, D13); no global shortcut. An editable
        // recording's camera is hidden afterwards in Edit… (plan 097, D6).
        ...(ctx.camera?.session && !audio?.editable ? [{ kind: "item" as const, label: text(ctx.camera.session.hidden ? "Show camera" : "Hide camera"), enabled: true,
          action: { setCameraHidden: !ctx.camera.session.hidden } }] : []),
        ...alerts.map((alert) => item(alert, "openStudio", text("Opens the Recording Studio."))),
      ], [], false, alerts);
    }
    case "stopping":
      return model("busy", "", text("Saving…"), [], [text("Saving…")]);
  }
}

/**
 * What idle's Start recording records (D2; issue #53): the source chosen for one recording, or the default screen,
 * marked as such while recordings go back to it. A default screen that is gone leaves the item plain.
 */
function startSourceName(ctx: AppContext, resolution: DisplayResolution): string | undefined {
  if (ctx.sourceChoice === "once" && ctx.source) return sourceName(ctx, ctx.source);
  if (!resolution.ok || !resolution.label.trim()) return undefined;
  // The display by the name the system gives it now.
  const name = resolution.label.trim();
  return ctx.returnToDefaultScreen ?? true ? t("{label} — Default", ctx.language, { label: name }) : name;
}

/** The screens that can be chosen, the primary first, each by its name and the default marked (issue #53). */
function screenItems(ctx: AppContext, entry: "menu" | "editable"): TrayMenuItem[] {
  const choosable = ctx.displays.filter((display) => uniqueDisplay(ctx.displays, display.id) !== undefined);
  const ordered = [...choosable].sort((a, b) => Number(b.primary) - Number(a.primary));
  const returns = ctx.returnToDefaultScreen ?? true;
  const defaultId = ctx.display.kind === "display" ? ctx.display.id : ctx.displays.find((display) => display.primary)?.id;
  return ordered.map((display) => {
    const name = screenName(ctx, { kind: "display", id: display.id, label: display.label });
    const label = returns && display.id === defaultId ? t("{label} — Default", ctx.language, { label: name }) : name;
    // Every screen by the id it was shown with: the resolver tells whether it is still the default screen when it is
    // chosen, so a choice never moves to whichever display becomes primary meanwhile (council rounds 1 and 3).
    const preference = { kind: "display" as const, id: display.id, label: display.label };
    return item(label, entry === "editable" ? { recordDisplayEditable: preference } : { recordDisplay: preference });
  });
}

/** The nothing-chosen layout's sources (issue #53): every screen, then Record a window…, each starting at once. */
function sourceItems(ctx: AppContext, entry: "menu" | "editable"): TrayMenuItem[] {
  return [...screenItems(ctx, entry), item(t("Record a window…", ctx.language), entry === "editable" ? "pickWindowEditable" : "pickWindow",
    t("Click the window to record. Esc cancels.", ctx.language))];
}

/**
 * The heading over the sources when nothing is chosen (issue #53), under a line saying what went if anything did: two
 * short lines keep the menu narrow (the desktop round of 2026-12-05).
 */
function chooseHeadings(ctx: AppContext): TrayMenuItem[] {
  const heading = (label: string): TrayMenuItem => ({ kind: "item", label, enabled: false, header: true });
  return [...(ctx.lost ? [heading(lostText(ctx, ctx.lost))] : []), heading(t("Choose a source to start recording", ctx.language))];
}

/**
 * The shortcut's popup when nothing is chosen (issue #53, the maintainer's choices of 2026-12-05): the same heading and
 * sources as the menu's nothing-chosen layout, at the top centre of the screen.
 */
export function sourcesPopup(ctx: AppContext): TrayMenuItem[] {
  return [...chooseHeadings(ctx), ...sourceItems(ctx, "menu")];
}

/**
 * The other sources once one is set (D2; issue #53, the review's rounds 2–6): Record a window…, then the screens, each
 * starting at once. Several are a submenu, Record a screen ▸; one is a plain item, only when the first item does not
 * already record it.
 */
function otherSources(ctx: AppContext): TrayMenuItem[] {
  const window = item(t("Record a window…", ctx.language), "pickWindow", t("Click the window to record. Esc cancels.", ctx.language));
  const screens = screenItems(ctx, "menu");
  if (screens.length > 1) return [window, { kind: "item", label: t("Record a screen", ctx.language), enabled: true, submenu: screens }];
  const only = screens[0];
  if (!only || only.kind !== "item" || ctx.sourceChoice !== "once" || ctx.source?.kind !== "window") return [window];
  return [window, { ...only, label: t("Record {screen}", ctx.language, { screen: only.label }) }];
}

/** The line under Stop while a window records (D9): the window, and the time when the menu opened. */
function recordingWindowLine(window: NonNullable<AppContext["recordingWindow"]>, language: Language): string {
  const name = windowName(window.app, window.title, language);
  if (window.elapsedSeconds === undefined) return t("Recording: {window}", language, { window: name });
  const seconds = Math.max(0, Math.floor(window.elapsedSeconds));
  const two = (value: number): string => String(value).padStart(2, "0");
  const minutes = `${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
  const time = seconds >= 3600 ? `${Math.floor(seconds / 3600)}:${minutes}` : minutes;
  return t("Recording: {window} · {time}", language, { window: name, time });
}

/**
 * The Record menu in the macOS menu bar, and the Dock icon's menu, while the window is open (2026-10-04, at the
 * maintainer's request): the tray's state actions, Stop named in full since no state line stands above it, then
 * the newest take. The state lines stay in the tray: a countdown rewrites its line every second, which would
 * rebuild a menu the user may have open. A state with no action, saving or a quit in progress, keeps its line.
 */
export function recordMenu(state: RecordingState, ctx: AppContext): TrayMenuItem[] {
  const { model, actions: stateActions, line } = trayParts(state, ctx);
  // The microphone's and the camera's switches stay the tray's, with their heading and the line before it: this menu
  // holds what is done now, and the window it stands beside has the switches.
  const heading = stateActions.findIndex(entry => entry.kind === "item" && entry.header);
  const kept = heading > 0 && stateActions[heading - 1]?.kind === "separator" ? stateActions.slice(0, heading - 1) : stateActions;
  const actions = kept.filter(entry => entry.kind !== "item" || (entry.checked === undefined && !entry.header)).map(entry => entry.kind === "item" && entry.action === "stop" ? { ...entry, label: t("Stop recording", ctx.language) } : entry);
  const last = model.menu.find(entry => entry.kind === "item" && entry.action === "showLastRecording");
  return [...(actions.length ? actions : line ? [line] : []), ...(last ? [SEPARATOR, last] : [])];
}

/**
 * The menu as `tray: menu opened` logs it each time it pops up (plan 063):
 * what Electron is given, so a native acceptance runner can compare the NSMenu
 * it reads through Accessibility with the production model for the same state.
 */
export function menuLogText(menu: readonly TrayMenuItem[]): string {
  return JSON.stringify(menuLogEntries(menu));
}
function menuLogEntries(menu: readonly TrayMenuItem[]): unknown[] {
  return menu.map(entry => entry.kind === "separator" ? { separator: true }
    : { label: entry.label, enabled: entry.enabled, ...(entry.accelerator === undefined ? {} : { accelerator: entry.accelerator }),
      ...(entry.checked === undefined ? {} : { checked: entry.checked }), ...(entry.header ? { header: true } : {}),
      ...(entry.submenu ? { submenu: menuLogEntries(entry.submenu) } : {}) });
}

export interface NotificationText {
  title: string;
  body: string;
}
const notice = (body: string): NotificationText => ({ title: APP_NAME, body });
export function savedNotification(
  savedPath: string,
  platform: NodeJS.Platform,
  language?: Language,
  stoppedEarly?: EarlyStop,
  /** An editable recording whose Video could not be prepared (plan 100, D6): said, with what to do. */
  videoFailed?: boolean,
): NotificationText {
  const file = path.basename(savedPath);
  if (videoFailed) {
    // What to do, short enough for a banner's lines (2026-11-01): ⌥-drag and what it gives are said on the card.
    return notice(t("Saved {file}, but its video could not be prepared. Drag it again to retry.", language, { file }));
  }
  if (stoppedEarly === "lowDisk") return notice(t("Saved {file}. Stopped early: the disk is almost full.", language, { file }));
  // The recorded window closed (plan 103, D12): saved, as the person's own stop would be.
  if (stoppedEarly === "windowClosed") return notice(t("Window closed — recording saved as {file}.", language, { file }));
  if (stoppedEarly === "sleep") {
    return notice(t(platform === "darwin" ? "Saved {file}. Stopped because the Mac went to sleep."
      : "Saved {file}. Stopped because the computer went to sleep.", language, { file }));
  }
  return notice(t("Saved {file}", language, { file }));
}
/** The reason, then how to reach the result section, joined per language (plan 035 D1). */
export function recordingFailureNotification(code: ErrorCode, language: Language = DEFAULT_LANGUAGE): NotificationText {
  return { title: t("Recording failed", language),
    body: sentences([failureReason(code, language), t("Click for details.", language)], language) };
}
export function permissionNotification(needsRelaunch: boolean, language?: Language): NotificationText {
  return notice(
    t(
      needsRelaunch
        ? "RecordStuff cannot capture the screen. Allow screen recording in System Settings, then click to relaunch."
        : "RecordStuff needs screen recording access. Click to open System Settings.",
      language,
    ),
  );
}
export function settingsWriteFailedNotification(
  chosenDir: string,
  homeDir: string,
  language?: Language,
): NotificationText {
  return notice(
    t("Could not change the output folder. Try choosing {path} again.", language, {
      path: abbreviateHome(chosenDir, homeDir),
    }),
  );
}
export function folderRefusedNotification(chosenDir: string, homeDir: string, language?: Language): NotificationText {
  return notice(t("A recording started, so the output folder is unchanged. Choose {path} again after it ends.", language, {
    path: abbreviateHome(chosenDir, homeDir),
  }));
}
export function displayWriteFailedNotification(language?: Language): NotificationText {
  return notice(t("Could not save the screen setting.", language));
}
export function qualityWriteFailedNotification(language?: Language): NotificationText {
  return notice(t("Could not save recording quality. Your previous settings are still in use.", language));
}
export function languageWriteFailedNotification(language?: Language): NotificationText {
  return notice(t("Could not save the language. Your previous language is still in use.", language));
}
export function hotkeyRegistrationFailedNotification(
  accelerator: HotkeyAccelerator,
  platform: NodeJS.Platform,
  language?: Language,
): NotificationText {
  return notice(
    t(
      "Could not register {value}; another app may be using it. Open RecordStuff to choose another shortcut.",
      language,
      { value: describeAccelerator(accelerator, platform) },
    ),
  );
}
export function hotkeyWriteFailedNotification(language?: Language): NotificationText {
  return notice(t("Could not save the shortcut. Your previous shortcut is still in use.", language));
}
/** Turning the microphone on found it refused (plan 074); the click opens the pane that allows it. */
export function microphoneDeniedNotification(language?: Language): NotificationText {
  return notice(t("RecordStuff cannot use the microphone. Click to open System Settings.", language));
}
/** Turning the camera on found access refused (plan 075); the click opens its privacy pane. */
export function cameraDeniedNotification(language?: Language): NotificationText {
  return notice(t("RecordStuff cannot use the camera. Click to open System Settings.", language));
}
/** The camera stopped while recording (plan 075), told once the recording ends as the microphone's. */
export function cameraLostNotification(language?: Language): NotificationText {
  return notice(t("The camera dropped out during the recording. The screen was recorded without it while it was out.", language));
}
/** The camera gave no picture in the time it has to start (plan 090, D1), told once the recording ends as a loss is. */
export function cameraNotReadyNotification(language?: Language): NotificationText {
  return notice(t("The camera was not ready when the recording started. The screen was recorded without it until the camera sent a picture.", language));
}
/** Told once the recording ends, as the other capture notices are (plan 074). */
export function microphoneLostNotification(language?: Language): NotificationText {
  return notice(t("The microphone dropped out during the recording. Only system audio was recorded while it was out.", language));
}
/** A launch check found a newer version; the click opens the download page (docs/system-design/desktop.md#update-checks). */
export function updateAvailableNotification(version: string, language?: Language): NotificationText {
  return notice(t("RecordStuff {version} is available. Click to open the download page.", language, { version }));
}
/** Sent when the user turns the switch on, so the confirmation is also the test. */
export function notificationsEnabledNotification(language?: Language): NotificationText {
  return notice(t("Notifications are on. This is what a RecordStuff notification looks like.", language));
}
/**
 * First launch only. On macOS this is also the moment the app spends its one
 * chance at the notification authorization prompt: `Notification.show()` is
 * what raises it, and `UNUserNotificationCenter` only ever offers it while the
 * status is notDetermined. Launch is when the user is already granting this
 * app screen recording, so the ask is in context instead of arriving at the
 * end of their first recording (docs/system-design/desktop.md).
 */
export function trayHintNotification(platform: NodeJS.Platform, language?: Language, trayClick: TrayClick = "record"): NotificationText {
  if (trayClick === "menu") return notice(platform === "darwin"
    ? t("RecordStuff is ready in the menu bar. Click its icon and choose Start recording.", language)
    : t("RecordStuff is ready in the system tray. Click its icon and choose Start recording.", language));
  return notice(platform === "darwin"
    ? t("RecordStuff is ready in the menu bar. Click to start recording; click again to stop.", language)
    : t("RecordStuff is ready in the system tray. Click to start recording; click again to stop.", language));
}
