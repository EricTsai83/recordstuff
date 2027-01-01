/**
 * The Recording Studio's Live preview (plan 075, D20) from the app's side: whether the Studio is open, what the preview
 * was prepared with, why the last one could not start, and the recording whose picture was switched off. The recorder
 * owns the preview's session; this decides when to ask for one, and when the one there no longer shows what a recording
 * would hold.
 */
import type { WindowInfo } from "../../shared/display";
import type { ErrorCode } from "../../shared/state";
import type { AppContext } from "../app/ui-model";
import { stackOf } from "../lib/errors";
import type { EditableChoice } from "../recording/editable-choice";
import type { Recorder } from "../recording/recorder";
import type { SessionWindow } from "../recording/recorder-contract";
import { preferencesUnlocked } from "../recording/recording-lock";
import type { SourceResolver } from "../recording/source-resolver";
import type { SettingsStore } from "./settings";

export interface StudioPreviewDeps {
  recorder: Pick<Recorder, "state" | "preview" | "previewSessionId" | "startPreview" | "stopPreview">;
  sources: Pick<SourceResolver, "display" | "source" | "chosenWindow" | "resolve">;
  settings: Pick<SettingsStore, "otherAppsAudio" | "quality" | "systemUi" | "outputDir" | "systemAudio" | "microphone" | "microphoneDevice" |
    "camera" | "cameraDevice">;
  editable: Pick<EditableChoice, "next">;
  /** What the displays keep for the menu bar and Dock (`RecordedArea.strips`). */
  strips: () => unknown;
  /** The window as the recorder takes it. */
  sessionWindow: (window: WindowInfo) => SessionWindow;
  log: (message: string) => void;
}

export class StudioPreview {
  private inSight = false;
  /** Why the last Live preview could not start, until the next one begins. */
  private failure: ErrorCode | undefined;
  /** The recording whose picture Live preview was switched off for (2026-10-21); the next session shows its own again. */
  private hiddenFor: string | undefined;
  /** What the Live preview was prepared with: a change to any of it prepares the preview again. */
  private prepared: string | undefined;

  constructor(private readonly deps: StudioPreviewDeps) {}

  /** Whether the Recording Studio is open in a window in sight, which a Live preview lasts as long as. */
  get open(): boolean {
    return this.inSight;
  }

  setOpen(open: boolean): void {
    this.inSight = open;
    if (!open) this.deps.recorder.stopPreview();
  }

  /** The picture of the recording that runs is switched off. */
  get pictureHidden(): boolean {
    const { recorder } = this.deps;
    return this.hiddenFor !== undefined && this.hiddenFor === recorder.previewSessionId && !recorder.preview;
  }

  /** The Studio's fields of `AppContext`. */
  context(): NonNullable<AppContext["studio"]> {
    const { recorder } = this.deps;
    return {
      ...(recorder.preview ? { preview: { live: recorder.preview.live } } : {}),
      showing: recorder.previewSessionId !== undefined && !this.pictureHidden,
      ...(this.pictureHidden ? { pictureHidden: true } : {}),
      ...(this.failure ? { previewFailure: this.failure } : {}),
    };
  }

  /**
   * A Live preview of the source settings keep (plan 103, step 4): a display at once; a window once the source resolver
   * finds it on screen, still only while the Studio is open and nothing else began meanwhile. False when none can begin.
   */
  start(): boolean {
    const { recorder, sources, log } = this.deps;
    // Nothing chosen (issue #53): the Studio's stage asks for a source instead.
    if (sources.source === undefined) return false;
    if (sources.source.kind !== "window") return recorder.startPreview();
    if (recorder.state.type !== "idle" || recorder.preview || !preferencesUnlocked(recorder.state)) return false;
    // A source chosen while the window is found makes this result stale (review pass 1 of step 4b-2): the preview starts
    // again for the source settings keep now, never for the one asked about.
    const asked = JSON.stringify(sources.chosenWindow ?? null);
    void sources.resolve().then((resolved) => {
      if (JSON.stringify(sources.chosenWindow ?? null) !== asked) {
        log("studio: the source changed while the window was found; preparing the Live preview again");
        if (this.open && !recorder.preview && recorder.state.type === "idle") this.start();
        return;
      }
      if (resolved.kind === "display") { if (this.open && !recorder.preview) recorder.startPreview(); return; }
      if (resolved.kind !== "window") { log("studio: Live preview not started: the chosen window is not on screen"); return; }
      if (!this.open || recorder.preview || recorder.state.type !== "idle") { log("studio: Live preview not started: the Studio closed or something began meanwhile"); return; }
      recorder.startPreview(this.deps.sessionWindow(resolved.window));
    }, (cause: unknown) => log(`studio: Live preview not started: ${stackOf(cause)}`));
    return true;
  }

  /** Lets the Live preview go, to be prepared afresh. */
  stop(): void {
    this.prepared = undefined;
    this.deps.recorder.stopPreview();
  }

  /** Follows the settings: a preview prepared with ones since changed is prepared again, while the Studio is open. */
  follow(): void {
    const { recorder } = this.deps;
    if (!recorder.preview) { this.prepared = undefined; return; }
    const inputs = this.inputs();
    if (this.prepared === undefined) { this.prepared = inputs; return; }
    if (inputs === this.prepared) return;
    this.deps.log("studio: settings changed under the Live preview; preparing it again");
    this.stop();
    if (this.open) setTimeout(() => { if (this.open && !recorder.preview) this.start(); }, 0);
  }

  /** The recorder told of its preview: the Studio says why one could not start until the next one begins. */
  reported(failure: { code: ErrorCode } | undefined): void {
    if (failure) this.failure = failure.code;
    else if (this.deps.recorder.preview) this.failure = undefined;
  }

  /** The recording's picture switched on or off in the Studio. */
  showPicture(shown: boolean): void {
    const { recorder, log } = this.deps;
    this.hiddenFor = shown || recorder.preview ? undefined : recorder.previewSessionId;
    log(`studio: the recording's picture ${this.pictureHidden ? "hidden" : "shown"}`);
  }

  private inputs(): string {
    const { sources, settings } = this.deps;
    // The window chosen this run too (review pass 2 of plan 103 step 4b-2): two windows may share the app and title settings keep.
    return JSON.stringify([sources.display, sources.source?.kind ?? null, sources.chosenWindow ?? null, settings.otherAppsAudio, settings.quality, settings.systemUi, this.deps.strips(), settings.outputDir,
      settings.systemAudio, settings.microphone, settings.microphoneDevice ?? null, settings.camera, settings.cameraDevice ?? null,
      // A capture process records an editable file or not from its start: Start must not take a preview of the other kind.
      this.deps.editable.next()]);
  }
}
