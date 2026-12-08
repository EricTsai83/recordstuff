/**
 * The entry point's first import (src/main/index.ts; launch-arguments.test.ts keeps it first), so its check runs before
 * the rest of main; only the shared chunks the bundler loads ahead of it come first, and they define functions. A packaged App started with an argument exits here (launch-arguments.ts). Only stderr is
 * written, since local data cleanup may still own the logs. Electron's own native start-up comes before this and is
 * outside it.
 */
import path from "node:path";
import { app } from "electron";
import { packagedApp, refusedLaunchArgument } from "./launch-arguments";

/** Whether this is a packaged App, for every path in main a packaged App must never take: one answer, renaming the executable included. */
export const packaged = packagedApp(app.isPackaged, app.getAppPath(), process.resourcesPath, path.join);

const refused = refusedLaunchArgument(packaged, process.argv.slice(1), process.platform);
if (refused !== undefined) {
  console.error(`start: refused the argument ${JSON.stringify(refused)}: a packaged App takes none; exiting`);
  app.exit(1);
}
