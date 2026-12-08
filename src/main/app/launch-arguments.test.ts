import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { packagedApp, refusedLaunchArgument } from "./launch-arguments";

it("refuses every argument a packaged App is started with, and none for a development run", () => {
  const cases: Array<[string[], string | undefined]> = [
    [[], undefined],
    [[""], ""],
    [["--remote-debugging-port=9222"], "--remote-debugging-port=9222"],
    [["--remote-debugging-pipe"], "--remote-debugging-pipe"],
    [["--gpu-launcher=/tmp/x"], "--gpu-launcher=/tmp/x"],
    [["--renderer-cmd-prefix=/tmp/x"], "--renderer-cmd-prefix=/tmp/x"],
    // Chromium on Windows reads `/switch` as a switch too.
    [["/gpu-launcher=C:\\x.exe"], "/gpu-launcher=C:\\x.exe"],
    [["--", "--gpu-launcher=/tmp/x"], "--"],
    [["somefile.mp4"], "somefile.mp4"],
  ];
  for (const platform of ["darwin", "win32"] as const) {
    for (const [args, refused] of cases) expect(refusedLaunchArgument(true, args, platform), `${platform} ${args.join(" ")}`).toBe(refused);
  }
  expect(refusedLaunchArgument(false, ["--remote-debugging-port=0", "--inspect=0"], "darwin")).toBeUndefined();
});

it("lets the system's own launches through, and only those", () => {
  // macOS's first open of a downloaded App.
  expect(refusedLaunchArgument(true, ["-psn_0_12345"], "darwin")).toBeUndefined();
  expect(refusedLaunchArgument(true, ["-psn_0_12345", "--gpu-launcher=/tmp/x"], "darwin")).toBe("--gpu-launcher=/tmp/x");
  expect(refusedLaunchArgument(true, ["-psn_0_12345"], "win32")).toBe("-psn_0_12345");
  // A Windows notification clicked after the App quit starts it with -Embedding alone.
  for (const embedding of ["-Embedding", "/Embedding", "-embedding"]) expect(refusedLaunchArgument(true, [embedding], "win32")).toBeUndefined();
  expect(refusedLaunchArgument(true, ["-Embedding", "--gpu-launcher=x"], "win32")).toBe("-Embedding");
  expect(refusedLaunchArgument(true, ["-Embedding"], "darwin")).toBe("-Embedding");
});

it("counts an App whose code is the bundle's app.asar as packaged, whatever Electron says", () => {
  const resources = path.join("/Applications", "RecordStuff.app", "Contents", "Resources");
  expect(packagedApp(true, "/anything", resources, path.join)).toBe(true);
  // Renamed to look like a development Electron, its code still comes from the bundle.
  expect(packagedApp(false, path.join(resources, "app.asar"), resources, path.join)).toBe(true);
  expect(packagedApp(false, "/Users/dev/recordstuff", "/Users/dev/recordstuff/node_modules/electron/dist/Electron.app/Contents/Resources", path.join)).toBe(false);
});

it("is checked before the rest of main: the guard is the entry point's first import", () => {
  const source = fs.readFileSync(path.join(__dirname, "../index.ts"), "utf8");
  expect(source.match(/^import .*$/m)?.[0]).toBe('import { packaged } from "./app/startup-guard";');
});
