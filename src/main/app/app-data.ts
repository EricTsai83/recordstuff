import path from "node:path";
import { APP_NAME } from "../lib/app-name";

/**
 * Where RecordStuff keeps its own data: the one answer for the App that writes there and for local data cleanup, which
 * works the folders out itself instead of being told them (data-cleanup.ts).
 */
export interface AppDataRoots {
  userData: string;
  logs: string;
  sessionData: string;
  /** The versions prepared for sharing (plan 100), in the system's caches folder. */
  versions: string;
}

type AppPathName = "userData" | "logs" | "sessionData" | "home";

export function appDataRoots(getPath: (name: AppPathName) => string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): AppDataRoots {
  const localAppData = env["LOCALAPPDATA"];
  return {
    userData: getPath("userData"), logs: getPath("logs"), sessionData: getPath("sessionData"),
    versions: platform === "win32" && localAppData
      ? path.join(localAppData, APP_NAME, "Cache", "Versions")
      : path.join(getPath("home"), "Library", "Caches", APP_NAME, "Versions"),
  };
}
