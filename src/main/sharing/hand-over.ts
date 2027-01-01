/**
 * What leaves RecordStuff by the person's own hand: a recording dragged out of the Recordings tab, and Share…'s versions
 * dragged, copied or saved. `Sharing` prepares the versions and `give.ts` writes the copies; this is the system's side
 * of it: the drag, the pasteboard and the folder chooser.
 */
import { app, clipboard, ClipboardItem, dialog, nativeImage, type NativeImage, type WebContents } from "electron";
import { pathToFileURL } from "node:url";
import { translate, type Language } from "../../shared/i18n";
import type { ShareChoice } from "../../shared/settings-panel";
import type { RecordingsLibrary } from "../library/recordings-library";
import { clipboardFiles, copiedFiles, filesPropertyList, saveInto } from "./give";
import type { Sharing } from "./sharing";

export interface HandOverDeps {
  library: Pick<RecordingsLibrary, "find" | "madeThumbnail">;
  sharing: Pick<Sharing, "handOut" | "whenReady" | "openShare">;
  /** The version cache's folder, where what the pasteboard names is kept (`clipboardFiles`). */
  cacheRoot: string;
  language: () => Language;
  /** Brings RecordStuff forward before its folder chooser opens. */
  focus: () => void;
  log: (message: string) => void;
}

type NotGiven<Why extends string> = { problem: Why };

export class HandOver {
  constructor(private readonly deps: HandOverDeps) {}

  /**
   * Plan 100: the drag gives the Video, what the card plays, and ⌥-drag the Original. A Video not ready yet is
   * prepared and the drag does not start (D1). Electron offers a drop outside the app a copy only, so a drop into a
   * Finder window on the same volume never moves the recording (drag_util_mac.mm).
   */
  async drag(contents: WebContents, id: string, original: boolean): Promise<boolean | NotGiven<"preparing" | "failed">> {
    const file = this.deps.library.find(id);
    if (!file) return false;
    let given: Awaited<ReturnType<Sharing["handOut"]>>;
    try {
      given = await this.deps.sharing.handOut(file.path, original ? "original" : "video");
    } catch (cause) {
      this.deps.log(`versions: no ${original ? "original" : "video"} of ${file.path} to drag: ${String(cause)}`);
      return { problem: "failed" };
    }
    if (!("file" in given)) return { problem: "preparing" in given ? "preparing" : "failed" };
    const icon = this.thumbnail(file) ?? await app.getFileIcon(file.path, { size: "normal" });
    contents.startDrag({ file: given.file, icon });
    return true;
  }

  /** Share… (plan 100 step 3): its versions prepared as it opens, dragged together, copied as files or saved. */
  async share(contents: WebContents, id: string, choice: ShareChoice): Promise<true | NotGiven<"preparing" | "failed" | "cancelled">> {
    const { library, sharing, log } = this.deps;
    const file = library.find(id);
    if (!file) return { problem: "failed" };
    const kinds = choice.kinds ?? ["video"];
    try {
      switch (choice.action) {
        case "open":
          await sharing.openShare(file.path);
          return true;
        case "drag": {
          // A drag needs its files now: every one ready, or none is dragged and the panel shows what is not.
          const given = await Promise.all(kinds.map((kind) => sharing.handOut(file.path, kind)));
          const files = given.flatMap((entry) => ("file" in entry ? [entry.file] : []));
          if (files.length !== kinds.length) return { problem: given.some((entry) => "failed" in entry) ? "failed" : "preparing" };
          const icon = this.thumbnail(file) ?? await app.getFileIcon(files[0]!, { size: "normal" });
          contents.startDrag({ file: files[0]!, files, icon });
          return true;
        }
        case "copy": {
          // Waits for what is still being prepared, then gives files (Sources as their files, D7), as Finder's ⌘C.
          if (process.platform !== "darwin") return { problem: "failed" };
          const handed = await Promise.all(kinds.map((kind) => sharing.whenReady(file.path, kind)));
          // Clones of their own, never the cache's links, which Finder's ⌘V would move away (plan 100 step 5).
          const files = await clipboardFiles(this.deps.cacheRoot, (await Promise.all(handed.map(copiedFiles))).flat());
          // The pasteboard's own file types, as Finder's ⌘C writes them: the list of paths, and the first as a file URL.
          const raw = (format: string): string => `electron application/osclipboard;format="${format}"`;
          await clipboard.write([new ClipboardItem({
            [raw("NSFilenamesPboardType")]: new Blob([filesPropertyList(files)]),
            [raw("public.file-url")]: new Blob([pathToFileURL(files[0]!).href]),
          })]);
          log(`versions: copied ${files.length} file(s) of ${file.path}`);
          return true;
        }
        case "save": {
          this.deps.focus();
          const language = this.deps.language();
          // The chooser's button says what it does, not macOS's Open (plan 100 step 6).
          const chosen = await dialog.showOpenDialog({ title: translate("Choose where to save", language), buttonLabel: translate("Save Here", language), properties: ["openDirectory", "createDirectory"] });
          const folder = chosen.canceled ? undefined : chosen.filePaths[0];
          if (!folder) return { problem: "cancelled" };
          const handed = await Promise.all(kinds.map((kind) => sharing.whenReady(file.path, kind)));
          const written = await saveInto(folder, handed);
          log(`versions: saved ${written.join(", ")}`);
          return true;
        }
      }
    } catch (cause) {
      log(`versions: ${choice.action} of ${kinds.join("+")} of ${file.path} failed: ${String(cause)}`);
      return { problem: "failed" };
    }
  }

  /**
   * The image a drag carries, which macOS refuses to go without: the recording's thumbnail if one is made, else the
   * caller takes the file's own icon. Never one made now, and nothing to wait for: the drag must start while the pointer
   * is still down.
   */
  private thumbnail(file: Parameters<RecordingsLibrary["madeThumbnail"]>[0]): NativeImage | undefined {
    const jpeg = this.deps.library.madeThumbnail(file);
    return jpeg && nativeImage.createFromBuffer(jpeg).resize({ width: 160 });
  }
}
