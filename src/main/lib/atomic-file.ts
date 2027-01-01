/**
 * Whole-file replacement for small metadata files: settings, window size,
 * failure history and the recording sessions' interruption sentinels. A reader sees either the previous or the new content, also
 * after a crash or power loss: the content goes to `<file>.tmp`, is flushed to
 * disk, and only then renamed over `file`. Without the flush a rename can
 * reach the disk before the data and leave an empty file behind.
 *
 * A failed attempt removes its temporary file and leaves `file` untouched.
 * Callers serialize writes to one file; the fixed temporary name means an
 * interrupted attempt is overwritten by the next one instead of accumulating.
 */
import fs from "node:fs";
import path from "node:path";
// With its extension: Node runs the verification scripts that import this file as it is.
import { retryWhileHeldOpen } from "./held-open.ts";

export interface AtomicWriteOptions {
  /** Permission bits for a newly created file. */
  mode?: number;
  /**
   * Also flush the folder after the rename, so the new name itself survives a power loss (plan 085's edit records).
   * Windows has no folder handle to flush; NTFS journals the rename.
   */
  syncDirectory?: boolean;
  /**
   * On Windows, try the rename again for about a second while another program (a virus scan, the search indexer) holds
   * `file` open. Only for a caller whose writes to `file` run in a queue: another write meanwhile would replace the
   * temporary file this one is waiting to publish.
   */
  retryHeldOpen?: boolean;
}

/** Ordered chunks are encoded about 1 MiB per write, so a large file never needs one long main-thread encode. */
export async function writeFileAtomic(file: string, content: string | readonly string[], options: AtomicWriteOptions = {}): Promise<void> {
  const temporary = `${file}.tmp`;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const handle = await fs.promises.open(temporary, "w", options.mode);
  let open = true;
  try {
    // A FileHandle writeFile continues from the current position.
    let batch = "";
    for (const chunk of typeof content === "string" ? [content] : content) {
      batch += chunk;
      if (batch.length >= 1 << 20) { await handle.writeFile(batch, "utf8"); batch = ""; }
    }
    if (batch || typeof content === "string") await handle.writeFile(batch, "utf8");
    await handle.sync();
    open = false;
    await handle.close();
    const publish = (): Promise<void> => fs.promises.rename(temporary, file);
    await (options.retryHeldOpen ? retryWhileHeldOpen(publish) : publish());
    if (options.syncDirectory && process.platform !== "win32") await syncFolder(path.dirname(file));
  } catch (error) {
    if (open) await handle.close().catch(() => undefined);
    await fs.promises.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/** Flushes a folder's entries (a rename or unlink in it) to disk. */
export async function syncFolder(dir: string): Promise<void> {
  const folder = await fs.promises.open(dir, "r");
  try { await folder.sync(); } finally { await folder.close(); }
}

/** For synchronous callers; today only the verification scripts, since the app's own writes all use `writeFileAtomic`. */
export function writeFileAtomicSync(file: string, content: string, options: AtomicWriteOptions = {}): void {
  const temporary = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd: number | undefined = fs.openSync(temporary, "w", options.mode);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, file);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* Keep the original error. */ }
    }
    try { fs.unlinkSync(temporary); } catch { /* Never created. */ }
    throw error;
  }
}
