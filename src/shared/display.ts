import { translate as t, type Language } from "./i18n";

export type DisplayPreference = { kind: "primary" } | { kind: "display"; id: string; label: string };
export const DEFAULT_DISPLAY_PREFERENCE: DisplayPreference = { kind: "primary" };
/**
 * The app a window belongs to (plan 103, D5): its bundle ID on macOS, its executable's path on Windows, and its name as
 * shown when it was chosen.
 */
export interface WindowApp { id: string; name: string }
/**
 * What a recording shows, as the surfaces name it: a display, or the window chosen this run by its app and its title as
 * last seen. Settings keep only the display; the window lives in main's source resolver (source-resolver.ts) until it
 * closes (2026-12-03, issue #53).
 */
export type RecordingSource = DisplayPreference | { kind: "window"; app: WindowApp; title: string };
/**
 * A chosen source that went before it was recorded (issue #53, 2026-12-05): a window no longer open, or a screen chosen
 * for one recording no longer connected. Until a source is chosen, nothing is: a start never records something else.
 */
export type LostSource = { kind: "window"; app: string; title: string; id?: number; pid?: number } | { kind: "display"; label: string };

/** Bounds a hand-edited file: longer than any app's id, path or window title in practice. */
export const MAX_SOURCE_TEXT = 1024;
function isSourceText(value: unknown, empty: boolean): value is string {
  return typeof value === "string" && value.length <= MAX_SOURCE_TEXT && (empty || value.length > 0);
}
/**
 * A window's title as settings keep it (plan 103 step 6, interrogate): cut to MAX_SOURCE_TEXT, never through a surrogate
 * pair, since a browser's title can be several thousand characters.
 */
export function rememberedTitle(title: string): string {
  if (title.length <= MAX_SOURCE_TEXT) return title;
  const cut = title.slice(0, MAX_SOURCE_TEXT);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** Whether a listed window's title is the one settings remember, a cut title matching the start it kept. */
export function titleMatches(listed: string, remembered: string): boolean {
  return listed === remembered || (remembered.length >= MAX_SOURCE_TEXT - 1 && rememberedTitle(listed) === remembered);
}

export function isRecordingSource(value: unknown): value is RecordingSource {
  if (isDisplayPreference(value)) return true;
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const app = v["app"] as Record<string, unknown> | null | undefined;
  return v["kind"] === "window" && typeof app === "object" && app !== null && isSourceText(app["id"], false)
    && isSourceText(app["name"], true) && isSourceText(v["title"], true);
}
/**
 * A window on screen as the engine lists it (plan 103, step 3), front to back: the picker finds the one under the
 * pointer by `frame` and `order`, and the source resolver matches a remembered window by `app.id` and `title`. Only
 * windows on screen are listed; a minimized one is not (D18).
 */
export interface WindowInfo {
  /** CGWindowID on macOS, the HWND on Windows. */
  id: number;
  /** The owning process. */
  pid: number;
  app: WindowApp & { path: string };
  title: string;
  /** In the desktop's logical coordinates. */
  frame: { x: number; y: number; width: number; height: number };
  /** 0 is frontmost. */
  order: number;
}
export interface DisplayInfo {
  id: string;
  label: string;
  logicalWidth: number;
  logicalHeight: number;
  scaleFactor: number;
  internal: boolean;
  primary: boolean;
  /** The display's top-left in the desktop's logical coordinates, for drawing the arrangement; absent when unknown. */
  x?: number;
  y?: number;
  /**
   * What the menu bar and the Dock leave of it, in the same coordinates (macOS's `visibleFrame`), for the size a recording
   * without their strips has (plan 099); absent when unknown.
   */
  workArea?: { x: number; y: number; width: number; height: number };
}
export type DisplayFailure = "target_missing" | "source_missing" | "topology_changed" | "target_removed" | "track_ended";
function isDisplayId(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
}
export function isDisplayPreference(value: unknown): value is DisplayPreference {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return v["kind"] === "primary" || (v["kind"] === "display" && isDisplayId(v["id"]) && typeof v["label"] === "string");
}
export function isDisplayInfo(value: unknown): value is DisplayInfo {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return isDisplayId(v["id"]) && typeof v["label"] === "string" && typeof v["internal"] === "boolean" && typeof v["primary"] === "boolean"
    && [v["logicalWidth"], v["logicalHeight"], v["scaleFactor"]].every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
    && [v["x"], v["y"]].every((n) => n === undefined || (typeof n === "number" && Number.isFinite(n)))
    && (v["workArea"] === undefined || isArea(v["workArea"]));
}
function isArea(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return [v["x"], v["y"], v["width"], v["height"]].every((n) => typeof n === "number" && Number.isFinite(n));
}
/**
 * A window as the menu bar and the Studio name it (plan 103): its app and title, or its app alone when it has none. A
 * long one is cut in the middle (issue #53, 2026-12-05), so a menu never stretches across the screen.
 */
export function windowName(app: string, title: string, language: Language): string {
  return middleCut(title.trim() ? t("{app} — {title}", language, { app, title }) : app);
}

/** Text longer than `max` characters, cut in the middle with an ellipsis, keeping its start and end. */
export function middleCut(text: string, max = 40): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = Math.ceil((max - 1) / 2), tail = Math.floor((max - 1) / 2);
  return `${chars.slice(0, head).join("").trimEnd()}…${chars.slice(chars.length - tail).join("").trimStart()}`;
}

export function displayLabel(display: { id: string; label: string; primary?: boolean }, language: Language): string {
  const label = display.label.trim() || t("Display {id}", language, { id: display.id });
  return display.primary ? t("{label} (Primary)", language, { label }) : label;
}
const DISPLAY_FAILURE_KEYS = {
  target_missing: "Selected display is unavailable. Choose another screen.",
  source_missing: "The display's capture source is unavailable. Retry or choose another screen.",
  topology_changed: "Display configuration changed. Retry.",
  track_ended: "Screen capture ended unexpectedly. Retry or choose another screen.",
  target_removed: "The recording display was removed. Choose another screen.",
} as const satisfies Record<DisplayFailure, string>;
export function displayFailureText(detail: DisplayFailure, language: Language): string {
  return t(DISPLAY_FAILURE_KEYS[detail], language);
}
