/**
 * The window picker's overlays (plan 103, step 3, D3): one transparent, frameless window over each whole display,
 * above every app (full-screen ones included, as the countdown's), that takes the pointer and the keys while a person
 * picks. They are RecordStuff's windows, so no recording ever shows them (075's D14), and the picker closes them
 * before anything is recorded. Main sends each its view; the page answers with the window clicked or Esc.
 */
import { BrowserWindow, ipcMain, type BrowserWindowConstructorOptions, type IpcMainEvent } from "electron";
import { PICKER_CANCEL_CHANNEL, PICKER_PICK_CHANNEL, PICKER_READY_CHANNEL, PICKER_SHOW_CHANNEL, type PickerView } from "../../shared/picker";
import type { OverlayEvents, PickerOverlay } from "./window-picker";

type Rect = { x: number; y: number; width: number; height: number };

export interface PickerOverlayOptions {
  preloadPath: string;
  htmlPath: string;
  /** The dev server's page URL; when absent, `htmlPath` is loaded. */
  devUrl?: string | undefined;
  platform: NodeJS.Platform;
  /** The display under the pointer, whose overlay takes the keys. */
  pointerDisplayId: () => string | undefined;
  log: (message: string) => void;
  /** How long focus may be on none of the overlays, moving between them, before it counts as left. */
  focusGraceMs?: number;
  /** How long a page may take to say it is ready before picking is cancelled rather than shown half working. */
  readyTimeoutMs?: number;
}

/** Over the whole display, frameless and shadowless, above full-screen apps; it takes focus, unlike the countdown's. */
export function pickerWindowOptions(bounds: Rect, preloadPath: string, platform: NodeJS.Platform): BrowserWindowConstructorOptions {
  return {
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    roundedCorners: false,
    enableLargerThanScreen: true,
    ...(platform === "darwin" ? { type: "panel" } : {}),
    webPreferences: { preload: preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: false },
  };
}

/** Opens one overlay per display; events from any of them reach `events`, and `close` destroys them all. */
export function openPickerOverlays(options: PickerOverlayOptions, views: readonly { display: { id: string; bounds: Rect }; view: PickerView }[],
  events: OverlayEvents): PickerOverlay {
  const windows = new Map<number, BrowserWindow>();
  let closed = false;
  let focusCheck: ReturnType<typeof setTimeout> | undefined;
  const ours = (event: IpcMainEvent): boolean => [...windows.values()].some((window) => !window.isDestroyed() && window.webContents === event.sender);
  const onPick = (event: IpcMainEvent, id: unknown): void => { if (ours(event) && Number.isSafeInteger(id)) events.picked(id as number); };
  const onCancel = (event: IpcMainEvent): void => { if (ours(event)) events.escape(); };
  // A page shows its overlay only once it says it draws and listens (review pass 1, F3): one whose script or preload
  // failed never covers the screen with a window that cannot be dismissed.
  const shows = new Map<number, () => void>();
  const onReady = (event: IpcMainEvent): void => {
    const window = [...windows.values()].find((candidate) => !candidate.isDestroyed() && candidate.webContents === event.sender);
    if (window) shows.get(window.id)?.();
  };
  ipcMain.on(PICKER_PICK_CHANNEL, onPick);
  ipcMain.on(PICKER_CANCEL_CHANNEL, onCancel);
  ipcMain.on(PICKER_READY_CHANNEL, onReady);
  const startup = setTimeout(() => {
    if (closed || shows.size === 0) return;
    options.log("picker: an overlay's page did not get ready in time; picking is cancelled");
    events.escape();
  }, options.readyTimeoutMs ?? 5000);
  const close = (): void => {
    if (closed) return;
    closed = true;
    if (focusCheck) clearTimeout(focusCheck);
    clearTimeout(startup);
    ipcMain.removeListener(PICKER_PICK_CHANNEL, onPick);
    ipcMain.removeListener(PICKER_CANCEL_CHANNEL, onCancel);
    ipcMain.removeListener(PICKER_READY_CHANNEL, onReady);
    for (const window of windows.values()) if (!window.isDestroyed()) window.destroy();
    windows.clear();
  };
  const keyed = options.pointerDisplayId() ?? views[0]?.display.id;
  for (const { display, view } of views) {
    const window = new BrowserWindow(pickerWindowOptions(display.bounds, options.preloadPath, options.platform));
    windows.set(window.id, window);
    window.setAlwaysOnTop(true, "screen-saver");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    // Esc reaches main whatever the page does, so a page that stopped working never keeps the overlays up.
    window.webContents.on("before-input-event", (_event, input) => {
      if (!closed && input.type === "keyDown" && input.key === "Escape") events.escape();
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      if (closed) return;
      options.log(`picker: an overlay's page is gone (${details.reason}); picking is cancelled`);
      events.escape();
    });
    // Focus moving between the overlays passes through none of them for a moment; only a lasting absence is leaving.
    window.on("blur", () => {
      if (closed) return;
      if (focusCheck) clearTimeout(focusCheck);
      focusCheck = setTimeout(() => {
        if (closed) return;
        const focused = BrowserWindow.getFocusedWindow();
        if (!focused || !windows.has(focused.id)) events.focusLeft();
      }, options.focusGraceMs ?? 150);
    });
    shows.set(window.id, () => {
      shows.delete(window.id);
      if (closed || window.isDestroyed()) return;
      window.webContents.send(PICKER_SHOW_CHANNEL, view);
      if (display.id === keyed) { window.show(); window.focus(); } else window.showInactive();
    });
    const load = options.devUrl ? window.loadURL(options.devUrl) : window.loadFile(options.htmlPath);
    void load.catch((cause: unknown) => {
      if (closed) return;
      options.log(`picker: an overlay's page failed to load: ${String(cause)}; picking is cancelled`);
      events.escape();
    });
  }
  return { close };
}
