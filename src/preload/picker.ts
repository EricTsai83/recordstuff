/**
 * The window picker overlay's only door (plan 103, step 3): what main shows it, and the window clicked or a cancel
 * back. No Node API and no generic IPC reaches the page.
 */
import { contextBridge, ipcRenderer } from "electron";
import type { PickerBridge, PickerView } from "../shared/picker";

/** Kept in step with src/shared/picker.ts (channels.test.ts); a sandboxed preload imports nothing at runtime. */
const SHOW = "picker:show";
const PICK = "picker:pick";
const CANCEL = "picker:cancel";
const READY = "picker:ready";

const bridge: PickerBridge = {
  onShow: (callback) => {
    // Main sends only what isPickerView accepts; the page checks again before drawing.
    const listener = (_event: unknown, view: unknown): void => { callback(view as PickerView); };
    ipcRenderer.on(SHOW, listener);
    return () => { ipcRenderer.removeListener(SHOW, listener); };
  },
  pick: (id) => { if (Number.isSafeInteger(id)) ipcRenderer.send(PICK, id); },
  cancel: () => { ipcRenderer.send(CANCEL); },
  ready: () => { ipcRenderer.send(READY); },
};
contextBridge.exposeInMainWorld("picker", bridge);
