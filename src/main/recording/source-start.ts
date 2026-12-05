import type { DisplayPreference, WindowInfo } from "../../shared/display";
import type { ResolvedSource } from "./source-resolver";
import type { PickResult } from "./window-picker";

/**
 * Where a start came from: `toggle` the shortcut and `click` a left click set to record (plan 016; apart since issue #53,
 * council round 3, as nothing chosen opens the popup for one and the menu for the other), `menu` the menu bar's or the
 * Recording Studio's Start recording, `editable` Start editable recording (2026-10-25).
 */
export type StartEntry = "toggle" | "click" | "menu" | "editable";

export interface SourceStartDeps {
  /** Whether the next recording records a display, which needs nothing found; a window or nothing chosen asks the resolver. */
  displaySource(): boolean;
  /** The source resolver (source-resolver.ts): the display, the window found, nothing chosen, or picking. */
  resolve(): Promise<ResolvedSource>;
  /** Makes `display` the source of one recording (source-resolver.ts `chooseDisplay`). */
  chooseDisplay(display: DisplayPreference): void;
  /**
   * Nothing is chosen (the setting is off, or the chosen source went): the shortcut's start (`toggle`) opens the popup at
   * the top centre of the screen, listing the sources, and choosing one starts (issue #53, the maintainer's choices of
   * 2026-12-05); a start from a menu that was open meanwhile says what went instead.
   */
  offerSources(entry: StartEntry): void;
  /**
   * Picking by click (window-picker.ts), which remembers the window picked before it answers; `notFound` when it opens
   * because the chosen window is not on screen, which the overlay then says.
   */
  pick(reason?: "notFound"): Promise<PickResult>;
  /** The shortcut pressed while picking (window-picker.ts `shortcutPressed`). */
  cancelPick(): void;
  /** Whether a start may begin now: the recorder idle and no quit in progress. */
  idle(): boolean;
  /** Starts recording `window`, or the display when absent; false when the recorder refused it. */
  begin(entry: StartEntry, window: WindowInfo | undefined): boolean;
  log(message: string): void;
}

/**
 * Every start from idle (plan 103, step 4): the shortcut, the menu bar, the Studio and Record a window… all come
 * here, so a chosen window is found one way and a window that cannot be found opens picking instead of recording
 * something else (D2, D5); with nothing chosen, the sources are offered (issue #53). A display starts at once, as before. Finding a window waits on a listing and maybe on the
 * person's click; meanwhile one finding is in flight: the shortcut cancels its picking, as it cancels a countdown, and
 * any other start is ignored. What it found starts only if the recorder is still idle by then.
 */
export class SourceStart {
  private finding: { picking: boolean } | undefined;

  constructor(private readonly deps: SourceStartDeps) {}

  /** A window is being found or picked, so a start in the meantime belongs here, not to the recorder. */
  get busy(): boolean {
    return this.finding !== undefined;
  }

  /** Start recording the next recording's source. */
  start(entry: StartEntry): void {
    if (this.meanwhile(entry)) return;
    if (this.deps.displaySource()) {
      this.begin(entry, undefined);
      return;
    }
    void this.find(entry, false);
  }

  /** Record a window… (D2): picking first, whatever is chosen; `editable` from Start editable recording ▸. */
  pickWindow(entry: "menu" | "editable" = "menu"): void {
    if (this.meanwhile(entry)) return;
    void this.find(entry, true);
  }

  /**
   * Record a screen ▸ and the sources the menus list (issue #53, 2026-12-05): `display` becomes the source (one
   * recording's, or the default screen itself), which starts; `editable` from Start editable recording ▸.
   */
  recordDisplay(display: DisplayPreference, entry: "menu" | "editable" = "menu"): void {
    if (this.meanwhile(entry)) return;
    this.deps.chooseDisplay(display);
    // Through the resolver like any start, so a screen unplugged while its menu was open is told as lost rather than
    // failing through the default screen's recovery (council round 2).
    this.start(entry);
  }

  /** True when this start cannot begin a finding of its own. */
  private meanwhile(entry: StartEntry): boolean {
    const finding = this.finding;
    if (finding) {
      if ((entry === "toggle" || entry === "click") && finding.picking) this.deps.cancelPick();
      else this.deps.log(`source: ${entry} start ignored while ${finding.picking ? "picking" : "finding"} the window`);
      return true;
    }
    if (!this.deps.idle()) {
      this.deps.log(`source: ${entry} start ignored: not idle`);
      return true;
    }
    return false;
  }

  private async find(entry: StartEntry, pickFirst: boolean): Promise<void> {
    const finding = { picking: false };
    this.finding = finding;
    try {
      let window: WindowInfo | undefined;
      // Picking opened because the chosen window is not on screen, which the overlay then says; not when the windows
      // could not be listed (council round 1).
      let notFound = false;
      if (!pickFirst) {
        const resolved = await this.deps.resolve();
        if (resolved.kind === "display") {
          this.begin(entry, undefined);
          return;
        }
        if (resolved.kind === "choose") {
          this.deps.log(`source: ${entry} start: nothing is chosen; offering the sources`);
          this.deps.offerSources(entry);
          return;
        }
        if (resolved.kind === "window") window = resolved.window;
        else if (resolved.reason === "notFound") notFound = true;
        else if (resolved.reason === "busy") {
          this.deps.log(`source: ${entry} start dropped: a session runs`);
          return;
        }
      }
      if (!window) {
        finding.picking = true;
        const picked = await this.deps.pick(notFound ? "notFound" : undefined);
        if (picked.kind === "cancelled") {
          this.deps.log(`source: ${entry} start not made: picking ended (${picked.reason})`);
          return;
        }
        window = picked.window;
      }
      this.begin(entry, window);
    } catch (cause) {
      this.deps.log(`source: ${entry} start failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      if (this.finding === finding) this.finding = undefined;
    }
  }

  private begin(entry: StartEntry, window: WindowInfo | undefined): void {
    // Another start, a quit or a permission change may have come while the window was found.
    if (!this.deps.idle()) {
      this.deps.log(`source: ${entry} start dropped: no longer idle`);
      return;
    }
    if (!this.deps.begin(entry, window)) this.deps.log(`source: ${entry} start refused by the recorder`);
  }
}
