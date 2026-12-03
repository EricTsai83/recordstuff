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

export interface SourceResolverDeps {
  /** The display settings keep: the source whenever no window is chosen, and the one a closed window falls back to. */
  display(): DisplayPreference;
  /** The engine's windows on screen (plan 103, step 3); asked only when `allowed`. */
  listWindows(): Promise<readonly WindowInfo[]>;
  /**
   * Follows window `id` while it is chosen (native-capture-host.ts `watchWindow`): `gone` once it closed or its app quit,
   * `ended` when it can no longer be followed. `close` stops following.
   */
  watch(id: number, gone: () => void, ended: (detail: string) => void): { close(): void };
  /** Whether windows may be listed: never while a session runs, as for the devices (device-lists.ts). */
  allowed(): boolean;
  /** The source changed on its own (the chosen window went): every surface redraws. */
  changed(): void;
  log(message: string): void;
}

/**
 * The recording's source (2026-12-03, the maintainer's decision on issue #53, replacing plan 103's window remembered by
 * app and title): the display settings keep, or a window chosen in the picker or the Studio, which is followed by its id
 * while it exists, whatever its title becomes. It lives in memory only: it is forgotten when it closes or its app quits,
 * when a display is chosen, and when RecordStuff quits, and recordings go back to the display. Every start (the menu bar,
 * the shortcut, the Studio) asks here, so there is one way to find the window.
 */
export class SourceResolver {
  private chosen: WindowInfo | undefined;
  private following: { close(): void } | undefined;

  constructor(private readonly deps: SourceResolverDeps) {}

  /** What the next recording records, as every surface names it: the chosen window, else the display. */
  get source(): RecordingSource {
    const chosen = this.chosen;
    return chosen ? { kind: "window", app: { id: chosen.app.id, name: chosen.app.name }, title: chosen.title } : this.deps.display();
  }

  /** The chosen window, which the Studio's grid checks while it is listed. */
  get chosenWindow(): { id: number; pid: number } | undefined {
    return this.chosen ? { id: this.chosen.id, pid: this.chosen.pid } : undefined;
  }

  async resolve(): Promise<ResolvedSource> {
    const chosen = this.chosen;
    if (!chosen) return { kind: "display", display: this.deps.display() };
    if (!this.deps.allowed()) return { kind: "pick", reason: "busy" };
    let windows: readonly WindowInfo[];
    try {
      windows = await this.deps.listWindows();
    } catch (cause) {
      this.deps.log(`source: the windows could not be listed: ${cause instanceof Error ? cause.message : String(cause)}`);
      return { kind: "pick", reason: "notFound" };
    }
    // A display chosen, or the window gone, while the windows were listed: what is chosen now decides.
    if (this.chosen !== chosen) return this.resolve();
    const same = windows.find((window) => window.id === chosen.id && window.pid === chosen.pid);
    if (same) {
      // Its title as it is now, for the names the surfaces show.
      this.chosen = same;
      return { kind: "window", window: same };
    }
    // Still there (its watch has not said otherwise) but not on screen: minimized or on another Space (D19).
    this.deps.log(`source: the chosen window of ${chosen.app.name || chosen.app.id} is not on screen; asking`);
    return { kind: "pick", reason: "notFound" };
  }

  /** A window chosen in the picker or the Studio: recorded until it closes or a display is chosen. Nothing is saved. */
  choose(window: WindowInfo): void {
    this.stopFollowing();
    this.chosen = window;
    const followed = this.deps.watch(window.id, () => {
      if (this.chosen !== window) return;
      this.following = undefined;
      this.forget("it closed or its app quit");
      this.deps.changed();
    }, (detail) => {
      if (this.chosen !== window || !this.following) return;
      this.following = undefined;
      this.deps.log(`source: the chosen window is no longer followed: ${detail}`);
    });
    // A watch that ended at once (its process could not start) said so above; one that closed the window did too.
    if (this.chosen === window) this.following = followed;
    else followed.close();
  }

  /** Back to the display, once one is chosen or the window went; true when a window was chosen. */
  forget(reason: string): boolean {
    const chosen = this.chosen;
    if (!chosen) return false;
    this.stopFollowing();
    this.chosen = undefined;
    this.deps.log(`source: ${chosen.app.name || chosen.app.id}'s window forgotten (${reason}); recordings go back to the display`);
    return true;
  }

  private stopFollowing(): void {
    this.following?.close();
    this.following = undefined;
  }
}
