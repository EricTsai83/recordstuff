/**
 * What every desktop runner needs to know about the machine it drives: where
 * the app keeps its log and settings, which inherited variables must not
 * reach a child Electron, and how to rewrite settings.json so the app sees
 * either the old or the new file.
 */
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { CAPTURE_KEYS } from "./capture-engine.mts";

/** `~/Library/Logs/recordstuff/recordstuff.log`: the app's log (docs/system-design/desktop.md#logs). */
export const APP_LOG_PATH = path.join(os.homedir(), "Library/Logs/recordstuff/recordstuff.log");
/** `~/Library/Application Support/recordstuff/settings.json`: the app's preferences. */
export const APP_SETTINGS_PATH = path.join(os.homedir(), "Library/Application Support/recordstuff/settings.json");

/**
 * Variables an outer tool may have set that would change what a launched
 * Electron does: run as plain Node, load a dev server, or record on its own.
 */
export const INHERITED_ELECTRON_KEYS = ["ELECTRON_RUN_AS_NODE", "ELECTRON_RENDERER_URL", "RECORDSTUFF_AUTORECORD", "NODE_OPTIONS"] as const;

/**
 * A runner's own arguments. `pnpm <script> -- --flag` forwards the separator itself, so a leading `--` is dropped;
 * the arguments after it are the runner's, whatever they look like.
 */
export function runnerArgs(argv: readonly string[] = process.argv): string[] {
  const args = argv.slice(2);
  return args[0] === "--" ? args.slice(1) : args;
}

/**
 * A copy of `process.env` without the inherited Electron variables and the app's capture switches (capture-engine.mts),
 * which a runner sets itself when it means to.
 */
export function scrubbedEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of [...INHERITED_ELECTRON_KEYS, ...CAPTURE_KEYS]) delete env[key];
  return env;
}

/** The current settings, or undefined when the app has never written them. */
export function readAppSettings(file: string = APP_SETTINGS_PATH): Record<string, unknown> | undefined {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file}: settings must be a JSON object`);
  return value as Record<string, unknown>;
}

/**
 * Replaces settings.json through a temporary name and a rename, as the app
 * itself does, so a concurrent reader sees the old or the new file, never a
 * partial one. Callers make sure the app is not running.
 */
export function writeAppSettings(settings: Record<string, unknown>, file: string = APP_SETTINGS_PATH): void {
  const temporary = `${file}.${randomUUID()}.runner-tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * The settings a round that seeded `keys` leaves behind: each seeded key as `original` had it, everything the app saved
 * meanwhile kept. A version 5 file the app rewrote as version 6 during the round (plan 103) keeps its display as the
 * `source` version 6 reads, the obsolete `display` going with it; otherwise the user's display would quietly become the
 * primary.
 */
export function restoredSettings(original: Record<string, unknown>, current: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const next = { ...current };
  for (const key of keys) {
    if (key in original) next[key] = original[key]; else delete next[key];
  }
  if (keys.includes("source") && next["version"] === 6 && !("source" in original)) {
    next["source"] = original["display"] ?? { kind: "primary" };
    delete next["display"];
  }
  return next;
}
