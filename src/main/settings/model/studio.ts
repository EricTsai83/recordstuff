/**
 * The Recording Studio's rows (plan 075, D19, D20; laid out again by plan 097, D1): over the preview what is recorded
 * (the record control, the recording type and the screen, camera, system audio and microphone pickers), the preview with its view,
 * Live preview and rate, and under it what is watched and changed while recording, which follows the recording's type.
 */
import { failureReason } from "../../recording/recording-result";
import { translate as t, type PlainMessageKey } from "../../../shared/i18n";
import { windowName } from "../../../shared/display";
import type { RecordingState } from "../../../shared/state";
import type { AppAction, AppContext } from "../../app/ui-model";
import { microphoneDeviceGroup, microphoneGroup, studioAudioGroups, systemAudioGroup } from "./audio";
import { cameraGroups, cameraPreviewGroup, cameraShapeGroups } from "./camera";
import { type Group, group, switchChoices } from "./group";
import { inputNames, inputProblems, type InputProblem, type InputProblems } from "./inputs";
import { systemUiGroups, screenGroup } from "./recording";
import { DEFAULT_STUDIO_PREVIEW, STUDIO_PREVIEW_RATES, STUDIO_VIEWS, type StudioPreviewRate, type StudioView } from "../../../shared/studio-port";

const VIEW_LABELS: Record<StudioView, [PlainMessageKey, PlainMessageKey]> = {
  composed: ["As recorded", "The screen and the camera, as the recording has them."],
  camera: ["Check camera", "The camera enlarged, to check framing, light and focus."],
};

const RATE_LABELS: Record<StudioPreviewRate, [PlainMessageKey, PlainMessageKey]> = {
  power: ["Power saving", "5 fps while you only watch, 10 fps while you work in the Studio."],
  standard: ["Standard", "10 fps all the time."],
  smooth: ["Smooth", "15 fps all the time; uses the most power."],
};

/**
 * The preview's rate and view (plan 092, D1, D3): one persisted choice each, changed at any time, the same for a Live
 * preview and a recording; the page paces the preview and tells the capture process both (studio-pace.ts, studio-feed.ts).
 */
function studioPreviewGroups(ctx: AppContext): Group[] {
  const language = ctx.language;
  const chosen = ctx.studioPreview ?? DEFAULT_STUDIO_PREVIEW;
  const rate = group("studioPreviewRate", t("Preview rate", language), true, STUDIO_PREVIEW_RATES.map((id) => ({
    id, label: t(RATE_LABELS[id][0], language), description: t(RATE_LABELS[id][1], language), enabled: true, checked: id === chosen.rate,
    action: { setStudioPreview: { rate: id } } as AppAction })));
  const view = group("studioPreviewView", t("Preview view", language), true, STUDIO_VIEWS.map((id) => ({
    id, label: t(VIEW_LABELS[id][0], language), description: t(VIEW_LABELS[id][1], language), enabled: true, checked: id === chosen.view,
    action: { setStudioPreview: { view: id } } as AppAction })));
  return [rate, view];
}

/**
 * The Recording Studio (plan 097): the record control, the recording type and the three pickers over the preview;
 * the preview with its view, Live preview and rate; under it the live controls of the recording's type.
 */
export function studioGroups(state: RecordingState, ctx: AppContext, unlocked: boolean): Group[] {
  const problems = inputProblems(state, ctx);
  const preview = ctx.camera?.available ? cameraPreviewGroup(ctx) : undefined;
  const live = studioLiveGroup(state, ctx);
  return [
    studioControlsGroup(state, ctx),
    studioTypeGroup(ctx, unlocked),
    ...studioScreenGroups(ctx, unlocked, problems),
    ...studioWindowGroups(ctx, unlocked),
    ...studioCameraGroups(ctx, unlocked, problems),
    ...studioSystemAudioGroups(ctx, unlocked),
    ...studioMicrophoneGroups(ctx, unlocked, problems),
    ...(preview ? [preview, ...studioPreviewGroups(ctx)] : []),
    ...(live ? [live] : []),
    ...studioLiveGroups(state, ctx),
  ];
}

/** The type of the recording the live controls follow (D6): the session's, else the next recording's. */
export function liveRecordingType(ctx: AppContext): "plain" | "editable" {
  return (ctx.editableSession ?? ctx.editableNext ?? false) ? "editable" : "plain";
}

/**
 * The recording type (D6): the same Editable recordings setting as Recording settings' switch, locked while recording,
 * where it shows the recording's own type (the tray's Start editable recording makes one editable while the setting
 * stays off). Where the engine records no editable file (Windows), Editable recording is listed but unavailable, with why.
 */
function studioTypeGroup(ctx: AppContext, unlocked: boolean): Group {
  const language = ctx.language;
  const darwin = ctx.platform === "darwin";
  const editable = !unlocked && ctx.editableSession !== undefined ? ctx.editableSession : darwin && (ctx.editableRecording ?? false);
  const type = liveRecordingType(ctx);
  return { ...group("studioType", t("Recording type", language), unlocked, [
    { id: "plain", label: t("Plain recording", language), description: t("Ready to share as soon as it stops.", language),
      enabled: true, checked: !editable, action: { setEditableRecording: false } },
    { id: "editable", label: t("Editable recording", language),
      description: darwin ? t("Move the camera and set the volumes afterwards in Edit…. Share… gives the finished video; files are about twice as large.", language)
        : t("Editable recordings are available on macOS only.", language),
      enabled: darwin, checked: editable, action: { setEditableRecording: true } },
  ]), recordingType: type };
}

const pickerProblem = (problem: InputProblem | undefined): { problem?: string; waiting?: boolean } =>
  problem ? { problem: problem.text, ...(problem.waiting ? { waiting: true } : {}) } : {};

/** The screen's picker: the displays, as Recording settings lists them, and its switches to hide the menu bar, the Dock and the desktop (plan 099), or the taskbar's. */
function studioScreenGroups(ctx: AppContext, unlocked: boolean, problems: InputProblems): Group[] {
  const screen = screenGroup(ctx, unlocked);
  // `hideMenuBar` is `studioHideMenuBar` here, and so on: the same rows under the picker.
  const hides = systemUiGroups(ctx, unlocked).map((hide) => {
    const id = `studio${hide.id[0]!.toUpperCase()}${hide.id.slice(1)}`;
    return { ...hide, ...group(id, hide.label, hide.enabled, hide.choices), control: "switch" as const,
      ...(hide.note ? { note: hide.note } : {}), ...(hide.info ? { info: hide.info } : {}) };
  });
  // A window as the source (plan 103): no display is chosen and the Screen picker reads Off, the Window picker On.
  const window = (ctx.source ?? ctx.display).kind === "window";
  return [
    { ...group("studioScreen", screen.label, unlocked, screen.choices),
      picker: { input: "screen", name: inputNames(ctx).screen, ...(window ? { off: true } : pickerProblem(problems.screen)), locked: !unlocked,
        parts: hides.map((hide) => hide.id) },
      ...(screen.recovery ? { recovery: screen.recovery } : {}) },
    ...hides,
  ];
}

/**
 * The window's picker (plan 103, D4): the windows on screen as a grid of thumbnails, covered ones included and minimized
 * ones not (D18), with a search the page runs and Search again; choosing one makes it the source, and Also record
 * other apps' sound (issue #61) sits under it. The chosen window is the one checked.
 */
function studioWindowGroups(ctx: AppContext, unlocked: boolean): Group[] {
  const language = ctx.language;
  const source = ctx.source ?? ctx.display;
  const chosen = source.kind === "window" ? source : undefined;
  const gallery = ctx.windows;
  // The chosen window while it is listed, by its id (issue #53): two windows may share a title.
  const picked = gallery?.chosen;
  const checked = chosen && picked ? gallery?.list.find((entry) => entry.id === picked.id && entry.pid === picked.pid) : undefined;
  const choices: Group["choices"] = (gallery?.list ?? []).map((entry) => ({
    id: `${entry.id}:${entry.pid}`, label: entry.title.trim() || t("Untitled window", language), detail: entry.app,
    ...(entry.thumbnail ? { thumbnail: entry.thumbnail } : {}),
    enabled: true, checked: entry === checked,
    action: { chooseWindow: { id: entry.id, pid: entry.pid } },
  }));
  const systemAudio = ctx.systemAudio ?? true;
  // A window records its app's sound alone unless this is on (2026-12-03, the maintainer's decision on issue #61).
  const appAudio: Group = { ...group("studioOtherAppsAudio", t("Also record other apps' sound", language), unlocked && systemAudio,
    switchChoices(language, ctx.otherAppsAudio ?? false, (value) => ({ setOtherAppsAudio: value }))), control: "switch",
    ...(systemAudio ? {} : { note: t("System audio is off, so no app's sound is recorded.", language), noteKind: "status" as const }) };
  return [
    { ...group("studioWindow", t("Window", language), unlocked, choices),
      actions: [{ id: "search", label: t(gallery?.searching ? "Searching…" : "Search again", language), enabled: unlocked && !gallery?.searching,
        checked: false, action: "searchWindows" }],
      picker: { input: "window", name: chosen ? windowName(chosen.app.name || chosen.app.id, chosen.title, language) : t("Not chosen", language),
        ...(chosen ? {} : { off: true }), locked: !unlocked, parts: ["studioOtherAppsAudio"] } },
    appAudio,
  ];
}

/**
 * The camera's picker (where the camera is available): its switch at the top of its menu, the devices, then the
 * bubble's shape and mirror, all chosen before recording and locked with the picker; the bubble's place is dragged in
 * the preview at any time.
 */
/**
 * An input that is on but that macOS does not allow (2026-11-01, the maintainer's choice): its picker's menu offers the
 * pane that allows it, beside the switch that turns it off, so either way is one press. The switch stays on: a refusal
 * seen later is said, not settled for the user (only a refusal to the app's own prompt turns a switch off).
 */
function privacyActions(ctx: AppContext, input: "microphone" | "camera"): NonNullable<Group["actions"]> {
  const state = input === "microphone" ? ctx.microphone : ctx.camera;
  if (ctx.platform !== "darwin" || !state?.enabled || (state.access !== "denied" && state.access !== "restricted")) return [];
  const language = ctx.language;
  return [{ id: "openSettings", label: t(input === "microphone" ? "Open microphone settings…" : "Open camera settings…", language), enabled: true,
    checked: false, action: (input === "microphone" ? "openMicrophoneSettings" : "openCameraSettings") satisfies AppAction }];
}

function studioCameraGroups(ctx: AppContext, unlocked: boolean, problems: InputProblems): Group[] {
  const camera = ctx.camera;
  if (!camera?.available) return [];
  const language = ctx.language;
  const device = cameraGroups(ctx, unlocked)[0]!;
  const on = { ...group("studioCamera", t("Camera", language), unlocked, switchChoices(language, camera.enabled, (value) => ({ setCamera: value }))) };
  return [
    { ...group("studioCameraDevice", t("Camera", language), unlocked && camera.enabled, device.choices),
      ...(privacyActions(ctx, "camera").length ? { actions: privacyActions(ctx, "camera") } : {}),
      picker: { input: "camera", name: inputNames(ctx).camera, off: !camera.enabled, ...pickerProblem(problems.camera), locked: !unlocked,
        parts: ["studioCamera", "cameraWidth", "cameraHeight", "cameraRounding", "cameraMirror"] } },
    on,
    ...cameraShapeGroups(ctx, unlocked),
  ];
}

/**
 * The system's sound's picker (plan 101), before the microphone's: On and Off are its menu, as there is no device to
 * choose, and it is locked while recording, as the switch in Recording settings it shares.
 */
function studioSystemAudioGroups(ctx: AppContext, unlocked: boolean): Group[] {
  const language = ctx.language;
  const on = systemAudioGroup(ctx, unlocked);
  return [{ ...group("studioSystemAudio", on.label, unlocked, on.choices),
    picker: { input: "system", name: t("On", language), off: !(ctx.systemAudio ?? true), locked: !unlocked } }];
}

/**
 * The microphone's picker: its switch, then the inputs, the system default and a chosen input that is not connected
 * included (plan 074). The switch is locked while recording; the input stays switchable (plan 079, D3).
 */
function studioMicrophoneGroups(ctx: AppContext, unlocked: boolean, problems: InputProblems): Group[] {
  const language = ctx.language;
  const device = microphoneDeviceGroup(ctx, unlocked);
  const on = microphoneGroup(ctx, unlocked);
  return [
    { ...group("studioMicrophoneDevice", t("Microphone", language), device.enabled, device.choices),
      ...(device.actions || privacyActions(ctx, "microphone").length ? { actions: [...(device.actions ?? []), ...privacyActions(ctx, "microphone")] } : {}),
      picker: { input: "microphone", name: inputNames(ctx).microphone, off: !(ctx.microphone?.enabled ?? false), ...pickerProblem(problems.microphone),
        parts: ["studioMicrophone"] } },
    { ...group("studioMicrophone", t("Microphone", language), on.enabled, on.choices), control: "switch" },
  ];
}

/**
 * Under the preview (D6): a plain recording's camera Show / Hide, and each input's Don't record, meter and fader; an
 * editable recording's meters alone, since it records every input as it comes and Edit… sets them afterwards.
 */
function studioLiveGroups(state: RecordingState, ctx: AppContext): Group[] {
  const type = liveRecordingType(ctx);
  const rows = studioAudioGroups(ctx, type);
  if (type === "editable" || !ctx.camera?.available) return rows;
  return [cameraShownGroup(state, ctx), ...rows];
}

/**
 * Show or hide the camera in the recording in progress (plan 075, D13), a plain recording's only: unavailable before
 * a recording, which records nothing yet, and during one without the camera, which it joins from the next recording.
 */
function cameraShownGroup(state: RecordingState, ctx: AppContext): Group {
  const language = ctx.language;
  const camera = ctx.camera!;
  const recording = state.type === "countdown" || state.type === "recording";
  const session = recording ? camera.session : undefined;
  const result = group("cameraShown", t("Camera", language), session !== undefined,
    switchChoices(language, session ? !session.hidden : camera.enabled, (value) => ({ setCameraHidden: !value })));
  if (!session) {
    result.note = !recording ? t("Shown or hidden while recording.", language)
      : camera.enabled ? t("The camera joins from the next recording.", language) : t("This recording has no camera.", language);
    result.noteKind = "status";
  }
  return { ...result, control: "switch" };
}

/**
 * Live preview (D20) as a switch of the preview's own, apart from the recording's controls (2026-10-21): between
 * recordings it holds the recording's session to show the picture it will hold, and during one it shows or hides
 * the recording's picture, which costs nothing to the file. None where the engine makes no preview.
 */
function studioLiveGroup(state: RecordingState, ctx: AppContext): Group | undefined {
  if (!ctx.camera?.available) return undefined;
  const language = ctx.language;
  const preview = ctx.studio?.preview;
  const between = state.type === "idle" || state.type === "needsPermission";
  // During a recording the switch follows its picture; Saving… ends the session, so there is nothing left to show.
  const on = between ? preview !== undefined : ctx.studio?.pictureHidden !== true;
  const enabled = between ? state.type === "idle" && !ctx.mediaComponentsMissing : state.type !== "stopping";
  const choices = [true, false].map((value) => ({ id: value ? "on" : "off", label: t(value ? "On" : "Off", language), enabled: true,
    checked: value === on, action: (between ? (value ? "startPreview" : "stopPreview") : (value ? "showStudioPicture" : "hideStudioPicture")) as AppAction }));
  const failure = ctx.studio?.previewFailure;
  // Why it cannot be turned on between recordings, said over the stage (2026-12-03, the maintainer's request: the
  // stage looked ready and the switch only faintly greyed, so it seemed it could be pressed).
  const unavailable = between && !enabled
    ? state.type === "needsPermission"
      // Allowed in System Settings, but macOS gives it only to a relaunched RecordStuff (review S2).
      ? t(state.needsRelaunch ? "Relaunch RecordStuff to preview" : "Preview needs screen recording permission", language)
      : ctx.mediaComponentsMissing ? t("Preview needs Windows's media components", language) : undefined
    : undefined;
  return { ...group("studioLive", t("Live preview", language), enabled, choices), control: "switch",
    ...(unavailable ? { note: unavailable, noteKind: "explanation" as const }
      : between && preview && !preview.live ? { note: t("Starting preview…", language), noteKind: "status" as const }
      : failure && state.type === "idle" && !preview
        ? { note: t("Live preview could not start: {reason}", language, { reason: failureReason(failure, language) }), noteKind: "status" as const } : {}) };
}

/** Start, Cancel or Stop, as the tray offers it now, with the recording's phase and elapsed time (D19). */
function studioControlsGroup(state: RecordingState, ctx: AppContext): Group {
  const language = ctx.language;
  const choice = (id: string, label: PlainMessageKey, action: AppAction, enabled = true): Group["choices"][number] =>
    ({ id, label: t(label, language), enabled, checked: false, action });
  // Start as the tray offers it: without screen recording's permission it waits, the status card above every tab
  // offering the fix (opening the pane, or relaunching once it is allowed), which is not repeated here.
  const choices = state.type === "idle" || state.type === "needsPermission"
    ? [choice("start", "Start recording", "start", state.type === "idle" && !ctx.mediaComponentsMissing)]
    : state.type === "starting" || state.type === "countdown" ? [choice("cancel", "Cancel recording", "cancelCountdown")]
    : state.type === "recording" ? [choice("stop", "Stop recording", "stop")]
    : [choice("saving", "Saving…", "stop", false)];
  // The row says where the recording is; its section heading names the controls.
  const label = state.type === "recording" ? t("Recording", language)
    : state.type === "countdown" ? t("Recording starts in {seconds} s", language, { seconds: state.remaining })
    : state.type === "starting" ? t("Starting…", language) : state.type === "stopping" ? t("Saving…", language)
    : state.type === "needsPermission" ? t("Screen recording permission required", language)
    : t("Ready", language);
  const phase = state.type === "needsPermission" ? "blocked" : state.type === "stopping" ? "saving" : state.type;
  return { ...group("studioControls", label, true, choices), kind: "actions", phase,
    ...(state.type === "recording" ? { elapsedSince: state.startedAt } : {}) };
}
