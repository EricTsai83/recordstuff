/**
 * A packaged App takes no command-line arguments, and refuses to start with any (2026-12-08). The App holds the
 * screen, microphone and camera permissions, and Chromium's switches can hand them to another program:
 * `--remote-debugging-port` and `--remote-debugging-pipe` open a debugger, and `--gpu-launcher` runs any program as
 * the App's child. Electron's fuses (electron-builder.yml) close the Node inspector and `NODE_OPTIONS` but none of these,
 * and a list of bad switches would miss the next one, so none is accepted: the App, its relaunch and its login item
 * pass none (a packaged relaunch passes none explicitly), and on Windows Chromium also reads switches that start with `/`. Development runs keep every switch.
 * electron-builder's NSIS installer starts the App with `--updated` only when it was itself run that way, as an
 * auto-updater would; RecordStuff has none, and one added later must start it without that marker.
 */

/** Whether this is a packaged App: Electron's own answer, or its code loaded from the bundle's `app.asar`. */
export function packagedApp(isPackaged: boolean, appPath: string, resourcesPath: string, join: (...parts: string[]) => string): boolean {
  return isPackaged || appPath === join(resourcesPath, "app.asar");
}

/**
 * The first argument a packaged App was started with, which it refuses; none for a development run. The system's own
 * launches pass through: macOS may add `-psn_<n>_<n>` when it opens a downloaded App the first time, and Windows starts
 * the App with `-Embedding` alone when a notification left in Action Center is clicked after the App quit.
 */
export function refusedLaunchArgument(packaged: boolean, args: readonly string[], platform: NodeJS.Platform): string | undefined {
  if (!packaged) return undefined;
  if (platform === "win32" && args.length === 1 && /^[-/]embedding$/i.test(args[0]!)) return undefined;
  return args.find((arg) => !(platform === "darwin" && /^-psn_\d+_\d+$/.test(arg)));
}
