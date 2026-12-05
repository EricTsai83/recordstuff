/**
 * The window picker (plan 103, step 3, D3): one transparent overlay over each display while a person picks the window
 * to record. Main sends each overlay the windows on its display and the words it shows; the page outlines the window
 * under the pointer with a label (its app and title, "click to record", and for a browser the hint to drag a tab out),
 * and answers with the window clicked or a cancel. This module must not import Electron.
 */
import type { WindowInfo } from "./display";
import { translate as t, type Language } from "./i18n";

/** Main → page: what one overlay shows. Kept in step with the preload (channels.test.ts). */
export const PICKER_SHOW_CHANNEL = "picker:show";
/** Page → main: the window clicked, by its id. */
export const PICKER_PICK_CHANNEL = "picker:pick";
/** Page → main: Esc. */
export const PICKER_CANCEL_CHANNEL = "picker:cancel";
/** Page → main: the page drew and listens; only then is its overlay shown (review pass 1, F3). */
export const PICKER_READY_CHANNEL = "picker:ready";

/** A window as one overlay draws it: its frame in the overlay's own coordinates (the display's top-left is 0, 0). */
export interface PickerWindow {
  id: number;
  app: string;
  title: string;
  browser: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PickerView {
  /** Front to back, as hit-testing reads them. */
  windows: PickerWindow[];
  /**
   * `keyboard` is the route for someone without a pointer (issue #53, the review's rounds 2–5), shown and announced as
   * the overlay opens; `notice`, when picking opened because the chosen window is not on screen, names that window.
   */
  words: { click: string; browserHint: string; untitled: string; escape: string; keyboard: string; notice?: string };
}

export interface PickerBridge {
  onShow(callback: (view: PickerView) => void): () => void;
  ready(): void;
  pick(id: number): void;
  cancel(): void;
}

/** Apps whose windows hold tabs: bundle IDs on macOS, executable names on Windows (D3's hint). */
const BROWSERS = new Set([
  "com.google.chrome", "com.google.chrome.canary", "com.apple.safari", "com.apple.safaritechnologypreview", "org.mozilla.firefox",
  "com.microsoft.edgemac", "com.brave.browser", "company.thebrowser.browser", "com.vivaldi.vivaldi", "com.operasoftware.opera",
  "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "vivaldi.exe", "opera.exe",
]);

export function isBrowser(appId: string): boolean {
  const id = appId.toLowerCase();
  return BROWSERS.has(id) || BROWSERS.has(id.split(/[\\/]/).pop() ?? "");
}

type Rect = { x: number; y: number; width: number; height: number };

/** The windows that reach into `display`, in its own coordinates, front to back. */
export function windowsOn(windows: readonly WindowInfo[], display: Rect): PickerWindow[] {
  return [...windows]
    .sort((a, b) => a.order - b.order)
    .filter(({ frame }) => frame.x < display.x + display.width && frame.x + frame.width > display.x
      && frame.y < display.y + display.height && frame.y + frame.height > display.y)
    .map((window) => ({
      id: window.id, app: window.app.name, title: window.title, browser: isBrowser(window.app.id),
      x: window.frame.x - display.x, y: window.frame.y - display.y, width: window.frame.width, height: window.frame.height,
    }));
}

/** The frontmost window under `point`, in the overlay's coordinates; undefined over the desktop. */
export function windowAt(windows: readonly PickerWindow[], point: { x: number; y: number }): PickerWindow | undefined {
  return windows.find((window) => point.x >= window.x && point.x < window.x + window.width && point.y >= window.y && point.y < window.y + window.height);
}

export function isPickerView(value: unknown): value is PickerView {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const words = v["words"] as Record<string, unknown> | undefined;
  return Array.isArray(v["windows"]) && v["windows"].every(isPickerWindow) && !!words
    && ["click", "browserHint", "untitled", "escape", "keyboard"].every((key) => typeof words[key] === "string")
    && (words["notice"] === undefined || typeof words["notice"] === "string");
}

function isPickerWindow(value: unknown): value is PickerWindow {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return Number.isSafeInteger(v["id"]) && typeof v["app"] === "string" && typeof v["title"] === "string" && typeof v["browser"] === "boolean"
    && ["x", "y", "width", "height"].every((key) => typeof v[key] === "number" && Number.isFinite(v[key]));
}

/** What every overlay says, in the app's language (D3); `notice` says why picking opened, when it was not asked for. */
export function pickerWords(language: Language, notice?: string): PickerView["words"] {
  return {
    click: t("Click to record", language),
    escape: t("Esc to cancel", language),
    untitled: t("Untitled window", language),
    browserHint: t("To record one tab, drag it out into its own window", language),
    keyboard: t("Using the keyboard? Press Esc, then choose a window in Recording Studio → Recording source.", language),
    ...(notice ? { notice } : {}),
  };
}
