import type { DisplayPreference, RecordingSource, WindowInfo } from "../../shared/display";

/**
 * What a start records: the display settings keep, the window chosen this run, or nothing yet, so the picker asks.
 * `pick`'s reason: the chosen window is not on screen (minimized or on another Space, D19), or a session runs and windows
 * are never listed then.
 */
export type ResolvedSource =
  | { kind: "display"; display: DisplayPreference }
  | { kind: "window"; window: WindowInfo }
  | { kind: "pick"; reason: "notFound" | "busy" };

/** Following one chosen window (native-capture-host.ts `watchWindow`). */
export interface WindowWatch {
  /** Asks now whether the window still exists: false once it is gone, undefined when the watch cannot answer. */
  check(): Promise<boolean | undefined>;
  close(): void;
}

export interface SourceResolverDeps {
  /** The display settings keep: the source whenever no window is chosen, and the one a closed window falls back to. */
  display(): DisplayPreference;
  /** The engine's windows on screen (plan 103, step 3); asked only when `allowed`. */
  listWindows(): Promise<readonly WindowInfo[]>;
  /** Follows window `id` of process `pid`: `gone` once it closed or its app quit, `ended` when its process ended otherwise. */
  watch(id: number, pid: number, gone: () => void, ended: (detail: string) => void): WindowWatch;
  /** Whether windows may be listed: never while a session runs, as for the devices (device-lists.ts). */
  allowed(): boolean;
  /** The source changed on its own (the chosen window went): every surface redraws. */
  changed(): void;
  log(message: string): void;
}

/** One choice of a window: its latest listing, and its watch, restarted once should its process end. */
interface Selection {
  window: WindowInfo;
  following: WindowWatch | undefined;
  restarted: boolean;
}

/**
 * The recording's source (2026-12-03, the maintainer's decision on issue #53, replacing plan 103's window remembered by
 * app and title): the display settings keep, or a window chosen in the picker or the Studio, which is followed by its id
 * while it exists, whatever its title becomes. It lives in memory only: it is forgotten when it closes or its app quits,
 * when a display is chosen, and when RecordStuff quits, and recordings go back to the display. Every start (the menu bar,
 * the shortcut, the Studio) asks here, so there is one way to find the window.
 */
export class SourceResolver {
  private selection: Selection | undefined;
  /** The window that closed and sent recordings back to the display, until another source is chosen (the picker says so). */
  private closed: { app: string; title: string } | undefined;

  constructor(private readonly deps: SourceResolverDeps) {}

  /** What the next recording records, as every surface names it: the chosen window, else the display. */
  get source(): RecordingSource {
    const chosen = this.selection?.window;
    return chosen ? { kind: "window", app: { id: chosen.app.id, name: chosen.app.name }, title: chosen.title } : this.deps.display();
  }

  /** The chosen window, which the Studio's grid checks while it is listed. */
  get chosenWindow(): { id: number; pid: number } | undefined {
    const chosen = this.selection?.window;
    return chosen ? { id: chosen.id, pid: chosen.pid } : undefined;
  }

  /** The chosen window that closed, so recordings went back to the display; cleared once a source is chosen. */
  get closedWindow(): { app: string; title: string } | undefined {
    return this.closed;
  }

  async resolve(): Promise<ResolvedSource> {
    const selection = this.selection;
    if (!selection) return { kind: "display", display: this.deps.display() };
    if (!this.deps.allowed()) return { kind: "pick", reason: "busy" };
    let windows: readonly WindowInfo[];
    try {
      windows = await this.deps.listWindows();
    } catch (cause) {
      this.deps.log(`source: the windows could not be listed: ${cause instanceof Error ? cause.message : String(cause)}`);
      return { kind: "pick", reason: "notFound" };
    }
    // A display chosen, or the window gone, while the windows were listed: what is chosen now decides.
    if (this.selection !== selection) return this.resolve();
    const chosen = selection.window;
    const same = windows.find((window) => window.id === chosen.id && window.pid === chosen.pid);
    if (same) {
      // Its title as it is now, for the names the surfaces show.
      selection.window = same;
      return { kind: "window", window: same };
    }
    // Not on screen: minimized or on another Space (D19), or closed a moment ago, before its watch could tell. Asked now,
    // so a start right after closing it records the display rather than asking for a window.
    const exists = await selection.following?.check();
    if (this.selection !== selection) return this.resolve();
    if (exists === false) {
      this.forget("it closed or its app quit", true);
      this.deps.changed();
      return this.resolve();
    }
    this.deps.log(`source: the chosen window of ${chosen.app.name || chosen.app.id} is not on screen; asking`);
    return { kind: "pick", reason: "notFound" };
  }

  /** A window chosen in the picker or the Studio: recorded until it closes or a display is chosen. Nothing is saved. */
  choose(window: WindowInfo): void {
    this.stopFollowing();
    this.closed = undefined;
    const selection: Selection = { window, following: undefined, restarted: false };
    this.selection = selection;
    this.follow(selection);
  }

  /**
   * Back to the display, once one is chosen or the window went (`closed`, which the picker then says); true when a window
   * was chosen. Choosing a display also clears what a closed window left said.
   */
  forget(reason: string, closed = false): boolean {
    const chosen = this.selection?.window;
    this.closed = undefined;
    if (!chosen) return false;
    this.stopFollowing();
    this.selection = undefined;
    if (closed) this.closed = { app: chosen.app.name || chosen.app.id, title: chosen.title };
    this.deps.log(`source: ${chosen.app.name || chosen.app.id}'s window forgotten (${reason}); recordings go back to the display`);
    return true;
  }

  /** Stops following the chosen window as RecordStuff quits; it is not kept. */
  dispose(): void {
    this.stopFollowing();
  }

  /** Follows the selection's window; a watch whose process ends is started again once, then the window stays unfollowed. */
  private follow(selection: Selection): void {
    const watch = this.deps.watch(selection.window.id, selection.window.pid, () => {
      if (this.selection !== selection) return;
      selection.following = undefined;
      this.forget("it closed or its app quit", true);
      this.deps.changed();
    }, (detail) => {
      if (this.selection !== selection || selection.following !== watch) return;
      selection.following = undefined;
      if (!selection.restarted) {
        selection.restarted = true;
        this.deps.log(`source: following the chosen window again: ${detail}`);
        this.follow(selection);
        return;
      }
      this.deps.log(`source: the chosen window is no longer followed: ${detail}`);
    });
    if (this.selection === selection) selection.following = watch;
    else watch.close();
  }

  private stopFollowing(): void {
    this.selection?.following?.close();
    if (this.selection) this.selection.following = undefined;
  }
}
