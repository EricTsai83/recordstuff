import type { DisplayPreference, LostSource, RecordingSource, WindowInfo } from "../../shared/display";

/**
 * What a start records: the display chosen (the default screen, or one chosen for this recording), the window chosen,
 * `choose` when nothing is chosen (the setting to go back to the default screen is off, or the chosen source is gone),
 * or `pick`, whose reason is that the chosen window is not on screen (minimized or on another Space, D19) or a session
 * runs and windows are never listed then.
 */
export type ResolvedSource =
  | { kind: "display"; display: DisplayPreference }
  | { kind: "window"; window: WindowInfo }
  | { kind: "choose" }
  | { kind: "pick"; reason: "notFound" | "busy" | "unlisted" };

/**
 * What the recorder says that the source cares about (index.ts hands every recorder event here through `recorder`): a
 * state change, with the session it belongs to, and how a session ended.
 */
export type SourceRecorderEvent =
  | { type: "state"; from: string; to: string; session?: string | undefined }
  | { type: "saved"; session: string }
  /** A session failed; a preflight refusal has no session. */
  | { type: "failed"; session?: string | undefined }
  /** A session ended with nothing written, a stop before the first frame among them. */
  | { type: "cancelled"; session: string };

/** Following one chosen window (native-capture-host.ts `watchWindow`). */
export interface WindowWatch {
  /** Asks now whether the window still exists: false once it is gone, undefined when the watch cannot answer. */
  check(): Promise<boolean | undefined>;
  close(): void;
}

export interface SourceResolverDeps {
  /** The default screen settings keep: the source whenever nothing is chosen, while `returnsToDefault`. */
  display(): DisplayPreference;
  /**
   * The setting After a recording, go back to the default screen (issue #53, 2026-12-05): off, nothing is chosen until
   * the person chooses, at launch and after each recording.
   */
  returnsToDefault(): boolean;
  /** Whether a display chosen for one recording is connected (an id two displays share is not). */
  connected(display: DisplayPreference): boolean;
  /** The primary display's id now, so a screen chosen by id can be told to be the default that follows it. */
  primaryId?(): string | undefined;
  /** The engine's windows on screen (plan 103, step 3); asked only when `allowed`. */
  listWindows(): Promise<readonly WindowInfo[]>;
  /** Follows window `id` of process `pid`: `gone` once it closed or its app quit, `ended` when its process ended otherwise. */
  watch(id: number, pid: number, gone: () => void, ended: (detail: string) => void): WindowWatch;
  /** Whether windows may be listed: never while a session runs, as for the devices (device-lists.ts). */
  allowed(): boolean;
  /** The source changed on its own (the chosen source went, a recording ended the choice): every surface redraws. */
  changed(): void;
  log(message: string): void;
}

/** One choice of a window: its latest listing, and its watch, restarted once should its process end. */
interface Selection {
  window: WindowInfo;
  following: WindowWatch | undefined;
  restarted: boolean;
  /** It closed while it was recorded, so it is lost should its choice outlive that recording. */
  closed?: true;
}

type Choice = { kind: "display"; display: DisplayPreference } | { kind: "window"; selection: Selection };

/**
 * The recording's source (issue #53; the maintainer's decision of 2026-12-05 replaces 2026-12-03's window followed for
 * as long as it is open): the default screen settings keep, or a source chosen for one recording, a window (in the
 * picker, Settings or the Studio) or a screen (the menu bar's Record a screen ▸, or any screen while the setting is off).
 * A chosen window is followed by its id while it exists, whatever its title becomes. A choice lives in memory only:
 *
 * - Its recording stopping ends it, so a quick restart while the file is written never reuses it; should that save fail,
 *   it comes back unless something was chosen or started since (`generation`).
 * - A countdown cancelled or a start that failed keeps it, so the next try records the same source.
 * - Its source going (`lost`) ends it, and nothing is chosen until the person chooses: a start never records something
 *   else instead.
 * - Choosing the default screen ends it, and RecordStuff quitting forgets it.
 *
 * Every start (the menu bar, the shortcut, the Studio) asks here, so there is one way to find the window.
 */
export class SourceResolver {
  private choice: Choice | undefined;
  private lostSource: LostSource | undefined;
  /** Counts the person's intents (a choice, a start, going back to the default): a failed save restores only if none came since. */
  private generation = 0;
  /** The choices stopped recordings ended, by session, while their saves run: saves can overlap (council round 1). */
  private readonly pending = new Map<string, { choice: Choice; generation: number }>();
  /** A recording captures the choice now: its window closing is the recording's to handle, not a lost choice. */
  private capturing = false;

  constructor(private readonly deps: SourceResolverDeps) {}

  /** What the next recording records, as every surface names it: the choice, else the default screen, else nothing. */
  get source(): RecordingSource | undefined {
    const choice = this.choice;
    if (choice?.kind === "window") {
      const chosen = choice.selection.window;
      return { kind: "window", app: { id: chosen.app.id, name: chosen.app.name }, title: chosen.title };
    }
    if (choice) return choice.display;
    return this.deps.returnsToDefault() && !this.lostSource ? this.deps.display() : undefined;
  }

  /** Whether the source is chosen for one recording, rather than the default screen or nothing. */
  get chosen(): boolean {
    return this.choice !== undefined;
  }

  /** The display a screen recording captures: the one chosen for this recording, else the default screen. */
  get display(): DisplayPreference {
    return this.choice?.kind === "display" ? this.choice.display : this.deps.display();
  }

  /** The chosen window, which the window grids check while it is listed. */
  get chosenWindow(): { id: number; pid: number } | undefined {
    const chosen = this.selection()?.window;
    return chosen ? { id: chosen.id, pid: chosen.pid } : undefined;
  }

  /** The chosen source that went before it was recorded, until a source is chosen. */
  get lost(): LostSource | undefined {
    return this.lostSource;
  }

  async resolve(): Promise<ResolvedSource> {
    const choice = this.choice;
    if (!choice) return this.deps.returnsToDefault() && !this.lostSource ? { kind: "display", display: this.deps.display() } : { kind: "choose" };
    if (choice.kind === "display") {
      if (this.deps.connected(choice.display)) return { kind: "display", display: choice.display };
      this.lose("it is no longer connected");
      return { kind: "choose" };
    }
    const selection = choice.selection;
    if (!this.deps.allowed()) return { kind: "pick", reason: "busy" };
    let windows: readonly WindowInfo[];
    try {
      windows = await this.deps.listWindows();
    } catch (cause) {
      this.deps.log(`source: the windows could not be listed: ${cause instanceof Error ? cause.message : String(cause)}`);
      // The window may have gone meanwhile: what is chosen now decides (council round 1).
      if (this.choice !== choice) return this.resolve();
      return { kind: "pick", reason: "unlisted" };
    }
    // Another source chosen, or the window gone, while the windows were listed: what is chosen now decides.
    if (this.choice !== choice) return this.resolve();
    const chosen = selection.window;
    const same = windows.find((window) => window.id === chosen.id && window.pid === chosen.pid);
    if (same) {
      // Its title as it is now, for the names the surfaces show.
      selection.window = same;
      return { kind: "window", window: same };
    }
    // Not on screen: minimized or on another Space (D19), or closed a moment ago, before its watch could tell. Asked now,
    // so a start right after closing it asks for a source rather than for that window.
    const exists = await selection.following?.check();
    if (this.choice !== choice) return this.resolve();
    if (exists === false) {
      this.lose("it closed or its app quit");
      return this.resolve();
    }
    this.deps.log(`source: the chosen window of ${chosen.app.name || chosen.app.id} is not on screen; asking`);
    return { kind: "pick", reason: "notFound" };
  }

  /** A window chosen in the picker, Settings or the Studio, for one recording. Nothing is saved. */
  choose(window: WindowInfo): void {
    this.intent();
    const selection: Selection = { window, following: undefined, restarted: false };
    this.choice = { kind: "window", selection };
    this.follow(selection);
  }

  /**
   * A screen chosen for one recording. The default screen itself, while recordings go back to it, is no choice: choosing
   * it ends any choice, as it is what comes next anyway.
   */
  chooseDisplay(display: DisplayPreference): void {
    // The primary display named by its id is the default that follows it, as long as it is still the primary.
    if (this.deps.returnsToDefault() && sameScreen(display, this.deps.display(), this.deps.primaryId?.())) {
      this.useDefault("the default screen was chosen");
      return;
    }
    this.intent();
    this.choice = { kind: "display", display: { ...display } };
    this.deps.log(`source: ${displayName(display)} chosen for one recording`);
  }

  /** Counts the person's intents; a default screen saved slowly ends only a choice made before it was asked (`useDefault`). */
  get intents(): number {
    return this.generation;
  }

  /**
   * Back to the default screen: the default chosen again, or saved as a new default. True when anything changed. A
   * save that finishes after a newer choice (`since`, the `intents` when it was asked) leaves that choice alone.
   */
  useDefault(reason: string, since?: number): boolean {
    if (since !== undefined && since !== this.generation) {
      this.deps.log(`source: the default screen was saved, but a newer choice stays (${reason})`);
      return false;
    }
    const had = this.choice !== undefined || this.lostSource !== undefined;
    this.intent();
    if (had) this.deps.log(`source: back to the default screen (${reason})`);
    return had;
  }

  /** A start begins: an intent newer than any stopped recording's choice. */
  started(): void {
    this.generation++;
  }

  /** The recorder's events, mapped once to what they mean for the choice (council round 1: tested here, not in index.ts). */
  recorder(event: SourceRecorderEvent): void {
    switch (event.type) {
      case "state":
        // Capture began: the chosen window closing now ends with the recording, not as a lost choice.
        if (event.to === "recording") this.capturing = true;
        // The recording stopped and its file is being written: the choice it recorded ends now.
        else if (event.to === "stopping" && event.from === "recording" && event.session) this.stopped(event.session);
        // Back to rest without a stop (a countdown cancelled, a start or a recording that failed, or capture refused for
        // want of permission): the choice stays, unless its window closed meanwhile, which is told now (council round 5).
        else if ((event.to === "idle" || event.to === "needsPermission") && event.from !== "stopping") {
          this.capturing = false;
          if (this.selection()?.closed) this.lose("it closed during its recording");
        }
        return;
      case "saved":
        this.pending.delete(event.session);
        return;
      case "failed":
        if (event.session) this.unsaved(event.session, "its recording was not saved");
        return;
      case "cancelled":
        this.unsaved(event.session, "its recording ended with nothing written");
    }
  }

  private stopped(session: string): void {
    const choice = this.choice;
    this.capturing = false;
    if (!choice) return;
    this.pending.set(session, { choice, generation: this.generation });
    this.stopFollowing();
    this.choice = undefined;
    this.deps.log(`source: ${choiceName(choice)} recorded once; ${this.deps.returnsToDefault() ? "recordings go back to the default screen" : "nothing is chosen"}`);
    this.deps.changed();
  }

  /**
   * Session `session`, stopped, saved nothing: its choice comes back, unless something was chosen or started since, or
   * as lost when its screen is no longer connected.
   */
  private unsaved(session: string, reason: string): void {
    const pending = this.pending.get(session);
    this.pending.delete(session);
    if (!pending || pending.generation !== this.generation || this.choice || this.lostSource) return;
    this.choice = pending.choice;
    this.deps.log(`source: ${choiceName(pending.choice)} chosen again: ${reason}`);
    if (pending.choice.kind === "window") {
      const selection = pending.choice.selection;
      if (selection.closed) {
        this.lose("it closed during its recording");
        return;
      }
      selection.restarted = false;
      this.follow(selection);
    } else if (!this.deps.connected(pending.choice.display)) {
      this.lose("it is no longer connected");
      return;
    }
    this.deps.changed();
  }

  /**
   * The setting to go back to the default screen changed: turned on, a screen chosen for one recording that is the
   * default screen is no choice any more (council round 2), so the default is named as such everywhere.
   */
  settingChanged(): void {
    const choice = this.choice;
    if (choice?.kind !== "display" || !this.deps.returnsToDefault()) return;
    if (sameScreen(choice.display, this.deps.display(), this.deps.primaryId?.())) this.useDefault("the setting made it the default screen");
  }

  /** The displays changed: a screen chosen for one recording that is gone is lost. */
  displaysChanged(): void {
    if (this.choice?.kind === "display" && !this.deps.connected(this.choice.display)) this.lose("it is no longer connected");
  }

  /** Stops following the chosen window as RecordStuff quits; it is not kept. */
  dispose(): void {
    this.stopFollowing();
  }

  /** The chosen source went: nothing is chosen until the person chooses, and every surface says what went. */
  private lose(reason: string): void {
    const choice = this.choice;
    if (!choice) return;
    this.stopFollowing();
    this.choice = undefined;
    this.lostSource = choice.kind === "window"
      ? { kind: "window", app: choice.selection.window.app.name || choice.selection.window.app.id, title: choice.selection.window.title,
        id: choice.selection.window.id, pid: choice.selection.window.pid }
      : { kind: "display", label: displayName(choice.display) };
    this.deps.log(`source: ${choiceName(choice)} lost (${reason}); nothing is chosen until a source is`);
    this.deps.changed();
  }

  /** A choice, a start's choice of the default, or going back: ends what was chosen or lost, and outdates a stopped recording's choice. */
  private intent(): void {
    this.generation++;
    this.stopFollowing();
    this.choice = undefined;
    this.lostSource = undefined;
  }

  /** Follows the selection's window; a watch whose process ends is started again once, then the window stays unfollowed. */
  private follow(selection: Selection): void {
    const watch = this.deps.watch(selection.window.id, selection.window.pid, () => {
      if (this.selection() !== selection) return;
      selection.following = undefined;
      // Recorded until it closed: the recording ends as it does, and its stop ends the choice.
      if (this.capturing) {
        // Its stop ends the choice; should the recording end without one, the closure is told then (council round 4).
        selection.closed = true;
        this.deps.log("source: the window being recorded closed");
        return;
      }
      this.lose("it closed or its app quit");
    }, (detail) => {
      if (this.selection() !== selection || selection.following !== watch) return;
      selection.following = undefined;
      if (!selection.restarted) {
        selection.restarted = true;
        this.deps.log(`source: following the chosen window again: ${detail}`);
        this.follow(selection);
        return;
      }
      this.deps.log(`source: the chosen window is no longer followed: ${detail}`);
    });
    if (this.selection() === selection) selection.following = watch;
    else watch.close();
  }

  private selection(): Selection | undefined {
    return this.choice?.kind === "window" ? this.choice.selection : undefined;
  }

  private stopFollowing(): void {
    const selection = this.selection();
    selection?.following?.close();
    if (selection) selection.following = undefined;
  }
}

function sameDisplay(a: DisplayPreference, b: DisplayPreference): boolean {
  return a.kind === "primary" ? b.kind === "primary" : b.kind === "display" && a.id === b.id;
}

/** The same screen now, the primary display named either way. */
function sameScreen(a: DisplayPreference, b: DisplayPreference, primaryId: string | undefined): boolean {
  const id = (display: DisplayPreference): string | undefined => display.kind === "display" ? display.id : primaryId;
  return sameDisplay(a, b) || (id(a) !== undefined && id(a) === id(b));
}

function displayName(display: DisplayPreference): string {
  return display.kind === "primary" ? "the primary display" : display.label;
}

function choiceName(choice: Choice): string {
  return choice.kind === "window" ? `${choice.selection.window.app.name || choice.selection.window.app.id}'s window` : displayName(choice.display);
}
