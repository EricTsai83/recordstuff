import fs from "node:fs/promises";
import { errnoCode } from "./errors";

// Lowercasing alone misses case pairs such as Greek final sigma. This is only a first filter.
const names = new Intl.Collator("en", { sensitivity: "accent" });

/**
 * The library and the edits it prepares must agree on which occupied names are safe to rename over.
 * Only a missing entry is free. An error inspecting the destination must stop the move.
 */
export async function moveTarget(from: string, to: string): Promise<"free" | "case-only" | "taken"> {
  let target;
  try {
    target = await fs.lstat(to, { bigint: true });
  } catch (cause) {
    const code = errnoCode(cause);
    if (code === "ENOENT") return "free";
    // Preparing an edit under a category name already occupied by a regular file.
    if (code === "ENOTDIR") return "taken";
    throw cause;
  }
  if (target.isSymbolicLink() || names.compare(from, to) !== 0) return "taken";

  // Adjacent file IDs above 2^53 can round to the same Number. Even exact IDs can match for two hard
  // links, so also require the file system to resolve both spellings to the same directory entry.
  const source = await fs.lstat(from, { bigint: true });
  if (source.ino !== target.ino || source.dev !== target.dev) return "taken";
  const [original, requested] = await Promise.all([fs.realpath(from), fs.realpath(to)]);
  return original === requested ? "case-only" : "taken";
}
