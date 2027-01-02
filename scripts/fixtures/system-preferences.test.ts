import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const sources = (folder: string): string[] => fs.readdirSync(path.join(root, folder), { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
  .map((file) => path.join(folder, file));
const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8");

/** What the app calls on Electron's `systemPreferences`. */
const called = [...new Set(sources("src/main").flatMap((file) => [...read(file).matchAll(/\bsystemPreferences\.(\w+)\(/g)].map((match) => match[1]!)))].sort();
/** The fixtures that run the built app with a `systemPreferences` of their own. */
const standIns = sources("scripts/fixtures").flatMap((file) => {
  const body = /\bsystemPreferences: \{(.*)\},?$/m.exec(read(file))?.[1];
  return body === undefined ? [] : [{ file, body }];
});

// These fixtures run only in desktop rounds, so a call one does not answer went unseen until a round stopped on it (#141).
describe("the fixtures' systemPreferences", () => {
  it("finds the app's calls and the fixtures", () => {
    expect(called).toContain("getMediaAccessStatus");
    expect(standIns.map(({ file }) => path.basename(file)).sort()).toEqual(["shortcut-failure.ts", "shortcut-layout.ts"]);
  });

  it.each(standIns)("$file answers every call the app makes", ({ body }) => {
    expect(called.filter((name) => !new RegExp(`\\b${name}:`).test(body))).toEqual([]);
  });
});
