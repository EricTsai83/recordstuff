/**
 * What quitting does, step by step, for the quit coordinator that decides when (docs/system-design/desktop.md): sharing,
 * the edit view and recording work end first, then the settings, window, Trash, edits and log writes, then the failure
 * history; a quit that cannot finish says what it waits on and the app stays open. Quit Without Waiting for the Save is
 * here too: the writes and the history together for a bounded time, then the log, then it exits whatever is unfinished.
 */
import type { MessageBoxOptions } from "electron";
import { translate, type Language } from "../../shared/i18n";
import { stackOf } from "../lib/errors";
import { flushBeforeExit, type FileLog } from "../lib/log";
import type { Recorder } from "../recording/recorder";
import type { RecordingResults } from "../recording/recording-result";
import type { DataCleanupRequest } from "./data-cleanup-request";
import type { installQuitCoordinator } from "./quit-coordinator";
import { createHistoryQuit, createQuitFeedback } from "./quit-feedback";
import type { QuitStatus } from "./quit-status";

/** How long quit waits for the settings, window-size and log writes once media has settled. */
export const QUIT_METADATA_WAIT_MS = 5000;

interface Flushed { flush(): Promise<void> }

export interface QuitStepsDeps {
  quit: QuitStatus;
  clearData: Pick<DataCleanupRequest, "confirming" | "requested" | "cancel">;
  /** Cancels a version being prepared and removes its unfinished file, within the export worker's cancel bound. */
  sharing: { shutdown(): Promise<void> };
  /** The same for an export from the edit view. */
  editing: { shutdown(): Promise<void> };
  recorder: Pick<Recorder, "shutdown" | "whenMediaSettled" | "waitingOnlyForSaves" | "saving">;
  results: Pick<RecordingResults, "flush" | "unsaved" | "close" | "busy" | "resume">;
  settings: Flushed;
  settingsWindow: Flushed;
  library: { flushTrash(): Promise<void> };
  edits: Flushed;
  log: FileLog;
  language(): Language;
  /** Brings RecordStuff forward for a prompt that is open. */
  focus(): void;
  /** The tray, the window and the menu redraw. */
  refresh(): void;
  /** The banner that says a quit was deferred. */
  notify(body: string): void;
  ask(options: MessageBoxOptions): Promise<{ response: number }>;
  showError(title: string, body: string): void;
  /** Starts the helper that clears local app data once RecordStuff is gone. */
  prepareCleanup(): Promise<void>;
  relaunch(): void;
  /** Ends the process at once, with no further quit. */
  exit(): void;
}

export class QuitSteps {
  private readonly showQuitFeedback: ReturnType<typeof createQuitFeedback>;
  private historyPrompt = false;
  /** The last quit was refused because the Clear local app data prompt is open: its answer decides the quit. */
  private cleanupPromptOpen = false;
  /** The metadata writes the last quit waited on; a line about them clears once they finish. */
  private metadataWritten: Promise<void> = Promise.resolve();

  constructor(private readonly deps: QuitStepsDeps) {
    this.showQuitFeedback = createQuitFeedback({ language: deps.language, notify: deps.notify, log: deps.log });
  }

  /** The steps in the order the coordinator takes them. */
  forCoordinator(): Parameters<typeof installQuitCoordinator>[1] {
    return {
      relaunch: () => this.deps.relaunch(),
      shutdown: () => this.shutdown(),
      pending: () => this.pending(),
      history: () => this.history(),
      beforeExit: () => this.beforeExit(),
      resume: () => this.resume(),
      // A repeated request brings an open reminder prompt forward; otherwise it just joins.
      joined: () => { if (this.historyPrompt) this.deps.focus(); },
      // The history step logs its outcome (for example exiting without saving) through the asynchronous queue.
      exit: async () => { await flushBeforeExit(this.deps.log); },
      error: (cause) => this.deps.log(`quit deferred: ${stackOf(cause)}`),
    };
  }

  /** Quit Without Waiting for the Save: refused while anything but saves is pending. */
  withoutWaiting(): void {
    const { quit, recorder, log } = this.deps;
    if (quit.leavingWithoutSaves) return;
    if (!recorder.waitingOnlyForSaves) { log("quit without waiting: refused; recording work other than saves is pending"); return; }
    // Closed before anything is awaited, and never reopened: the flushes below take seconds.
    quit.leavingWithoutSaves = true;
    this.deps.refresh();
    log(`quit: without waiting for ${recorder.saving.length} save(s) in the background; their sentinels report them at the next launch`);
    // Each bounded: the drive the saves wait on may hold the file-system threads these writes need too.
    void (async () => {
      const { settings, settingsWindow, library, edits, results } = this.deps;
      // A recording that goes to the Trash takes its edit with it, so the edits are waited for after it.
      await flushBeforeExit({ flush: () => Promise.all([settings.flush(), settingsWindow.flush(), library.flushTrash().then(() => edits.flush()),
        results.flush(QUIT_METADATA_WAIT_MS)]).then(() => undefined) }, QUIT_METADATA_WAIT_MS);
      await flushBeforeExit(log);
      this.deps.exit();
    })();
  }

  private async shutdown(): Promise<boolean> {
    const { quit, settings, settingsWindow, library, log } = this.deps;
    this.cleanupPromptOpen = this.deps.clearData.confirming;
    if (this.cleanupPromptOpen) return false;
    quit.begin();
    // A version being prepared, then an export, are cancelled and their unfinished files removed, within the worker's
    // cancel bound (plans 100 and 085).
    await this.deps.sharing.shutdown();
    await this.deps.editing.shutdown();
    if (!await this.deps.recorder.shutdown()) return false;
    // Media is settled here, so a timeout names the metadata write that is still pending.
    quit.metadata();
    const pending = new Set(["settings", "window size", "edits", "trash", "log"]);
    const trash = library.flushTrash();
    // A recording that goes to the Trash takes its edit with it, so the edits are waited for after it.
    const edits = trash.then(() => this.deps.edits.flush());
    const flushes = ([["settings", settings.flush()], ["window size", settingsWindow.flush()], ["trash", trash], ["edits", edits], ["log", log.flush()]] as const)
      .map(([name, flush]) => flush.then(() => { pending.delete(name); }));
    this.metadataWritten = Promise.all(flushes.map((flush) => flush.catch(() => undefined))).then(() => undefined);
    const flushed = await flushBeforeExit({ flush: () => Promise.all(flushes).then(() => undefined) }, QUIT_METADATA_WAIT_MS);
    if (!flushed) log(`quit: ${[...pending].join(", ")} still writing after ${QUIT_METADATA_WAIT_MS} ms`);
    return flushed;
  }

  /** The quit cannot finish now: the app stays open and says what it waited on. */
  private pending(): void {
    const { quit, log } = this.deps;
    if (this.cleanupPromptOpen) {
      // Nothing is pending: no banner or tray line about recording work, just the prompt to answer.
      log("quit deferred: the Clear local app data prompt is still open");
      this.deps.focus();
      return;
    }
    this.deps.clearData.cancel();
    this.deps.results.resume();
    quit.end();
    log(`quit deferred: ${quit.step === "media" ? "recording work" : "a preference or log write"} is still pending`);
    this.showQuitFeedback(quit.step);
    // Refused, hidden by Focus or muted while the display is shared, the banner may never be seen (plan 056).
    quit.defer(quit.step === "media" ? this.deps.recorder.whenMediaSettled() : this.metadataWritten);
  }

  /** Media is safe here; unsaved reminders need a durable save or explicit consent. */
  private async history(): Promise<boolean> {
    const { results } = this.deps;
    if (this.deps.clearData.requested) {
      // The confirmed action discards history, so no second unsaved-history
      // consent is needed. In-flight writes must still settle before exit.
      const outcome = await results.flush(QUIT_METADATA_WAIT_MS);
      if (outcome === "writing") throw new Error("Failure history is still writing; cleanup was not started");
      return true;
    }
    return createHistoryQuit({ results, language: this.deps.language, focus: this.deps.focus, log: this.deps.log,
      show: async (options) => {
        this.historyPrompt = true;
        try { return await this.deps.ask(options); } finally { this.historyPrompt = false; }
      } })();
  }

  private async beforeExit(): Promise<void> {
    if (!this.deps.clearData.requested) return;
    await this.deps.prepareCleanup();
    this.deps.results.close();
  }

  /** The person stays, or a step after media settled failed: recordings are admitted again. */
  private resume(): void {
    const { clearData, language } = this.deps;
    const wasClearing = clearData.requested;
    clearData.cancel();
    this.deps.quit.end();
    // Staying at the history prompt, or a history step that threw, leaves failure-history retries paused.
    this.deps.results.resume();
    if (wasClearing) {
      this.deps.showError(translate("Could not clear local app data", language()),
        translate("Local data cleanup did not finish. Some app data may remain. Your recordings were kept. You can retry from Settings or remove the remaining app data manually.", language()));
    }
    this.deps.log("quit declined: failure history is not saved");
    this.deps.refresh();
  }
}
