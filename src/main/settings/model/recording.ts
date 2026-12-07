/**
 * The Recording tab's rows: the screen, the output folder and file name, the countdown and its sound, hiding the
 * menu bar, and the video quality with its size estimate.
 */
import { displayLabel, displayFailureText, windowName, type DisplayInfo, type RecordingSource } from "../../../shared/display";
import { primaryDisplayChoosable, uniqueDisplay } from "../../display/display-source";
import { translate as t, type Language, type PlainMessageKey } from "../../../shared/i18n";
import { editableRecordingsAvailable } from "../../../shared/editable";
import { FRAME_RATES, RESOLUTION_CAPS, VIDEO_QUALITIES, effectiveQuality, estimatedBytesPerMinute, formatBytes, isFrameRateAvailable, type ResolutionCap, type VideoQuality } from "../../../shared/quality";
import { COUNTDOWN_CHOICES } from "../../../shared/countdown";
import { SHOW_SYSTEM_UI } from "../../../shared/system-ui";
import { DEFAULT_FILE_NAME_TEMPLATE, FILE_NAME_TOKEN_LIST, formatFileName } from "../../../shared/file-name";
import type { SettingsChoice } from "../../../shared/settings-panel";
import { abbreviateHome, type AppAction, type AppContext } from "../../app/ui-model";
import { recordedSize } from "./camera";
import { type Group, group, switchChoices } from "./group";
import { chosenDisplayUnavailable, inputNames, screenName } from "./inputs";

const VIDEO_QUALITY_LABELS: Record<VideoQuality, PlainMessageKey> = {
  economy: "Economy",
  standard: "Standard",
  high: "High",
};
const RESOLUTION_CAP_LABELS: Record<Exclude<ResolutionCap, "source">, string> = {
  "1080p": "1080p",
  "1440p": "1440p",
  "4k": "4K",
};

/** A screen choice's name with its size in pixels, as the display reports it: `Built-in Display · 3024×1964`. */
function withResolution(label: string, display: DisplayInfo | undefined): string {
  return display ? `${label} · ${pixels(display)}` : label;
}
function pixels(display: DisplayInfo): string {
  return `${Math.round(display.logicalWidth * display.scaleFactor)}×${Math.round(display.logicalHeight * display.scaleFactor)}`;
}
/** Where a display stands on the desktop, when the OS said: the Screen row then draws the arrangement. */
function displayFrame(display: DisplayInfo, language: Language, isDefault: boolean): SettingsChoice["display"] {
  if (display.x === undefined || display.y === undefined) return undefined;
  return { x: display.x, y: display.y, width: display.logicalWidth, height: display.logicalHeight, primary: display.primary,
    name: displayLabel({ id: display.id, label: display.label }, language), pixels: pixels(display), ...(isDefault ? { isDefault: true } : {}) };
}

/**
 * What the next recording records (issue #53, 2026-12-05): the source chosen for one recording, else the default screen
 * while recordings go back to it, else nothing (the setting off, or the chosen source gone).
 */
export function nextSource(ctx: AppContext): RecordingSource | undefined {
  return ctx.sourceChoice === "none" ? undefined : ctx.source ?? ctx.display;
}

/**
 * The Recording source control's screens (issue #53, the maintainer's decisions of 2026-12-03 and 2026-12-05): the
 * displays as the desktop arranges them, with the window grid of group `windows` under them and a line saying what the
 * next recording records. The one checked is what the next recording records: a window chosen checks no screen, and
 * nothing chosen checks none. While recordings go back to the default screen, it is marked Default whatever is chosen,
 * choosing a screen makes it the default, and a screen chosen for one recording can be chosen again to make it the
 * default; while they do not, there is no default (nor Follow the primary display) and a screen chosen is for one
 * recording.
 */
export function screenGroup(ctx: AppContext, enabled: boolean, windows = "window"): Group {
  const language = ctx.language;
  const preference = ctx.display;
  const next = nextSource(ctx);
  const returns = ctx.returnToDefaultScreen ?? true;
  // A window is only ever chosen for one recording.
  const once = ctx.sourceChoice === "once" || next?.kind === "window";
  const primaryDisplay = ctx.displays.find((display) => display.primary);
  // The display the default screen is: the primary one while following it.
  const defaultId = !returns ? undefined : preference.kind === "display" ? preference.id : primaryDisplay?.id;
  // An id two displays share cannot be chosen.
  const unique = (display: DisplayInfo): boolean => uniqueDisplay(ctx.displays, display.id) !== undefined;
  const choices: Group["choices"] = returns ? [{ id: "primary", label: withResolution(t("Primary display", language), primaryDisplay), enabled: true,
    checked: next?.kind === "primary" && !once, action: { setDisplay: { kind: "primary" } } }] : [];
  for (const display of ctx.displays.filter(unique)) {
    const isDefault = display.id === defaultId;
    const checked = next !== undefined && next.kind !== "window"
      && (next.kind === "display" ? next.id === display.id : once && display.primary);
    // Chosen for one recording while a default exists: choosing it again makes it the default (round 5 of the review).
    const promote = returns && once && checked && !isDefault;
    const frame = displayFrame(display, language, isDefault);
    const label = withResolution(displayLabel(display, language), display);
    choices.push({ id: display.id, label: isDefault ? t("{label} — Default", language, { label }) : label, enabled: true, checked,
      ...(frame ? { display: promote ? { ...frame, caption: t("Choose again to set as default", language) } : frame } : {}),
      ...(promote ? { promote: true, description: t("Selected for the next recording. Choose it again to set it as the default.", language) } : {}),
      action: { setDisplay: { kind: "display", id: display.id, label: display.label } } });
  }
  // The default screen, when it is the one that cannot be recorded.
  const missing = returns && preference.kind === "display" && chosenDisplayUnavailable(ctx) ? preference : undefined;
  if (missing) choices.push({ id: missing.id,
    label: t("{label} — Unavailable", language, { label: displayLabel(missing, language) }), enabled: false, checked: next?.kind === "display" && next.id === missing.id, action: { setDisplay: missing } });
  const result = group("screen", t("Recording source", language), enabled, choices);
  if (returns) result.following = preference.kind === "primary";
  result.source = { windows, next: nextRecording(ctx), kind: next === undefined ? "none" : next.kind === "window" ? "window" : "display",
    hint: t(returns ? "Choose a screen to make it the default. A window you choose is used for the next recording only." : "Choose a screen or a window for the next recording.", language) };
  // Drawn as the desktop's arrangement once every screen that can be chosen knows its place; otherwise a menu.
  const placed = choices.filter((choice) => choice.id !== "primary" && choice.enabled);
  if (placed.length > 0 && placed.every((choice) => choice.display)) result.control = "arrangement";
  result.diagnostics = [];
  if (missing) {
    result.diagnostics.push({ kind: "current", heading: t("Selected display is unavailable", language),
      reason: t("Recording cannot start on {label}.", language, { label: displayLabel(missing, language) }),
      guidance: t("Choose Primary display or another screen.", language) });
    if (primaryDisplayChoosable(ctx.displays)) result.recovery = { choice: "primary", label: t("Use Primary display", language) };
  }
  if (ctx.displayFailure) result.diagnostics.push({ kind: "history",
    heading: t(["target_removed", "track_ended"].includes(ctx.displayFailure) ? "Last recording interrupted" : "Last recording failure", language),
    // The reason already says what to do next.
    reason: displayFailureText(ctx.displayFailure, language), guidance: "" });
  return result;
}

/** A source as the lines and menus name it (issue #53): a window's title in quotation marks, a screen by its name. */
export function sourceName(ctx: AppContext, source: RecordingSource): string {
  return source.kind === "window"
    ? t("“{window}”", ctx.language, { window: windowName(source.app.name || source.app.id, source.title, ctx.language) })
    : screenName(ctx, source);
}

/** What went, as every surface says it (issue #53): a window no longer open, or a screen no longer connected. */
export function lostText(ctx: AppContext, lost: NonNullable<AppContext["lost"]>): string {
  return lost.kind === "window"
    ? t("“{window}” is no longer open.", ctx.language, { window: windowName(lost.app, lost.title, ctx.language) })
    : t("{display} is no longer connected.", ctx.language, { display: lost.label });
}

/**
 * What the next recording records, as the line under the Recording source control says it (issue #53, the review's
 * round 7 wording): the default screen; a source chosen for one recording, and the default screen after it while
 * recordings go back to it; nothing chosen; or what went and that a source is needed.
 */
function nextRecording(ctx: AppContext): string {
  const language = ctx.language;
  const display = inputNames(ctx).screen;
  const next = nextSource(ctx);
  const returns = ctx.returnToDefaultScreen ?? true;
  if (ctx.lost) return t("{lost} Choose a screen or a window.", language, { lost: lostText(ctx, ctx.lost) });
  if (!next) return t("Next recording: not chosen.", language);
  // A default screen that is not connected is never promised as where recordings go (sol-loop S2).
  const unavailable = returns && chosenDisplayUnavailable(ctx);
  if (ctx.sourceChoice === "once" || next.kind === "window") {
    const source = sourceName(ctx, next);
    if (!returns) return t("Next recording: {source}.", language, { source });
    return unavailable ? t("Next recording: {source}. Then choose a screen: {display} is unavailable.", language, { source, display })
      : t("Next recording: {source}, then {display}.", language, { source, display });
  }
  if (unavailable) return t("Selected display is unavailable. Choose another screen.", language);
  return t("Next recording: {source}.", language, { source: display });
}

/**
 * After a recording, go back to the default screen (issue #53, the maintainer's decision of 2026-12-05): on by default,
 * so the shortcut can always start; off, every recording starts from a source chosen for it.
 */
export function returnToDefaultScreenGroup(ctx: AppContext, enabled: boolean): Group {
  const language = ctx.language;
  return { ...group("returnToDefaultScreen", t("After a recording, go back to the default screen", language), enabled,
    switchChoices(language, ctx.returnToDefaultScreen ?? true, (value) => ({ setReturnToDefaultScreen: value }))),
  info: t("On: a window or another screen you choose is recorded once, then recordings go back to the default screen, so the shortcut can always start. Off: you choose what to record before each recording.", language) };
}

/**
 * The Recording source control's windows (plan 103, D4; issue #53): the windows on screen as a grid of thumbnails,
 * covered ones included and minimized ones not (D18), with a search the page runs; main lists them again as they come
 * into sight (window-gallery.ts), so no button asks for it (the maintainer's decision, 2026-12-05). Choosing one makes
 * it the source; the chosen window is the one checked, by its id while it is listed, as two windows may share a title.
 * Settings shows it as `window`, the Studio as `studioWindow`.
 */
export function windowGroup(ctx: AppContext, enabled: boolean, id: "window" | "studioWindow"): Group {
  const language = ctx.language;
  const gallery = ctx.windows;
  const picked = nextSource(ctx)?.kind === "window" ? gallery?.chosen : undefined;
  const checked = picked ? gallery?.list.find((entry) => entry.id === picked.id && entry.pid === picked.pid) : undefined;
  const choices: Group["choices"] = (gallery?.list ?? []).map((entry) => ({
    id: `${entry.id}:${entry.pid}`, label: entry.title.trim() || t("Untitled window", language), detail: entry.app,
    ...(entry.thumbnail ? { thumbnail: entry.thumbnail } : {}),
    enabled: true, checked: entry === checked,
    action: { chooseWindow: { id: entry.id, pid: entry.pid } },
  }));
  return group(id, t("Windows", language), enabled, choices);
}

/**
 * Where recordings go (plan 048): the path, with Change… and Show in Finder through main's own folder
 * actions, which the status card's fix and the menu's Change output folder… share. Change… is locked like the
 * other recording settings, since a session's temporary file is already open in the current folder. Showing the
 * folder touches nothing a session holds, so it stays available, as the Recordings cards' own Show in Finder and the
 * Log row do; a problem the opener finds meanwhile is told in a notification, not a modal warning (index.ts).
 */
export function outputFolderGroup(ctx: AppContext, unlocked: boolean): Group {
  const language = ctx.language;
  return { ...group("outputFolder", t("Output folder", language), true, [
    { id: "change", label: t("Change…", language), enabled: unlocked, checked: false, action: "changeOutputDir" },
    { id: "reveal", label: t(ctx.platform === "darwin" ? "Show in Finder" : "Open folder", language), enabled: true, checked: false, action: "openOutputDir" },
  ], abbreviateHome(ctx.outputDir, ctx.homeDir)), kind: "actions" };
}

/**
 * How new recordings are named (2026-10-05): a pattern the user types, its tokens replaced by the local time a
 * recording starts at (file-name.ts). The one checked choice is the committed pattern; the page sends what was typed,
 * which `settingsAction` validates. Locked with the other recording settings, though a session already named its file.
 */
export function fileNameGroup(ctx: AppContext, enabled: boolean): Group {
  const language = ctx.language;
  const template = ctx.fileNameTemplate ?? DEFAULT_FILE_NAME_TEMPLATE;
  return { ...group("fileName", t("File name format", language), enabled,
    [{ id: template, label: template, enabled: true, checked: true, action: { setFileNameTemplate: template } }],
    t("Example: {name}", language, { name: `${formatFileName(template, ctx.now ?? new Date())}.mp4` })),
    control: "text", info: t("Placeholders: {tokens}. Include the time or seconds so each recording gets its own name.", language, { tokens: FILE_NAME_TOKEN_LIST }) };
}

/**
 * Seconds before capture begins (plan 040); locked with the other recording settings.
 * Its ⓘ says how to cancel, naming the shortcut only while it is on and registered.
 */
export function countdownGroup(ctx: AppContext, enabled: boolean): Group {
  const language = ctx.language;
  const shortcutWorks = ctx.hotkey.enabled && ctx.hotkey.registered;
  return { ...group("countdown", t("Countdown", language), enabled, COUNTDOWN_CHOICES.map((value) => ({
    id: String(value),
    label: value === 0 ? t("Off", language) : t("{value} s", language, { value }),
    enabled: true,
    checked: value === ctx.countdown,
    action: { setCountdown: value },
  }))), info: countdownCancelText(ctx, shortcutWorks) };
}

/** How a countdown is cancelled, by the click the user chose: a click that records cancels, a menu offers Cancel recording. */
function countdownCancelText(ctx: AppContext, shortcutWorks: boolean): string {
  const mac = ctx.platform === "darwin";
  if (ctx.trayClick === "menu") return t(mac
    ? shortcutWorks ? "Choose Cancel recording from the menu bar icon, or press the shortcut." : "Choose Cancel recording from the menu bar icon."
    : shortcutWorks ? "Choose Cancel recording from the system tray icon, or press the shortcut." : "Choose Cancel recording from the system tray icon.", ctx.language);
  return t(mac
    ? shortcutWorks ? "Click the menu bar icon or press the shortcut to cancel." : "Click the menu bar icon to cancel."
    : shortcutWorks ? "Click the system tray icon or press the shortcut to cancel." : "Click the system tray icon to cancel.", ctx.language);
}

/**
 * D6 (plan 076): ScreenCaptureKit leaves the system's chrome out of the recording while the user still sees it, so a
 * menu one opens still records: it is that app's window. Plan 099 makes it three switches (D1), and a hidden menu bar
 * or Dock that keeps a strip on screen has that strip cut off, so windows stopping at its edge leave no empty band.
 * Windows.Graphics.Capture cannot leave the taskbar out, so there one switch is shown unavailable with why.
 */
export function systemUiGroups(ctx: AppContext, enabled: boolean): Group[] {
  const language = ctx.language;
  if (ctx.platform !== "darwin") {
    return [{ ...group("hideTaskbar", t("Hide taskbar", language), false, switchChoices(language, false, () => ({ setHideMenuBar: false }))),
      note: t("Windows cannot leave the taskbar out of a recording.", language) }];
  }
  const hide = ctx.systemUi ?? SHOW_SYSTEM_UI;
  // They leave parts of the screen out (plan 099); a window is recorded without the rest of the screen, so they do not
  // apply while a window is the source (plan 103, D15), and say so.
  if ((ctx.source ?? ctx.display).kind === "window") {
    const note = t("Applies to screen recordings only: a window is recorded without the rest of the screen.", language);
    return [
      { ...group("hideMenuBar", t("Hide menu bar", language), false, switchChoices(language, hide.menuBar, (value) => ({ setHideMenuBar: value }))), note },
      { ...group("hideDock", t("Hide Dock", language), false, switchChoices(language, hide.dock, (value) => ({ setHideDock: value }))), note },
      { ...group("hideDesktop", t("Hide desktop icons and widgets", language), false, switchChoices(language, hide.desktop, (value) => ({ setHideDesktop: value }))), note },
    ];
  }
  return [
    { ...group("hideMenuBar", t("Hide menu bar", language), enabled, switchChoices(language, hide.menuBar, (value) => ({ setHideMenuBar: value }))),
      info: t("Recordings leave out the menu bar and its icons, and the strip it keeps at the top of the screen. A menu you open is still recorded below it, as part of its app.", language) },
    { ...group("hideDock", t("Hide Dock", language), enabled, switchChoices(language, hide.dock, (value) => ({ setHideDock: value }))),
      info: t("Recordings leave out the Dock. If it stays on screen, its strip is left out too; moving it during a recording keeps the recording's size.", language) },
    { ...group("hideDesktop", t("Hide desktop icons and widgets", language), enabled, switchChoices(language, hide.desktop, (value) => ({ setHideDesktop: value }))),
      info: t("Recordings show the wallpaper without the icons and widgets on the desktop; you still see them.", language) },
  ];
}

/**
 * Plan 087: editable recordings keep the screen, each sound and the camera on tracks of their own, so Edit… chooses
 * the camera's place and the volumes after recording. Off by default; macOS and Windows, shown unavailable elsewhere.
 */
export function editableRecordingGroup(ctx: AppContext, enabled: boolean): Group {
  const language = ctx.language;
  if (!editableRecordingsAvailable(ctx.platform)) {
    return { ...group("editableRecording", t("Editable recordings", language), false, switchChoices(language, false, (value) => ({ setEditableRecording: value }))),
      note: t("Editable recordings are available on macOS and Windows.", language) };
  }
  return { ...group("editableRecording", t("Editable recordings", language), enabled,
    switchChoices(language, ctx.editableRecording ?? false, (value) => ({ setEditableRecording: value }))),
  info: t("Keeps the screen, the camera and each sound apart, so Edit… can place the camera and set the volumes after recording. Files are about twice as large, and other apps opening the file itself show only the screen with system audio; Share… gives the finished video.", language) };
}

/**
 * Opens the Recording Studio as a recording starts, from the tray or the shortcut (2026-10-28, the maintainer's
 * request): without taking the keys from the app in use, showing the recording's picture. Locked while recording, as
 * every recording preference is; RecordStuff's windows are left out of every recording.
 */
export function studioOnStartGroup(ctx: AppContext, enabled: boolean): Group {
  const language = ctx.language;
  return { ...group("studioOnStart", t("Open Recording Studio when recording starts", language), enabled,
    switchChoices(language, ctx.studioOnStart ?? false, (value) => ({ setStudioOnStart: value }))),
  info: t("Opens with the recording's preview without taking keyboard focus, so your keys still go to the app you are using. It is not recorded.", language) };
}

/**
 * Raises the window being recorded itself, above its app's other windows, as the recording starts and from the tray's
 * line naming it (2026-12-02, the maintainer's choice after plan 103: in Recording settings alone, as a choice made once,
 * off by default). macOS only: Windows raises the window without a permission, so it shows no switch. Accessibility is
 * asked as it is turned on (actions.ts); macOS gives no refusal to answer, so the switch stays on and, until RecordStuff
 * is allowed, says that only the window's app comes forward and opens the pane that allows it.
 */
export function raiseWindowGroup(ctx: AppContext, enabled: boolean): Group {
  const language = ctx.language;
  const raise = ctx.raiseWindow ?? { enabled: false };
  const result: Group = { ...group("raiseWindow", t("Bring the recorded window to the front", language), enabled,
    switchChoices(language, raise.enabled, (value) => ({ setRaiseWindow: value }))),
  info: t("When you record one window, that window comes in front of its app's other windows as the recording starts and when you click its line in the menu bar menu; otherwise only its app comes forward. Needs Accessibility permission.", language) };
  if (raise.enabled && raise.allowed === false) {
    result.note = t("macOS does not allow RecordStuff to use Accessibility yet, so only the window's app comes forward. Allow RecordStuff in System Settings → Privacy & Security → Accessibility.", language);
    result.noteKind = "status";
    result.actions = [{ id: "openSettings", label: t("Open Accessibility settings…", language), enabled: true, checked: false,
      action: "openAccessibilitySettings" satisfies AppAction }];
  }
  return result;
}

/**
 * The countdown's tick (plan 046): disabled while the countdown is Off, which
 * keeps the stored value, and locked with the other recording settings.
 */
export function countdownSoundGroup(ctx: AppContext, enabled: boolean): Group {
  const language = ctx.language;
  return { ...group("countdownSound", t("Countdown sound", language), enabled && ctx.countdown !== 0,
    switchChoices(language, ctx.countdownSound, (value) => ({ setCountdownSound: value }))) };
}

export function qualityGroups(ctx: AppContext, enabled: boolean): Group[] {
  const { videoQuality, resolutionCap, frameRate } = ctx.quality;
  const language = ctx.language;
  return [
    { ...group("videoQuality", t("Video quality", language), enabled, VIDEO_QUALITIES.map((value) => ({
      id: value,
      label: t(VIDEO_QUALITY_LABELS[value], language),
      enabled: true,
      checked: value === videoQuality,
      action: { setQuality: { videoQuality: value } },
    }))), info: t("Higher quality keeps more detail but makes larger files.", language) },
    { ...group("resolutionCap", t("Resolution cap", language), enabled, RESOLUTION_CAPS.map((value) => ({
      id: value,
      label: value === "source" ? t("Source", language) : RESOLUTION_CAP_LABELS[value],
      enabled: true,
      checked: value === resolutionCap,
      action: { setQuality: { resolutionCap: value } },
    }))), info: t("Scales larger screens down, keeping the aspect ratio. Smaller ones are not enlarged.", language) },
    // A frame rate that is not verified on this platform stays visible and
    // says why, rather than silently disappearing from the list.
    { ...group("frameRate", t("Frame rate", language), enabled, FRAME_RATES.map((value) => ({
      id: String(value),
      label: isFrameRateAvailable(value, ctx.platform)
        ? `${value} fps`
        : t("{value} fps (unverified on this platform)", language, { value }),
      enabled: isFrameRateAvailable(value, ctx.platform),
      checked: value === frameRate,
      action: { setQuality: { frameRate: value } },
    }))), ...sizeEstimate(ctx) },
  ];
}

/**
 * What the Video choices cost (2026-10-04): about how much a minute takes on the selected screen,
 * from the encoder targets, so quality is chosen knowing the file size rather than only told it grows.
 */
function sizeEstimate(ctx: AppContext): { footnote?: string } {
  const size = recordedSize(ctx);
  if (!size) return {};
  const quality = effectiveQuality(ctx.quality, ctx.platform);
  return { footnote: t("About {size} per minute at {width} × {height}, {fps} fps.", ctx.language,
    { size: formatBytes(estimatedBytesPerMinute(size, quality)), width: size.width, height: size.height, fps: quality.frameRate }) };
}
