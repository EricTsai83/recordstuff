/**
 * The entry point's first import (src/main/index.ts; launch-arguments.test.ts keeps it first), so its check runs before
 * the rest of main; only the shared chunks the bundler loads ahead of it come first, and they define functions. A packaged App started with an argument exits here (launch-arguments.ts). Only stderr is
 * written, since local data cleanup may still own the logs. Electron's own native start-up comes before this and is
 * outside it.
 *
 * The App's own executable started with DATA_CLEANUP_ENV is local data cleanup instead (data-cleanup.ts): it runs here,
 * synchronously, and exits, so nothing else of the App runs and Electron never becomes ready.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app } from "electron";
import { appDataRoots } from "./app-data";
import { DATA_CLEANUP_ENV, DATA_CLEANUP_ROOTS_ENV, cleanupWorker, type CleanupRoots } from "./data-cleanup";
import { packagedApp, refusedLaunchArgument } from "./launch-arguments";

/** Whether this is a packaged App, for every path in main a packaged App must never take: one answer, renaming the executable included. */
export const packaged = packagedApp(app.isPackaged, app.getAppPath(), process.resourcesPath, path.join);

const refused = refusedLaunchArgument(packaged, process.argv.slice(1), process.platform);
if (refused !== undefined) {
  console.error(`start: refused the argument ${JSON.stringify(refused)}: a packaged App takes none; exiting`);
  app.exit(1);
} else if (process.env[DATA_CLEANUP_ENV] === "1") {
  let code = 1;
  // Answered on stdout, never in a dialog: nobody would see one, and the quitting App waits for the answer.
  try { code = cleanUpAppData(); }
  catch (error) { try { fs.writeSync(1, `error ${String(error).replace(/\s+/g, " ")}\n`); } catch { /* the parent has gone */ } }
  process.exit(code);
}

/**
 * Clear the App's data, worked out here (a development run's are given by its parent, which a test host may have moved);
 * Chromium's profile, logs and crash dumps from here on go to a folder of its own, removed after.
 */
function cleanUpAppData(): number {
  // The bundle declares no LSUIElement (index.ts hides the Dock icon as the App launches), and this never launches.
  if (process.platform === "darwin") app.dock?.hide();
  const given = packaged ? undefined : process.env[DATA_CLEANUP_ROOTS_ENV];
  const own = given ? undefined : appDataRoots(name => app.getPath(name), process.platform, process.env);
  const roots: CleanupRoots = given ? JSON.parse(given) as CleanupRoots
    : { userData: own!.userData, logs: own!.logs, sessionData: own!.sessionData, caches: [own!.versions] };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "recordstuff-cleanup-"));
  try {
    for (const name of ["userData", "sessionData", "crashDumps"] as const) app.setPath(name, scratch);
    app.setAppLogsPath(scratch);
    return cleanupWorker(roots);
  } finally {
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* a temporary folder left behind, the cleanup done */ }
  }
}
