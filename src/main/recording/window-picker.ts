import type { WindowInfo } from "../../shared/display";
import { windowsOn, type PickerView } from "../../shared/picker";

type Rect = { x: number; y: number; width: number; height: number };

/** Why picking ended without a window; each end has one (the statechart of 2026-12-01, EveryEndHasAReason). */
export type PickCancel = "esc" | "focus left" | "displays changed" | "recording started" | "list failed" | "no windows" | "busy" | "shortcut";
export type PickResult = { kind: "picked"; window: WindowInfo } | { kind: "cancelled"; reason: PickCancel };

/** One overlay over one display, as the picker drives it (picker-overlay.ts makes them). */
export interface PickerOverlay {
  close(): void;
}

export interface OverlayEvents {
  picked(id: number): void;
  escape(): void;
  /** Focus left every overlay: the person switched to another app. */
  focusLeft(): void;
}

export interface WindowPickerDeps {
  /** The windows on screen, front to back, in Electron's coordinates (window-list.ts). */
  listWindows(): Promise<readonly WindowInfo[]>;
  /** Whether picking may start: never while a session runs, as listing is never allowed then. */
  allowed(): boolean;
  displays(): readonly { id: string; bounds: Rect }[];
  /** Shows the overlays, one per display with what it draws; events from any of them reach `events`. */
  openOverlays(views: readonly { display: { id: string; bounds: Rect }; view: PickerView }[], events: OverlayEvents): PickerOverlay;
  words(): PickerView["words"];
  /** Remembers the window picked (source-resolver.ts `choose`): this run by its id, settings by its app and title. */
  choose(window: WindowInfo): Promise<void>;
  log(message: string): void;
}

/**
 * Picking the window to record (plan 103, step 3, D3), as the statechart of 2026-12-01 checked it: list the windows,
 * show an overlay over each display, and end with the window clicked or a reason. Esc, focus leaving every overlay, a
 * display added or removed, or a recording starting some other way cancel it; a listing answered after its picking
 * ended is ignored. The overlays are on screen only while picking, and a pick is remembered before it is returned.
 */
export class WindowPicker {
  private picking: { request: number; done: (result: PickResult) => void; promise: Promise<PickResult>; overlay?: PickerOverlay; windows?: readonly WindowInfo[] } | undefined;
  private requests = 0;

  constructor(private readonly deps: WindowPickerDeps) {}

  get active(): boolean {
    return this.picking !== undefined;
  }

  /** Picks a window; a second call while picking gets the same result. */
  pick(): Promise<PickResult> {
    if (this.picking) return this.picking.promise;
    if (!this.deps.allowed()) return Promise.resolve({ kind: "cancelled", reason: "busy" });
    const request = ++this.requests;
    let done!: (result: PickResult) => void;
    const promise = new Promise<PickResult>((resolve) => { done = resolve; });
    this.picking = { request, done, promise };
    void this.deps.listWindows().then(
      (windows) => this.listed(request, windows),
      (cause: unknown) => {
        if (this.picking?.request !== request) return;
        this.deps.log(`picker: the windows could not be listed: ${cause instanceof Error ? cause.message : String(cause)}`);
        this.end({ kind: "cancelled", reason: "list failed" });
      },
    );
    return promise;
  }

  /** A recording started some other way (the shortcut): picking gives way at once. */
  recordingStarted(): void { this.cancel("recording started"); }

  /** A display was added, removed or rearranged: the overlays no longer cover the screens. */
  displaysChanged(): void { this.cancel("displays changed"); }

  /** The start / stop shortcut pressed while picking (plan 103, step 4): it cancels, as it cancels a countdown. */
  shortcutPressed(): void { this.cancel("shortcut"); }

  private cancel(reason: PickCancel): void {
    if (this.picking) this.end({ kind: "cancelled", reason });
  }

  private listed(request: number, windows: readonly WindowInfo[]): void {
    const picking = this.picking;
    if (picking?.request !== request) return;
    if (windows.length === 0) { this.end({ kind: "cancelled", reason: "no windows" }); return; }
    if (!this.deps.allowed()) { this.end({ kind: "cancelled", reason: "recording started" }); return; }
    picking.windows = windows;
    const words = this.deps.words();
    const views = this.deps.displays().map((display) => ({ display, view: { windows: windowsOn(windows, display.bounds), words } }));
    picking.overlay = this.deps.openOverlays(views, {
      picked: (id) => { void this.picked(request, id); },
      escape: () => { if (this.picking?.request === request) this.cancel("esc"); },
      focusLeft: () => { if (this.picking?.request === request) this.cancel("focus left"); },
    });
  }

  private async picked(request: number, id: number): Promise<void> {
    const picking = this.picking;
    if (picking?.request !== request) return;
    const window = picking.windows?.find((candidate) => candidate.id === id);
    if (!window) return;
    // Closed before it is remembered: the overlays are never on screen once a window is picked.
    picking.overlay?.close();
    this.picking = undefined;
    try {
      await this.deps.choose(window);
    } catch (cause) {
      this.deps.log(`picker: the window picked could not be remembered: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    picking.done({ kind: "picked", window });
  }

  private end(result: PickResult): void {
    const picking = this.picking;
    if (!picking) return;
    this.picking = undefined;
    picking.overlay?.close();
    if (result.kind === "cancelled") this.deps.log(`picker: cancelled (${result.reason})`);
    picking.done(result);
  }
}
