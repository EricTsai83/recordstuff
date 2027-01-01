/**
 * When what RecordStuff keeps for the output folder's recordings is checked (`housekeeping.ts` says what a check does):
 * at launch, as the window lists the folder, whenever the folder changes, which is followed for as long as RecordStuff
 * runs, recording or not (plan 100), and as the person changes to another folder, which is also asked about here.
 */
import type { MessageBoxOptions, OpenDialogOptions } from "electron";
import { translate, type Language } from "../../shared/i18n";
import { FolderWatch, type FolderWatchDeps } from "../library/folder-watch";
import { isSameFolder } from "../library/output-folder";
import type { Housekeeping } from "./housekeeping";
import { inOutputFolder } from "./sharing";

/** A listing publishes several times while it reads the files' lengths: one check, once it has been quiet this long. */
const AFTER_LISTING_MS = 300;

export interface FolderUpkeepDeps {
  housekeeping: Pick<Housekeeping, "run" | "removeIn">;
  outputDir: () => string;
  /** The recordings RecordStuff keeps something for: an edit, or versions prepared for sharing. */
  keptFor: () => Iterable<string>;
  language: () => Language;
  /** Brings RecordStuff forward before a dialog. */
  focus: () => void;
  pickFolder: (options: OpenDialogOptions) => Promise<{ canceled: boolean; filePaths: string[] }>;
  ask: (options: MessageBoxOptions) => Promise<{ response: number }>;
  log: (message: string) => void;
  /** Tests pass a fake. */
  watch?: FolderWatchDeps["watch"];
}

export class FolderUpkeep {
  private readonly folderWatch: FolderWatch;
  private afterListing: ReturnType<typeof setTimeout> | undefined;
  /** The output folder being left, when its recordings' edits are to go with the change (plan 100). */
  private leaving: string | undefined;

  constructor(private readonly deps: FolderUpkeepDeps) {
    this.folderWatch = new FolderWatch({ dir: deps.outputDir, changed: () => this.check(), log: deps.log, ...(deps.watch ? { watch: deps.watch } : {}) });
  }

  /** Follows the output folder from now on; again, a folder that was away or lost to an error is followed once it is back. */
  follow(): void {
    this.folderWatch.start();
  }

  /** The window listed the folder: a check soon, once. */
  listed(): void {
    clearTimeout(this.afterListing);
    this.afterListing = setTimeout(() => { this.afterListing = undefined; this.check(); }, AFTER_LISTING_MS);
  }

  /**
   * Asks for the next output folder. What leaving the present one does to its recordings' edits and prepared videos is
   * said before it happens, when it holds any; its edits are kept unless the person asks for them to go. Undefined when
   * nothing was chosen.
   */
  async chooseFolder(): Promise<string | undefined> {
    this.leaving = undefined;
    this.deps.focus();
    const result = await this.deps.pickFolder({
      title: translate("Choose an output folder", this.deps.language()),
      defaultPath: this.deps.outputDir(), properties: ["openDirectory", "createDirectory"],
    });
    const folder = result.canceled ? undefined : result.filePaths[0];
    if (!folder || isSameFolder(folder, this.deps.outputDir())) return folder;
    const old = this.deps.outputDir();
    if (![...this.deps.keptFor()].some((source) => inOutputFolder(old, source))) return folder;
    const language = this.deps.language();
    const { response } = await this.deps.ask({
      type: "question",
      message: translate("Change the output folder?", language),
      detail: [
        translate("Recordings in the current folder will no longer appear in the Recordings tab. The files themselves are not changed.", language),
        translate("Videos prepared for dragging out will be removed; they are made again when needed. Copies you saved and files you dragged out are not affected.", language),
        translate("Edits are kept, and apply again if you switch back to this folder. You can remove them in General → Kept edits.", language),
      ].join("\n\n"),
      buttons: [translate("Change Folder", language), translate("Change and Remove Old Edits", language), translate("Cancel", language)],
      defaultId: 0, cancelId: 2,
    });
    if (response === 2) return undefined;
    this.leaving = response === 1 ? old : undefined;
    return folder;
  }

  /** The chosen folder is the output folder now: the old one's edits go only if that was asked for as it was left. */
  folderChanged(): void {
    this.follow();
    const leaving = this.leaving;
    this.leaving = undefined;
    void (leaving ? this.deps.housekeeping.removeIn(leaving) : Promise.resolve()).then(() => this.deps.housekeeping.run());
  }

  private check(): void {
    this.follow();
    void this.deps.housekeeping.run();
  }
}
