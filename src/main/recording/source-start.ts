import type { WindowInfo } from "../../shared/display";
import type { ResolvedSource } from "./source-resolver";
import type { PickResult } from "./window-picker";

/**
 * Where a start came from: `toggle` the shortcut or a left click set to record (plan 016), `menu` the menu bar's or the
 * Recording Studio's Start recording, `editable` Start editable recording (2026-10-25).
 */
export type StartEntry = "toggle" | "menu" | "editable";

export interface SourceStartDeps {
  /** Whether settings keep a window as the source, which has to be found before a start; a display needs nothing. */
  windowSource(): boolean;
  /** The source resolver (source-resolver.ts): the display, the window found, or picking. */
  resolve(): Promise<ResolvedSource>;
  /** Picking by click (window-picker.ts), which remembers the window picked before it answers. */
  pick(): Promise<PickResult>;
  /** The shortcut pressed while picking (window-picker.ts `shortcutPressed`). */
  cancelPick(): void;
  /** Whether a start may begin now: the recorder idle and no quit in progress. */
  idle(): boolean;
  /** Starts recording `window`, or the display when absent; false when the recorder refused it. */
  begin(entry: StartEntry, window: WindowInfo | undefined): boolean;
  log(message: string): void;
}

/**
 * Every start from idle (plan 103, step 4): the shortcut, the menu bar, the Studio and Record another window… all come
 * here, so a remembered window is found one way and a window that cannot be found opens picking instead of recording
 * something else (D2, D5). A display starts at once, as before. Finding a window waits on a listing and maybe on the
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

  /** Start recording the source settings keep. */
  start(entry: StartEntry): void {
    if (this.meanwhile(entry)) return;
    if (!this.deps.windowSource()) {
      this.begin(entry, undefined);
      return;
    }
    void this.find(entry, false);
  }

  /** Record another window… (D2): picking first, whatever settings keep. */
  pickWindow(): void {
    if (this.meanwhile("menu")) return;
    void this.find("menu", true);
  }

  /**
   * Record screen ▸ (D2): `save` makes the display the source and answers whether it did; the recording starts only
   * then. Held as a finding throughout the save (review pass 2), so a start meanwhile cannot find the window settings
   * named before and record it under a display source.
   */
  recordDisplay(save: () => Promise<boolean>): void {
    if (this.meanwhile("menu")) return;
    const finding = { picking: false };
    this.finding = finding;
    void (async () => {
      try {
        if (await save()) this.begin("menu", undefined);
        else this.deps.log("source: Record screen not started: the display was not saved");
      } catch (cause) {
        this.deps.log(`source: Record screen failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      } finally {
        if (this.finding === finding) this.finding = undefined;
      }
    })();
  }

  /** True when this start cannot begin a finding of its own. */
  private meanwhile(entry: StartEntry): boolean {
    const finding = this.finding;
    if (finding) {
      if (entry === "toggle" && finding.picking) this.deps.cancelPick();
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
      if (!pickFirst) {
        const resolved = await this.deps.resolve();
        if (resolved.kind === "display") {
          this.begin(entry, undefined);
          return;
        }
        if (resolved.kind === "window") window = resolved.window;
        else if (resolved.reason === "busy") {
          this.deps.log(`source: ${entry} start dropped: a session runs`);
          return;
        }
      }
      if (!window) {
        finding.picking = true;
        const picked = await this.deps.pick();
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
