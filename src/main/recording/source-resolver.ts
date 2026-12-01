import { rememberedTitle, titleMatches, type DisplayPreference, type RecordingSource, type WindowInfo } from "../../shared/display";

/**
 * What a start records (plan 103): a display, the window settings remember, or nothing yet, so the picker asks.
 * `pick`'s reason: no window matches (none, or the one remembered is minimized: D19), several do (D5), or a session runs
 * and windows are never listed then.
 */
export type ResolvedSource =
  | { kind: "display"; display: DisplayPreference }
  | { kind: "window"; window: WindowInfo }
  | { kind: "pick"; reason: "notFound" | "ambiguous" | "busy" };

export interface SourceResolverDeps {
  /** The source settings keep. */
  source(): RecordingSource;
  /** Saves a chosen window's app and title as the source. */
  saveSource(source: RecordingSource): Promise<void>;
  /** The engine's windows on screen (step 3); asked only when `allowed`. */
  listWindows(): Promise<readonly WindowInfo[]>;
  /** Whether windows may be listed: never while a session runs, as for the devices (device-lists.ts). */
  allowed(): boolean;
  log(message: string): void;
}

/**
 * Turns the source settings keep into what one start records (plan 103's data shapes): every start (the menu bar, the
 * shortcut, the Studio) asks here, so there is one way to find the window. The window chosen during this run is kept by
 * its id in memory only, and wins while it is still on screen and belongs to the remembered app, whatever its title
 * became; otherwise exactly one window with the remembered app and title is used, and none or several ask the picker.
 */
export class SourceResolver {
  private chosen: WindowInfo | undefined;

  constructor(private readonly deps: SourceResolverDeps) {}

  /**
   * The window chosen during this run while settings still name its app (review pass 1 of step 4b-2): the Studio checks
   * that one, not merely the first window with the remembered title, so two windows with the same title stay apart.
   */
  get chosenWindow(): { id: number; pid: number } | undefined {
    const source = this.deps.source();
    const chosen = this.chosen;
    return chosen && source.kind === "window" && source.app.id === chosen.app.id && titleMatches(chosen.title, source.title) ? { id: chosen.id, pid: chosen.pid } : undefined;
  }

  async resolve(): Promise<ResolvedSource> {
    const source = this.deps.source();
    // A source chosen since (a display, another app's window) ends this run's window: it never comes back on its own.
    if (this.chosen && (source.kind !== "window" || source.app.id !== this.chosen.app.id)) this.chosen = undefined;
    if (source.kind !== "window") return { kind: "display", display: source };
    if (!this.deps.allowed()) return { kind: "pick", reason: "busy" };
    let windows: readonly WindowInfo[];
    try {
      windows = await this.deps.listWindows();
    } catch (cause) {
      this.deps.log(`source: the windows could not be listed: ${cause instanceof Error ? cause.message : String(cause)}`);
      return { kind: "pick", reason: "notFound" };
    }
    const chosen = this.chosen;
    if (chosen) {
      const same = windows.find((window) => window.id === chosen.id && window.pid === chosen.pid);
      if (same) return { kind: "window", window: same };
    }
    const matches = windows.filter((window) => window.app.id === source.app.id && titleMatches(window.title, source.title));
    if (matches.length === 1) return { kind: "window", window: matches[0]! };
    this.deps.log(`source: ${matches.length === 0 ? "no window" : `${matches.length} windows`} of ${source.app.name || source.app.id} titled ${JSON.stringify(source.title)}; asking`);
    return { kind: "pick", reason: matches.length === 0 ? "notFound" : "ambiguous" };
  }

  /**
   * A window chosen in the picker or the Studio: settings remember its app and title, and this run records it by its id.
   * A save that fails leaves both as they were, so no start prefers a window settings do not name.
   */
  async choose(window: WindowInfo): Promise<void> {
    await this.deps.saveSource({ kind: "window", app: { id: window.app.id, name: window.app.name }, title: rememberedTitle(window.title) });
    this.chosen = window;
  }
}
