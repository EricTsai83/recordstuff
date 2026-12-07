import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_HOTKEY } from "../../shared/hotkey";
import { DEFAULT_QUALITY } from "../../shared/quality";
import { DEFAULT_CAMERA_LAYOUT, PRIMARY_DISPLAY_KEY } from "../../shared/camera-layout";
import { KEPT_UNUSABLE_NAMES, SettingsStore, parseSettings, defaultSettings, SETTINGS_VERSION } from "./settings";

let dir: string;
let filePath: string;
const logs: string[] = [];
const DEFAULT = "/Users/test/Movies/RecordStuff";

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "recordstuff-settings-"));
  filePath = path.join(dir, "settings.json");
  logs.length = 0;
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const store = () => new SettingsStore({ filePath, defaultOutputDir: DEFAULT, log: (m) => logs.push(m) });

describe("SettingsStore", () => {
  it("uses the default when the file does not exist, silently", () => {
    expect(store().outputDir).toBe(DEFAULT);
    expect(logs).toEqual([]);
  });

  it("falls back and logs on broken JSON", async () => {
    await fs.writeFile(filePath, "{ not json");
    expect(store().outputDir).toBe(DEFAULT);
    expect(logs).toHaveLength(1);
  });

  it("falls back on an unknown version", async () => {
    await fs.writeFile(filePath, JSON.stringify({ version: SETTINGS_VERSION + 1, outputDir: "/somewhere" }));
    expect(store().outputDir).toBe(DEFAULT);
    expect(logs).toHaveLength(1);
  });

  it("keeps an unusable file aside instead of replacing it with defaults", async () => {
    const broken = "{ not valid JSON";
    await fs.writeFile(filePath, broken);
    const first = store();
    // An automatic write, like the launch update check's attempt stamp.
    await first.setUpdates({ lastAttempt: 1 });
    expect(await fs.readFile(`${filePath}.unreadable`, "utf8")).toBe(broken);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ version: SETTINGS_VERSION, outputDir: DEFAULT });
    expect(logs).toContainEqual(expect.stringContaining("kept the unusable file"));
    // Only the first write moves it; a later one keeps the file it wrote.
    await first.setNotifications(false);
    expect(await fs.readFile(`${filePath}.unreadable`, "utf8")).toBe(broken);
  });

  it("never overwrites a newer schema on startup or an explicit preference change", async () => {
    const newer = JSON.stringify({ version: SETTINGS_VERSION + 1, outputDir: "/somewhere", future: true });
    await fs.writeFile(filePath, newer);
    const first = store();
    await first.resetOlderFormat();
    await expect(first.setUpdates({ lastAttempt: 1 })).rejects.toThrow(/newer app version/);
    await expect(first.setOutputDir("/elsewhere")).rejects.toThrow(/newer app version/);
    expect(await fs.readFile(filePath, "utf8")).toBe(newer);
    expect(await fs.readdir(dir)).toEqual(["settings.json"]);
  });

  // Version 4 joined them when version 6 came (the maintainer's decision, 2026-11-30): only the format before the current one is read.
  it.each([1, 2, 3, 4])("resets v%i at startup, keeps the original, and does not repeat after restart", async version => {
    const original = JSON.stringify({ version, outputDir: "/old-recordings", quality: DEFAULT_QUALITY });
    await fs.writeFile(filePath, original);
    const first = store();
    await first.resetOlderFormat();
    // Every preference reset, the first-launch guide kept closed: the file belongs to an existing user (2026-10-26).
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({ ...defaultSettings(DEFAULT), onboardingDone: true, openAtLoginDefaulted: true });
    expect(await fs.readFile(`${filePath}.reset-backup`, "utf8")).toBe(original);
    await first.setOutputDir("/new-choice");
    await first.setLanguage("zh-TW");
    const restarted = store();
    await first.resetOlderFormat(); await restarted.resetOlderFormat();
    expect(restarted.outputDir).toBe("/new-choice");
    expect(restarted.language).toBe("zh-TW");
    expect(await fs.readdir(dir)).toEqual(["settings.json", "settings.json.reset-backup"]);
  });

  it("a failed startup reset retains old data and can retry without overwriting previous backups", async () => {
    const original = JSON.stringify({ version: 1, outputDir: "/old-recordings" });
    await fs.writeFile(filePath, original);
    await fs.writeFile(`${filePath}.reset-backup`, "previous backup");
    await fs.mkdir(`${filePath}.tmp`);
    const first = store();
    await expect(first.resetOlderFormat()).rejects.toThrow();
    expect(await fs.readFile(filePath, "utf8")).toBe(original);
    await fs.rm(`${filePath}.tmp`, { recursive: true });
    await first.resetOlderFormat();
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).version).toBe(SETTINGS_VERSION);
    expect(await fs.readFile(`${filePath}.reset-backup`, "utf8")).toBe("previous backup");
    expect(await fs.readFile(`${filePath}.reset-backup.1`, "utf8")).toBe(original);
    await expect(fs.access(`${filePath}.reset-backup.2`)).rejects.toThrow();
  });

  it("startup reset leaves absent and corrupt settings untouched", async () => {
    await store().resetOlderFormat();
    expect(await fs.readdir(dir)).toEqual([]);
    await fs.writeFile(filePath, "{ broken");
    await store().resetOlderFormat();
    expect(await fs.readFile(filePath, "utf8")).toBe("{ broken");
  });

  it("does not move a missing or valid file aside", async () => {
    await store().setNotifications(false);
    await store().setNotifications(true);
    await expect(fs.access(`${filePath}.unreadable`)).rejects.toThrow();
  });

  it("never replaces a copy an earlier unusable load kept", async () => {
    await fs.writeFile(`${filePath}.unreadable`, "first");
    await fs.mkdir(`${filePath}.unreadable.1`);
    await fs.writeFile(filePath, "second");
    await store().setNotifications(false);
    expect(await fs.readFile(`${filePath}.unreadable`, "utf8")).toBe("first");
    expect(await fs.readFile(`${filePath}.unreadable.2`, "utf8")).toBe("second");
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ version: SETTINGS_VERSION, notifications: false });
  });

  it("gives up keeping the unusable file once every name is taken, rejecting the save and keeping the file", async () => {
    for (let index = 0; index < KEPT_UNUSABLE_NAMES; index++) await fs.writeFile(`${filePath}.unreadable${index ? `.${index}` : ""}`, "older");
    await fs.writeFile(filePath, "{ not json");
    const first = store();
    await expect(first.setNotifications(false)).rejects.toThrow(/is taken/);
    expect(await fs.readFile(filePath, "utf8")).toBe("{ not json");
    await expect(fs.access(`${filePath}.unreadable.${KEPT_UNUSABLE_NAMES}`)).rejects.toThrow();
  });

  // chmod cannot make a directory unwritable to its owner on Windows.
  it.skipIf(process.platform === "win32")("rejects the save and keeps the unusable file when it cannot be kept", async () => {
    await fs.writeFile(filePath, "{ not json");
    const first = store();
    await fs.chmod(dir, 0o500);
    try {
      await expect(first.setNotifications(false)).rejects.toThrow();
    } finally {
      await fs.chmod(dir, 0o700);
    }
    expect(await fs.readFile(filePath, "utf8")).toBe("{ not json");
    await expect(fs.access(`${filePath}.unreadable`)).rejects.toThrow();
    expect(first.notifications).toBe(true);
  });

  it("falls back on a wrong field type or relative path", async () => {
    await fs.writeFile(filePath, JSON.stringify({ version: 1, outputDir: 42 }));
    expect(store().outputDir).toBe(DEFAULT);
    await fs.writeFile(filePath, JSON.stringify({ version: 1, outputDir: "relative/dir" }));
    expect(store().outputDir).toBe(DEFAULT);
  });

  it("round-trips outputDir and persists across instances", async () => {
    const first = store();
    await first.setOutputDir("/Volumes/External/Recordings");
    expect(first.outputDir).toBe("/Volumes/External/Recordings");
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      version: SETTINGS_VERSION,
      language: "en", appearance: "system",
      outputDir: "/Volumes/External/Recordings",
      quality: DEFAULT_QUALITY,
      hotkey: DEFAULT_HOTKEY,
      updates: { enabled: true, lastAttempt: 0 },
      notifications: true,
      source: { kind: "primary" },
      otherAppsAudio: false,
      hideMenuBar: false, hideDock: false, hideDesktop: false, editableRecording: false, studioOnStart: false, raiseWindow: false, returnToDefaultScreen: true, countdown: 3, countdownSound: true, systemAudio: true, microphone: true, audioVolume: { system: 100, microphone: 100 }, camera: true, cameraLayout: DEFAULT_CAMERA_LAYOUT, studioPreview: { rate: "power", view: "composed" }, trayClick: "menu", fileNameTemplate: "{date} {time}", libraryLayout: "grid", libraryPreviewSound: false, libraryFavorites: [], onboardingDone: false, openAtLoginDefaulted: false,
    });
    expect(store().outputDir).toBe("/Volumes/External/Recordings");
    await expect(fs.stat(`${filePath}.tmp`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("defaults notifications to on for a file written before the field existed", async () => {
    await fs.writeFile(filePath, JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY }));
    expect(store().notifications).toBe(true);
    // A missing switch is not a broken file: nothing to warn about.
    expect(logs).toEqual([]);
  });

  it("round-trips the notification switch and ignores a non-boolean value", async () => {
    const first = store();
    await first.setNotifications(false);
    expect(first.notifications).toBe(false);
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).notifications).toBe(false);
    expect(store().notifications).toBe(false);
    await fs.writeFile(filePath, JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, notifications: "off" }));
    expect(store().notifications).toBe(true);
  });

  it("round-trips each input's volume and falls back to 100% on a value outside the faders' range (plan 075, D21)", async () => {
    const first = store();
    await first.setAudioVolume("microphone", 250);
    await first.setAudioVolume("system", 0);
    expect(first.audioVolume).toEqual({ system: 0, microphone: 250 });
    expect(store().audioVolume).toEqual({ system: 0, microphone: 250 });
    await expect(first.setAudioVolume("system", 601)).rejects.toThrow();
    await expect(first.setAudioVolume("microphone", 1.5)).rejects.toThrow();
    expect(first.audioVolume).toEqual({ system: 0, microphone: 250 });
    await fs.writeFile(filePath, JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, audioVolume: { system: 700, microphone: 0 } }));
    expect(store().audioVolume).toEqual({ system: 100, microphone: 100 });
  });

  it("takes volumes saved in whole dB before 2026-10-21 as the nearest step in percent, and saves them so (D21)", async () => {
    await fs.writeFile(filePath, JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, audioGain: { system: -6, microphone: 12 } }));
    const kept = store();
    expect(kept.audioVolume, "−6 dB is half, +12 dB about four times").toEqual({ system: 50, microphone: 400 });
    await fs.writeFile(filePath, JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, audioGain: { system: -60, microphone: 0 } }));
    const silent = store();
    expect(silent.audioVolume, "the old fader's bottom was silence").toEqual({ system: 0, microphone: 100 });
    await silent.setAudioVolume("system", 5);
    const saved = JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
    expect(saved["audioVolume"]).toEqual({ system: 5, microphone: 100 });
    expect(saved["audioGain"], "the old key is not written again").toBeUndefined();
  });

  it("creates the parent directory on first write", async () => {
    const nested = path.join(dir, "a", "b", "settings.json");
    const s = new SettingsStore({ filePath: nested, defaultOutputDir: DEFAULT });
    await s.setOutputDir("/tmp/x");
    expect(JSON.parse(await fs.readFile(nested, "utf8")).outputDir).toBe("/tmp/x");
  });

  it("a leftover tmp file from a crashed write is ignored and then overwritten", async () => {
    await fs.writeFile(filePath, JSON.stringify({ ...defaultSettings("/good") }));
    await fs.writeFile(`${filePath}.tmp`, '{"version":1,"outputDir":"/half');
    const s = store();
    expect(s.outputDir).toBe("/good");
    await s.setOutputDir("/new");
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).outputDir).toBe("/new");
    await expect(fs.stat(`${filePath}.tmp`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unsupported notification and update values without touching the file", async () => {
    const s = store();
    await expect(s.setNotifications("yes" as unknown as boolean)).rejects.toThrow(/notifications/);
    await expect(s.setUpdates({ enabled: 1 as unknown as boolean })).rejects.toThrow(/updates/);
    await expect(s.setUpdates({ lastAttempt: -5 })).rejects.toThrow(/updates/);
    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(s.notifications).toBe(true);
  });

  it("rejects a relative outputDir without touching the file", async () => {
    const s = store();
    await expect(s.setOutputDir("relative")).rejects.toThrow(/absolute/);
    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("quality settings", () => {
  const custom = { videoQuality: "high", resolutionCap: "1080p", frameRate: 60 } as const;

  it("an older file resets every preference, including folder, language and shortcut", async () => {
    await fs.writeFile(filePath, JSON.stringify({ ...defaultSettings("/old"), version: 3,
      language: "zh-TW", quality: custom, countdown: 0, notifications: false,
      hotkey: { enabled: false, accelerator: "CommandOrControl+Shift+R" }, trayClick: "record" }));
    const s = store();
    await s.resetOlderFormat();
    // Every preference reset, the first-launch guide kept closed: the file belongs to an existing user (2026-10-26).
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({ ...defaultSettings(DEFAULT), onboardingDone: true, openAtLoginDefaulted: true });
  });

  it("round-trips a full quality block and persists it in the current format", async () => {
    const first = store();
    await first.setQuality({ videoQuality: "high", resolutionCap: "1080p" });
    await first.setQuality({ frameRate: 60 });
    expect(first.quality).toEqual(custom);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      language: "en", appearance: "system",
      version: SETTINGS_VERSION,
      outputDir: DEFAULT,
      quality: custom,
      hotkey: DEFAULT_HOTKEY,
      updates: { enabled: true, lastAttempt: 0 },
      notifications: true,
      source: { kind: "primary" },
      otherAppsAudio: false,
      hideMenuBar: false, hideDock: false, hideDesktop: false, editableRecording: false, studioOnStart: false, raiseWindow: false, returnToDefaultScreen: true, countdown: 3, countdownSound: true, systemAudio: true, microphone: true, audioVolume: { system: 100, microphone: 100 }, camera: true, cameraLayout: DEFAULT_CAMERA_LAYOUT, studioPreview: { rate: "power", view: "composed" }, trayClick: "menu", fileNameTemplate: "{date} {time}", libraryLayout: "grid", libraryPreviewSound: false, libraryFavorites: [], onboardingDone: false, openAtLoginDefaulted: false,
    });
    const second = store();
    expect(second.quality).toEqual(custom);
    expect(second.outputDir).toBe(DEFAULT);
  });

  it("setOutputDir keeps the quality and setQuality keeps the outputDir", async () => {
    const s = store();
    await s.setQuality({ videoQuality: "economy" });
    await s.setOutputDir("/elsewhere");
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      version: SETTINGS_VERSION,
      language: "en", appearance: "system",
      outputDir: "/elsewhere",
      quality: { ...DEFAULT_QUALITY, videoQuality: "economy" },
      hotkey: DEFAULT_HOTKEY,
      updates: { enabled: true, lastAttempt: 0 },
      notifications: true,
      source: { kind: "primary" },
      otherAppsAudio: false,
      hideMenuBar: false, hideDock: false, hideDesktop: false, editableRecording: false, studioOnStart: false, raiseWindow: false, returnToDefaultScreen: true, countdown: 3, countdownSound: true, systemAudio: true, microphone: true, audioVolume: { system: 100, microphone: 100 }, camera: true, cameraLayout: DEFAULT_CAMERA_LAYOUT, studioPreview: { rate: "power", view: "composed" }, trayClick: "menu", fileNameTemplate: "{date} {time}", libraryLayout: "grid", libraryPreviewSound: false, libraryFavorites: [], onboardingDone: false, openAtLoginDefaulted: false,
    });
  });

  it("an invalid quality block falls back to defaults but keeps the outputDir", async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/kept", quality: { ...custom, frameRate: 24 }, hotkey: DEFAULT_HOTKEY }),
    );
    const s = store();
    expect(s.outputDir).toBe("/kept");
    expect(s.quality).toEqual(DEFAULT_QUALITY);
    expect(logs).toEqual(["settings: quality is missing or has unsupported values: using defaults"]);
    await fs.writeFile(filePath, JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/kept", hotkey: DEFAULT_HOTKEY }));
    expect(store().quality).toEqual(DEFAULT_QUALITY);
  });

  it("rejects an unsupported value without touching the file or the current choice", async () => {
    const s = store();
    await s.setQuality({ videoQuality: "high" });
    await expect(s.setQuality({ frameRate: 24 as unknown as 30 })).rejects.toThrow(/unsupported quality/);
    expect(s.quality).toEqual({ ...DEFAULT_QUALITY, videoQuality: "high" });
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).quality).toEqual({ ...DEFAULT_QUALITY, videoQuality: "high" });
  });

  it("a failed write keeps the previous choice", async () => {
    const s = store();
    await s.setQuality({ videoQuality: "high" });
    // Make the settings path a directory so the rename cannot succeed.
    await fs.rm(filePath);
    await fs.mkdir(filePath);
    await expect(s.setQuality({ videoQuality: "economy" })).rejects.toThrow();
    expect(s.quality).toEqual({ ...DEFAULT_QUALITY, videoQuality: "high" });
  });

  it("overlapping saves are serialized and none of the fields is lost (review F2)", async () => {
    const s = store();
    await Promise.all([
      s.setQuality({ videoQuality: "high" }),
      s.setOutputDir("/picked"),
      s.setQuality({ frameRate: 60 }),
    ]);
    const expected = { ...DEFAULT_QUALITY, videoQuality: "high", frameRate: 60 };
    expect(s.quality).toEqual(expected);
    expect(s.outputDir).toBe("/picked");
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      language: "en", appearance: "system",
      version: SETTINGS_VERSION,
      outputDir: "/picked",
      quality: expected,
      hotkey: DEFAULT_HOTKEY,
      updates: { enabled: true, lastAttempt: 0 },
      notifications: true,
      source: { kind: "primary" },
      otherAppsAudio: false,
      hideMenuBar: false, hideDock: false, hideDesktop: false, editableRecording: false, studioOnStart: false, raiseWindow: false, returnToDefaultScreen: true, countdown: 3, countdownSound: true, systemAudio: true, microphone: true, audioVolume: { system: 100, microphone: 100 }, camera: true, cameraLayout: DEFAULT_CAMERA_LAYOUT, studioPreview: { rate: "power", view: "composed" }, trayClick: "menu", fileNameTemplate: "{date} {time}", libraryLayout: "grid", libraryPreviewSound: false, libraryFavorites: [], onboardingDone: false, openAtLoginDefaulted: false,
    });
    await expect(fs.stat(`${filePath}.tmp`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a failed save does not block later saves", async () => {
    const s = store();
    await fs.mkdir(filePath);
    await expect(s.setQuality({ videoQuality: "economy" })).rejects.toThrow();
    await fs.rmdir(filePath);
    await s.setQuality({ videoQuality: "high" });
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).quality.videoQuality).toBe("high");
  });

  it("ignores unknown extra keys inside quality", () => {
    const parsed = parseSettings(
      JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: { ...custom, extra: 1 }, hotkey: DEFAULT_HOTKEY }),
    );
    expect(parsed?.settings.quality).toEqual(custom);
    expect(parsed?.warnings).toEqual([]);
  });
});

describe("parseSettings", () => {
  it("only accepts the current version with an absolute outputDir", () => {
    for (const version of [1, 2, 3, 4, SETTINGS_VERSION + 1])
      expect(parseSettings(JSON.stringify({ ...defaultSettings("/a"), version }))).toBeUndefined();
    expect(parseSettings(JSON.stringify(defaultSettings("/a")))).toEqual({ settings: defaultSettings("/a"), warnings: [] });
    for (const text of ["null", "[]", JSON.stringify({ version: SETTINGS_VERSION, outputDir: "" })])
      expect(parseSettings(text)).toBeUndefined();
  });
});

describe("language settings", () => {
  it("uses default language and folder for older files", async () => {
    for (const version of [1, 2, 3]) {
      await fs.writeFile(filePath, JSON.stringify({ version, outputDir: "/kept", quality: DEFAULT_QUALITY, language: "zh-TW" }));
      expect(store().language).toBe("en");
      expect(store().outputDir).toBe(DEFAULT);
    }
  });

  it("persists language alongside overlapping quality and folder changes", async () => {
    const s = store();
    await Promise.all([s.setLanguage("zh-TW"), s.setQuality({ videoQuality: "high" }), s.setOutputDir("/new")]);
    const reloaded = store();
    expect(reloaded.language).toBe("zh-TW");
    expect(reloaded.outputDir).toBe("/new");
    expect(reloaded.quality.videoQuality).toBe("high");
    await reloaded.setLanguage("en");
    expect(store().language).toBe("en");
  });

  it("preserves language on failed save, then allows recovery", async () => {
    const s = store();
    await fs.mkdir(filePath);
    await expect(s.setLanguage("zh-TW")).rejects.toThrow();
    expect(s.language).toBe("en");
    await fs.rmdir(filePath);
    await s.setLanguage("zh-TW");
    expect(store().language).toBe("zh-TW");
  });

  it("defaults corrupt language independently and rejects invalid mutations", async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/kept", quality: DEFAULT_QUALITY, language: "fr", hotkey: DEFAULT_HOTKEY }),
    );
    const s = store();
    expect(s.language).toBe("en");
    expect(s.outputDir).toBe("/kept");
    expect(logs).toContain("settings: language is unsupported: using English");
    await expect(s.setLanguage("fr" as "en")).rejects.toThrow("unsupported language");
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).language).toBe("fr");
  });
});

describe("hotkey settings (plan 016)", () => {
  const custom = { enabled: true, accelerator: "CommandOrControl+Shift+R" } as const;

  it("uses the default shortcut for every older format", async () => {
    for (const version of [1, 2, 3]) {
      await fs.writeFile(filePath, JSON.stringify({ ...defaultSettings("/kept"), version, hotkey: custom }));
      expect(store().hotkey).toEqual(DEFAULT_HOTKEY);
    }
  });

  it("round-trips a preset and the disabled state in the current format", async () => {
    const s = store();
    await s.setHotkey(custom);
    expect(s.hotkey).toEqual(custom);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toEqual({
      version: SETTINGS_VERSION,
      language: "en", appearance: "system",
      outputDir: DEFAULT,
      quality: DEFAULT_QUALITY,
      hotkey: custom,
      updates: { enabled: true, lastAttempt: 0 },
      notifications: true,
      source: { kind: "primary" },
      otherAppsAudio: false,
      hideMenuBar: false, hideDock: false, hideDesktop: false, editableRecording: false, studioOnStart: false, raiseWindow: false, returnToDefaultScreen: true, countdown: 3, countdownSound: true, systemAudio: true, microphone: true, audioVolume: { system: 100, microphone: 100 }, camera: true, cameraLayout: DEFAULT_CAMERA_LAYOUT, studioPreview: { rate: "power", view: "composed" }, trayClick: "menu", fileNameTemplate: "{date} {time}", libraryLayout: "grid", libraryPreviewSound: false, libraryFavorites: [], onboardingDone: false, openAtLoginDefaulted: false,
    });
    expect(store().hotkey).toEqual(custom);
    // Disabling remembers the chosen accelerator so re-enabling restores it.
    await s.setHotkey({ ...custom, enabled: false });
    expect(store().hotkey).toEqual({ enabled: false, accelerator: custom.accelerator });
  });

  it("an unknown accelerator or a broken hotkey block falls back to the default and keeps the rest", async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/kept", quality: DEFAULT_QUALITY, hotkey: { enabled: true, accelerator: "F13" } }),
    );
    const s = store();
    expect(s.hotkey).toEqual(DEFAULT_HOTKEY);
    expect(s.outputDir).toBe("/kept");
    expect(logs).toEqual(["settings: hotkey is missing or has unsupported values: using the default shortcut"]);
    // A hand-edited Command+W would take every app's close key; it is not registered.
    await fs.writeFile(filePath, JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/kept", quality: DEFAULT_QUALITY, hotkey: { enabled: true, accelerator: "CommandOrControl+W" } }));
    expect(store().hotkey).toEqual(DEFAULT_HOTKEY);
    await fs.writeFile(filePath, JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/kept", quality: DEFAULT_QUALITY }));
    expect(store().hotkey).toEqual(DEFAULT_HOTKEY);
  });

  it("validates a saved or chosen shortcut against the platform's reserved combinations (plan 064)", async () => {
    const file = (accelerator: string) => JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/kept", quality: DEFAULT_QUALITY, hotkey: { enabled: true, accelerator } });
    expect(parseSettings(file("CommandOrControl+Space"), "darwin")?.settings.hotkey).toEqual(DEFAULT_HOTKEY);
    expect(parseSettings(file("CommandOrControl+Space"), "win32")?.settings.hotkey).toEqual({ enabled: true, accelerator: "CommandOrControl+Space" });
    expect(parseSettings(file("Control+Q"), "darwin")?.settings.hotkey).toEqual({ enabled: true, accelerator: "Control+Q" });
    expect(parseSettings(file("Control+Q"), "win32")?.settings.hotkey).toEqual(DEFAULT_HOTKEY);
    const windows = new SettingsStore({ filePath, defaultOutputDir: DEFAULT, platform: "win32" });
    await expect(windows.setHotkey({ enabled: true, accelerator: "Control+W" })).rejects.toThrow(/unsupported shortcut/);
    await windows.setHotkey({ enabled: true, accelerator: "Shift+CommandOrControl+3" });
    expect(new SettingsStore({ filePath, defaultOutputDir: DEFAULT, platform: "win32" }).hotkey).toEqual({ enabled: true, accelerator: "CommandOrControl+Shift+3" });
    expect(new SettingsStore({ filePath, defaultOutputDir: DEFAULT, platform: "darwin" }).hotkey).toEqual(DEFAULT_HOTKEY);
  });

  it("rejects a non-preset accelerator without touching the file, and keeps the choice on a failed write", async () => {
    const s = store();
    await s.setHotkey(custom);
    await expect(s.setHotkey({ enabled: true, accelerator: "Command+Q" as typeof custom.accelerator })).rejects.toThrow(
      /unsupported shortcut/,
    );
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).hotkey).toEqual(custom);
    await fs.rm(filePath);
    await fs.mkdir(filePath);
    await expect(s.setHotkey({ ...custom, enabled: false })).rejects.toThrow();
    expect(s.hotkey).toEqual(custom);
  });

  it("persists alongside overlapping saves of other fields", async () => {
    const s = store();
    await Promise.all([s.setHotkey({ ...custom, enabled: false }), s.setLanguage("zh-TW"), s.setOutputDir("/new")]);
    const reloaded = store();
    expect(reloaded.hotkey).toEqual({ ...custom, enabled: false });
    expect(reloaded.language).toBe("zh-TW");
    expect(reloaded.outputDir).toBe("/new");
  });
});


describe("update preferences", () => {
  it("defaults missing fields to enabled without a previous attempt", () => {
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a" }))?.settings.updates).toEqual({ enabled: true, lastAttempt: 0 });
  });
  it("serializes concurrent update and language changes and persists across restart", async () => {
    const s = store();
    await Promise.all([s.setUpdates({ enabled: false }), s.setUpdates({ lastAttempt: 123 }), s.setLanguage("zh-TW")]);
    expect(store().updates).toEqual({ enabled: false, lastAttempt: 123 });
    expect(store().language).toBe("zh-TW");
  });
  it("keeps the announced version beside the other update fields and refuses one that was never published", async () => {
    const s = store();
    await s.setUpdates({ lastAttempt: 9 }); await s.setUpdates({ notifiedVersion: "1.2.0" });
    expect(store().updates).toEqual({ enabled: true, lastAttempt: 9, notifiedVersion: "1.2.0" });
    await s.setUpdates({ lastAttempt: 10 });
    expect(store().updates).toEqual({ enabled: true, lastAttempt: 10, notifiedVersion: "1.2.0" });
    for (const notifiedVersion of ["1.3.0-rc.1", "v1.3.0", "", 3 as unknown as string]) {
      await expect(s.setUpdates({ notifiedVersion })).rejects.toThrow(/updates/);
    }
    expect(store().updates.notifiedVersion).toBe("1.2.0");
  });
  it("defaults malformed timestamps and flags", () => {
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", updates: { enabled: "no", lastAttempt: -1 } }))?.settings.updates).toEqual({ enabled: true, lastAttempt: 0 });
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", updates: { enabled: false, lastAttempt: 5 } }))?.settings.updates).toEqual({ enabled: false, lastAttempt: 5 });
    // The update fields are read from `updates` only, never from the top level.
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", enabled: false, lastAttempt: 5 }))?.settings.updates).toEqual({ enabled: true, lastAttempt: 0 });
  });
  it("says in the log when a spoiled switch or update record falls back, like every other field", () => {
    const parsed = parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", notifications: "no", updates: { enabled: "no", lastAttempt: -1 } }));
    expect(parsed?.settings).toMatchObject({ notifications: true, updates: { enabled: true, lastAttempt: 0 } });
    expect(parsed?.warnings).toEqual(expect.arrayContaining([
      "notifications is not a boolean: using on", "updates.enabled is not a boolean: using on", "updates.lastAttempt is invalid: using 0"]));
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", updates: "off" }))?.warnings).toContain("updates is not an object: using defaults");
    const told = parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", updates: { enabled: true, lastAttempt: 5, notifiedVersion: "1.2.0-rc.1" } }));
    expect(told?.settings.updates).toEqual({ enabled: true, lastAttempt: 5 });
    expect(told?.warnings).toContain("updates.notifiedVersion is invalid: announcing the next newer version");
    // A file from before these fields existed is not spoiled: it takes the defaults silently.
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY }))?.warnings).toEqual([]);
  });
});

it("round-trips a canonical custom shortcut and remembers it while Off", async () => {
  const s = store();
  await s.setHotkey({ enabled: true, accelerator: "Shift+Control+F12" });
  expect(store().hotkey).toEqual({ enabled: true, accelerator: "Control+Shift+F12" });
  await s.setHotkey({ ...s.hotkey, enabled: false });
  expect(store().hotkey).toEqual({ enabled: false, accelerator: "Control+Shift+F12" });
});

describe("display preference storage", () => {
  it("round-trips exact and primary selections and preserves them through unrelated saves", async () => {
    const settings = store();
    const display = { kind: "display", id: "999", label: "" } as const;
    await settings.setDisplay(display); await settings.setNotifications(false);
    expect(store().display).toEqual(display);
    await settings.setDisplay({ kind: "primary" }); expect(store().display).toEqual({ kind: "primary" });
  });
  it("defaults a missing source in the current format", () => {
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: DEFAULT }))?.settings.source).toEqual({ kind: "primary" });
  });
  it("warns about invalid data and rejects invalid saves", async () => {
    const result = parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: DEFAULT, source: { kind: "display", id: "-1", label: "bad" } }));
    expect(result?.settings.source).toEqual({ kind: "primary" });
    expect(result?.warnings).toContain("source is invalid: using primary display");
    const settings = store(); await expect(settings.setDisplay({ kind: "display", id: "", label: "" })).rejects.toThrow();
    expect(settings.display).toEqual({ kind: "primary" });
  });
});

describe("recording source (plan 103; a window is chosen per run since issue #53)", () => {
  const chrome = { kind: "window", app: { id: "com.google.Chrome", name: "Google Chrome" }, title: "Spec — Docs" } as const;

  it("reads a window 3.3.0 kept as the primary display, with a warning, and writes the display back (issue #53)", async () => {
    const parsed = parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: DEFAULT, source: chrome }));
    expect(parsed?.settings.source).toEqual({ kind: "primary" });
    expect(parsed?.warnings).toContain("source names a window, which is chosen again each run: using primary display");
    await fs.writeFile(filePath, JSON.stringify({ ...defaultSettings("/old"), source: chrome }));
    const settings = store();
    expect(settings.display).toEqual({ kind: "primary" });
    await settings.setNotifications(false);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ source: { kind: "primary" } });
  });

  it("writes back only the display's own fields", () => {
    const parsed = parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: DEFAULT, source: { kind: "display", id: "2", label: "BenQ", extra: 1 } }));
    expect(parsed?.settings.source).toEqual({ kind: "display", id: "2", label: "BenQ" });
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: DEFAULT, source: { ...chrome, title: 5 } }))?.warnings)
      .toContain("source is invalid: using primary display");
  });

  it.each([[5]])("reads version %i's display as the source, without a warning", (version) => {
    const display = { kind: "display", id: "7", label: "LG" };
    expect(parseSettings(JSON.stringify({ version, outputDir: DEFAULT, quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, display })))
      .toMatchObject({ settings: { version: SETTINGS_VERSION, source: display }, warnings: [] });
    expect(parseSettings(JSON.stringify({ version, outputDir: DEFAULT }))?.settings.source).toEqual({ kind: "primary" });
    expect(parseSettings(JSON.stringify({ version, outputDir: DEFAULT, display: { kind: "display", id: "x", label: "" } }))?.warnings)
      .toContain("display is invalid: using primary display");
  });

  it("ignores a display field in the current version, which keeps only the source", () => {
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: DEFAULT, display: { kind: "display", id: "7", label: "LG" } }))?.settings.source)
      .toEqual({ kind: "primary" });
  });

  it("migrates a version 5 file on disk without the reset, writing version 6 with the source and no display at the next save", async () => {
    const display = { kind: "display", id: "7", label: "LG" };
    const { source: _source, otherAppsAudio: _app, ...v5 } = { ...defaultSettings("/old"), version: 5, display, countdown: 5 };
    await fs.writeFile(filePath, JSON.stringify(v5));
    const settings = store();
    expect(settings.display).toEqual(display);
    await settings.setNotifications(false);
    const written = JSON.parse(await fs.readFile(filePath, "utf8"));
    expect(written).toMatchObject({ version: 6, outputDir: "/old", source: display, otherAppsAudio: false, countdown: 5, notifications: false });
    expect(written).not.toHaveProperty("display");
    expect(await fs.readdir(dir)).toEqual(["settings.json"]);
  });

  it("keeps Also record other apps' sound off by default and round-trips it; 3.3.0's appAudioOnly is no longer read (issue #61)", async () => {
    for (const appAudioOnly of [false, true]) {
      const read = parseSettings(JSON.stringify({ ...defaultSettings(DEFAULT), otherAppsAudio: undefined, appAudioOnly }));
      expect(read?.settings.otherAppsAudio, "a window takes its app's sound alone, whatever 3.3.0 kept").toBe(false);
      expect(read?.settings).not.toHaveProperty("appAudioOnly");
    }
    expect(store().otherAppsAudio).toBe(false);
    await store().setOtherAppsAudio(true);
    expect(store().otherAppsAudio).toBe(true);
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: DEFAULT, otherAppsAudio: "yes" }))?.warnings)
      .toContain("otherAppsAudio is not a boolean: using off");
  });
});


describe("library categories (2026-10-09)", () => {
  it("keeps favorites and the category shown across instances, and carries or drops them with a rename or delete", async () => {
    expect([store().libraryFavorites, store().libraryShown]).toEqual([[], undefined]);
    const s = store();
    await s.setLibraryFavorite("Demos", true);
    await s.setLibraryFavorite("Talks", true);
    await s.setLibraryFavorite("Demos", true);
    await s.setLibraryShown("Demos");
    expect([store().libraryFavorites, store().libraryShown]).toEqual([["Talks", "Demos"], "Demos"]);
    await s.renameLibraryCategory("Demos", "Final");
    expect([store().libraryFavorites, store().libraryShown]).toEqual([["Talks", "Final"], "Final"]);
    // Renamed onto a name already a favorite: listed once.
    await s.renameLibraryCategory("Final", "Talks");
    expect(store().libraryFavorites).toEqual(["Talks"]);
    await s.forgetLibraryCategory("Talks");
    expect([store().libraryFavorites, store().libraryShown]).toEqual([[], undefined]);
    await s.setLibraryShown(null);
    expect(store().libraryShown).toBeNull();
    await s.setLibraryShown(undefined);
    expect(store().libraryShown).toBeUndefined();
    await s.setLibraryFavorite("Demos", true);
    await s.setLibraryFavorite("Demos", false);
    expect(store().libraryFavorites).toEqual([]);
    // Any name the library could list is kept, even one the app would not let a new category take (review F3): longer
    // than a new name may be, or ending like an extension. One that is not a single, visible path segment is refused.
    const long = "長".repeat(80);
    await s.setLibraryFavorite(long, true);
    await s.setLibraryShown(long);
    expect([store().libraryFavorites, store().libraryShown]).toEqual([[long], long]);
    await expect(s.setLibraryFavorite("a/b", true)).rejects.toThrow();
    await expect(s.setLibraryFavorite("長".repeat(90), true)).rejects.toThrow();
    await expect(s.setLibraryShown(".hidden")).rejects.toThrow();
  });
  it("forgets the category shown when that category is deleted", async () => {
    const s = store();
    await s.setLibraryShown("Demos");
    await s.forgetLibraryCategory("Demos");
    expect(store().libraryShown).toBeUndefined();
  });
  it("reads invalid stored values as none, with a warning", () => {
    const parsed = parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", libraryFavorites: ["ok", "a/b"], libraryShown: 3 }))!;
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", libraryFavorites: ["Foo.app"] }))!.settings.libraryFavorites).toEqual(["Foo.app"]);
    expect([parsed.settings.libraryFavorites, parsed.settings.libraryShown]).toEqual([[], undefined]);
    expect(parsed.warnings).toEqual(expect.arrayContaining(["libraryFavorites is invalid: using none", "libraryShown is invalid: showing every recording"]));
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", libraryShown: null }))!.settings.libraryShown).toBeNull();
  });
});

describe("appearance", () => {
  it("defaults missing appearance to system and persists each explicit choice", async () => {
    expect(store().appearance).toBe("system");
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a" }))?.settings.appearance).toBe("system");
    for (const appearance of ["dark", "light", "system"] as const) {
      await store().setAppearance(appearance);
      expect(store().appearance).toBe(appearance);
    }
  });
  it("rejects invalid changes and preserves the committed appearance on failed writes", async () => {
    const s = store();
    await s.setAppearance("dark");
    await expect(s.setAppearance("invalid" as "light")).rejects.toThrow();
    await fs.mkdir(`${filePath}.tmp`);
    await expect(s.setAppearance("light")).rejects.toThrow();
    expect(s.appearance).toBe("dark");
    expect(store().appearance).toBe("dark");
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", appearance: "invalid" }))?.settings.appearance).toBe("system");
  });
});

describe("countdown (plan 040)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };

  it("reads a file written before the field existed as 3 seconds, silently and without a version bump", async () => {
    expect(parseSettings(JSON.stringify(current))).toMatchObject({ settings: { countdown: 3, version: SETTINGS_VERSION }, warnings: [] });
    await fs.writeFile(filePath, JSON.stringify(current));
    expect(store().countdown).toBe(3);
    expect(logs).toEqual([]);
    expect(store().countdown).toBe(3);
    expect(new SettingsStore({ filePath: path.join(dir, "missing.json"), defaultOutputDir: DEFAULT }).countdown).toBe(3);
  });

  it.each([0, 3, 5, 10])("keeps a stored %i", (countdown) => {
    expect(parseSettings(JSON.stringify({ ...current, countdown }))).toMatchObject({ settings: { countdown }, warnings: [] });
  });

  it.each([4, "3", null, -1, 3.5])("reads an unsupported %j as 3 with a warning and keeps the other fields", async (countdown) => {
    const parsed = parseSettings(JSON.stringify({ ...current, countdown }));
    expect(parsed).toMatchObject({ settings: { countdown: 3, outputDir: "/a" }, warnings: ["countdown is unsupported: using 3 seconds"] });
  });

  it("saves a choice atomically with the other fields, and refuses an unsupported one", async () => {
    const first = store();
    await first.setCountdown(10);
    expect(first.countdown).toBe(10);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ version: SETTINGS_VERSION, outputDir: DEFAULT, countdown: 10 });
    expect(store().countdown).toBe(10);
    await first.setCountdown(0);
    expect(store().countdown).toBe(0);
    await expect(first.setCountdown(4 as never)).rejects.toThrow("unsupported countdown");
    expect(store().countdown).toBe(0);
  });
});

describe("countdown sound (plan 046)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };

  it("reads a file written before the field existed as on, the maintainer's default, silently and without a version bump", async () => {
    expect(parseSettings(JSON.stringify(current))).toMatchObject({ settings: { countdownSound: true, version: SETTINGS_VERSION }, warnings: [] });
    await fs.writeFile(filePath, JSON.stringify(current));
    expect(store().countdownSound).toBe(true);
    expect(logs).toEqual([]);
    expect(new SettingsStore({ filePath: path.join(dir, "missing.json"), defaultOutputDir: DEFAULT }).countdownSound).toBe(true);
  });

  it.each([true, false])("keeps a stored %s, also with the countdown Off", (countdownSound) => {
    expect(parseSettings(JSON.stringify({ ...current, countdown: 0, countdownSound }))).toMatchObject({ settings: { countdown: 0, countdownSound }, warnings: [] });
  });

  it.each(["off", 0, null, 1])("reads a non-boolean %j as on with a warning and keeps the other fields", (countdownSound) => {
    expect(parseSettings(JSON.stringify({ ...current, countdown: 5, countdownSound }))).toMatchObject({
      settings: { countdownSound: true, countdown: 5, outputDir: "/a" }, warnings: ["countdownSound is not a boolean: using on"],
    });
  });

  it("saves the switch atomically with the other fields, and refuses a non-boolean", async () => {
    const first = store();
    await first.setCountdown(5);
    await first.setCountdownSound(false);
    expect(first.countdownSound).toBe(false);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ version: SETTINGS_VERSION, outputDir: DEFAULT, countdown: 5, countdownSound: false });
    expect(store().countdownSound).toBe(false);
    await first.setCountdownSound(true);
    expect(store().countdownSound).toBe(true);
    await expect(first.setCountdownSound("off" as never)).rejects.toThrow("unsupported countdown sound");
    expect(store().countdownSound).toBe(true);
  });
});

describe("editable recordings (plan 087)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };

  it("reads a file written before the field existed as off, silently, and a non-boolean as off with a warning", () => {
    expect(parseSettings(JSON.stringify(current))).toMatchObject({ settings: { editableRecording: false }, warnings: [] });
    expect(parseSettings(JSON.stringify({ ...current, editableRecording: "yes" }))).toMatchObject({
      settings: { editableRecording: false }, warnings: ["editableRecording is not a boolean: using off"],
    });
  });

  it("saves the switch with the other fields, and refuses a non-boolean", async () => {
    const first = store();
    await first.setEditableRecording(true);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ version: SETTINGS_VERSION, outputDir: DEFAULT, editableRecording: true });
    expect(store().editableRecording).toBe(true);
    await expect(first.setEditableRecording(1 as never)).rejects.toThrow("unsupported editable recording");
    expect(store().editableRecording).toBe(true);
  });
});

describe("open the Recording Studio as a recording starts (2026-10-28)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };

  it("reads a file written before the field existed as off, silently, and a non-boolean as off with a warning", () => {
    expect(parseSettings(JSON.stringify(current))).toMatchObject({ settings: { studioOnStart: false }, warnings: [] });
    expect(parseSettings(JSON.stringify({ ...current, studioOnStart: "yes" }))).toMatchObject({
      settings: { studioOnStart: false }, warnings: ["studioOnStart is not a boolean: using off"],
    });
  });

  it("saves the switch with the other fields, and refuses a non-boolean", async () => {
    const first = store();
    await first.setStudioOnStart(true);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ version: SETTINGS_VERSION, outputDir: DEFAULT, studioOnStart: true });
    expect(store().studioOnStart).toBe(true);
    await expect(first.setStudioOnStart(1 as never)).rejects.toThrow("unsupported Recording Studio on start");
    expect(store().studioOnStart).toBe(true);
  });
});

describe("hide menu bar, Dock and desktop (plan 076, D6; plan 099)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };
  const shown = { hideMenuBar: false, hideDock: false, hideDesktop: false };

  it("reads a file written before the fields existed as all shown, silently, so an update records what it did before", () => {
    expect(parseSettings(JSON.stringify(current))).toMatchObject({ settings: shown, warnings: [] });
    expect(new SettingsStore({ filePath: path.join(dir, "missing.json"), defaultOutputDir: DEFAULT }).systemUi).toEqual({ menuBar: false, dock: false, desktop: false });
  });

  it.each([["hideMenuBar"], ["hideDock"], ["hideDesktop"]])("reads a non-boolean %s as off with a warning", (key) => {
    for (const value of ["on", 1, null]) {
      expect(parseSettings(JSON.stringify({ ...current, ...shown, [key]: value }))).toMatchObject({
        settings: { ...shown, outputDir: "/a" }, warnings: [`${key} is not a boolean: using off`] });
    }
  });

  it("saves each switch on its own with the other fields, and refuses a non-boolean", async () => {
    const first = store();
    await first.setHideMenuBar(true);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ version: SETTINGS_VERSION, outputDir: DEFAULT, ...shown, hideMenuBar: true });
    await first.setHideDesktop(true);
    expect(store().systemUi).toEqual({ menuBar: true, dock: false, desktop: true });
    await first.setHideDock(true);
    await first.setHideMenuBar(false);
    expect(store().systemUi).toEqual({ menuBar: false, dock: true, desktop: true });
    await expect(first.setHideDock("off" as never)).rejects.toThrow("unsupported hide Dock");
    await expect(first.setHideMenuBar(1 as never)).rejects.toThrow("unsupported hide menu bar");
    expect(store().systemUi).toEqual({ menuBar: false, dock: true, desktop: true });
  });
});

describe("system audio (plan 101)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };

  it("reads a file written before the field existed as on, silently, and an invalid one as on with a warning", () => {
    expect(parseSettings(JSON.stringify(current))).toMatchObject({ settings: { systemAudio: true }, warnings: [] });
    expect(parseSettings(JSON.stringify({ ...current, systemAudio: false }))).toMatchObject({ settings: { systemAudio: false }, warnings: [] });
    expect(parseSettings(JSON.stringify({ ...current, systemAudio: "off" })))
      .toMatchObject({ settings: { systemAudio: true }, warnings: ["systemAudio is not a boolean: using on"] });
  });

  it("saves the switch with the other fields and refuses a non-boolean", async () => {
    const first = store();
    await first.setSystemAudio(false);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ version: SETTINGS_VERSION, outputDir: DEFAULT, systemAudio: false, microphone: true });
    expect(store().systemAudio).toBe(false);
    await expect(first.setSystemAudio("on" as never)).rejects.toThrow("unsupported system audio");
    await first.setSystemAudio(true);
    expect(store().systemAudio).toBe(true);
  });
});

describe("microphone (plan 074)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };

  it("reads a file written before the fields existed as on (the default since 2026-10-26) with the system default, silently", () => {
    const parsed = parseSettings(JSON.stringify(current));
    expect(parsed).toMatchObject({ settings: { microphone: true }, warnings: [] });
    expect(parsed?.settings).not.toHaveProperty("microphoneDevice");
  });

  it("reads an invalid switch as the default, on, and an invalid device as the system default, with warnings", () => {
    const parsed = parseSettings(JSON.stringify({ ...current, microphone: "on", microphoneDevice: { id: "", label: "x" } }));
    expect(parsed).toMatchObject({ settings: { microphone: true }, warnings: [
      "microphone is not a boolean: using on", "microphoneDevice is invalid: using the system default input"] });
    expect(parsed?.settings).not.toHaveProperty("microphoneDevice");
    expect(parseSettings(JSON.stringify({ ...current, microphone: true, microphoneDevice: { id: "usb", label: "USB Mic", extra: 1 } })))
      .toMatchObject({ settings: { microphone: true, microphoneDevice: { id: "usb", label: "USB Mic" } }, warnings: [] });
  });

  it("saves the switch and the device, clears the device back to the default, and refuses invalid values", async () => {
    const first = store();
    await first.setMicrophone(true);
    await first.setMicrophoneDevice({ id: "usb", label: "USB Mic" });
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ microphone: true, microphoneDevice: { id: "usb", label: "USB Mic" } });
    expect(store()).toMatchObject({ microphone: true, microphoneDevice: { id: "usb", label: "USB Mic" } });
    await first.setMicrophoneDevice(null);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).not.toHaveProperty("microphoneDevice");
    expect(store().microphoneDevice).toBeUndefined();
    await expect(first.setMicrophone("on" as never)).rejects.toThrow("unsupported microphone");
    await expect(first.setMicrophoneDevice({ id: "", label: "x" })).rejects.toThrow("unsupported microphone device");
    expect(store().microphone).toBe(true);
  });
});

describe("opening at login's default (2026-12-07)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };

  it("is not applied on a new install or in a file written before it, silently, so both get it", () => {
    expect(store().openAtLoginDefaulted).toBe(false);
    expect(parseSettings(JSON.stringify(current))).toMatchObject({ settings: { openAtLoginDefaulted: false }, warnings: [] });
  });

  it("counts as applied for a file that is reset, unreadable or spoiled, so the system's choice is left alone", async () => {
    await fs.writeFile(filePath, JSON.stringify({ version: 3, outputDir: "/old" }));
    expect(store().openAtLoginDefaulted).toBe(true);
    await fs.writeFile(filePath, "{ broken");
    expect(store().openAtLoginDefaulted).toBe(true);
    expect(parseSettings(JSON.stringify({ ...current, openAtLoginDefaulted: "yes" }))).toMatchObject({
      settings: { openAtLoginDefaulted: true }, warnings: ["openAtLoginDefaulted is not a boolean: the login item is left as it is"] });
  });

  it("is saved once applied and refuses anything but a boolean", async () => {
    await store().setOpenAtLoginDefaulted(true);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ openAtLoginDefaulted: true });
    expect(store().openAtLoginDefaulted).toBe(true);
    await expect(store().setOpenAtLoginDefaulted("on" as never)).rejects.toThrow("unsupported open at login default");
  });
});

describe("the first-launch guide (2026-10-26)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };

  it("is not done on a new install, and done in every file written before it, silently", () => {
    expect(store().onboardingDone).toBe(false);
    expect(parseSettings(JSON.stringify(current))).toMatchObject({ settings: { onboardingDone: true }, warnings: [] });
  });

  it("is done for a file that is there but reset, unreadable or broken: only a missing file is a new install", async () => {
    await fs.writeFile(filePath, JSON.stringify({ version: 3, outputDir: "/old" }));
    expect(store().onboardingDone).toBe(true);
    await fs.writeFile(filePath, "{ broken");
    expect(store().onboardingDone).toBe(true);
  });

  it("reads an invalid value as done, with a warning, and saves and refuses as the other switches", async () => {
    expect(parseSettings(JSON.stringify({ ...current, onboardingDone: "no" }))).toMatchObject({ settings: { onboardingDone: true },
      warnings: ["onboardingDone is not a boolean: the guide stays closed"] });
    const first = store();
    await first.setOnboardingDone(true);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ onboardingDone: true });
    expect(store().onboardingDone).toBe(true);
    await expect(first.setOnboardingDone("yes" as never)).rejects.toThrow("unsupported onboarding state");
  });
});

describe("camera (plan 075)", () => {
  const current = { version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY };

  it("reads a file written before the fields existed as on (the default since 2026-10-26) with the default bubble and the system camera, silently", () => {
    const parsed = parseSettings(JSON.stringify(current));
    expect(parsed).toMatchObject({ settings: { camera: true, cameraLayout: DEFAULT_CAMERA_LAYOUT }, warnings: [] });
    expect(parsed?.settings).not.toHaveProperty("cameraDevice");
  });

  it("reads an invalid layout as the default and an invalid camera as the system's, with warnings", () => {
    const parsed = parseSettings(JSON.stringify({ ...current, cameraLayout: { ...DEFAULT_CAMERA_LAYOUT, width: 2 }, cameraDevice: { id: "" } }));
    expect(parsed).toMatchObject({ settings: { cameraLayout: DEFAULT_CAMERA_LAYOUT }, warnings: [
      "cameraLayout is invalid: using the default bubble", "cameraDevice is invalid: using the system default camera"] });
    const kept = { width: 0.3, height: 0.2, rounding: 0.5, mirror: true, positions: [{ display: "primary", x: 0.1, y: 0.9 }] };
    expect(parseSettings(JSON.stringify({ ...current, cameraLayout: kept, cameraDevice: { id: "cam", label: "Cam", extra: 1 } })))
      .toMatchObject({ settings: { cameraLayout: kept, cameraDevice: { id: "cam", label: "Cam" } }, warnings: [] });
  });

  it("saves the switch, reads an invalid one as the default, on, and refuses an invalid one", async () => {
    expect(parseSettings(JSON.stringify({ ...current, camera: "on" }))).toMatchObject({ settings: { camera: true },
      warnings: ["camera is not a boolean: using on"] });
    const first = store();
    await first.setCamera(false);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ camera: false });
    expect(store().camera).toBe(false);
    await first.setCamera(true);
    expect(store().camera).toBe(true);
    await expect(first.setCamera("on" as never)).rejects.toThrow("unsupported camera");
    expect(store().camera).toBe(true);
  });

  it("saves the shape apart from the positions, a position per display and the camera, and refuses invalid values", async () => {
    const first = store();
    await first.setCameraPosition(PRIMARY_DISPLAY_KEY, { x: 0.2, y: 0.3 });
    await first.setCameraLayout({ width: 0.3, height: 0.15, rounding: 0, mirror: true });
    await first.setCameraPosition("69733632", { x: 1, y: 0 });
    await first.setCameraDevice({ id: "cam", label: "Cam" });
    const saved = { width: 0.3, height: 0.15, rounding: 0, mirror: true, positions: [{ display: "primary", x: 0.2, y: 0.3 }, { display: "69733632", x: 1, y: 0 }] };
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ cameraLayout: saved, cameraDevice: { id: "cam", label: "Cam" } });
    expect(store()).toMatchObject({ cameraLayout: saved, cameraDevice: { id: "cam", label: "Cam" } });
    await first.setCameraDevice(null);
    expect(store().cameraDevice).toBeUndefined();
    await expect(first.setCameraLayout({ width: 0.9, height: 0.2, rounding: 1, mirror: false })).rejects.toThrow("unsupported camera layout");
    await expect(first.setCameraPosition("", { x: 0, y: 0 })).rejects.toThrow("unsupported camera position");
    await expect(first.setCameraPosition("x", { x: 2, y: 0 })).rejects.toThrow("unsupported camera position");
    await expect(first.setCameraDevice({ id: "", label: "x" })).rejects.toThrow("unsupported camera device");
    expect(store().cameraLayout).toEqual(saved);
    // Detached: editing what the store returned changes nothing stored.
    first.cameraLayout.positions[0]!.x = 0.9;
    expect(first.cameraLayout.positions[0]!.x).toBe(0.2);
  });
});

it("snapshots queued inputs and returns detached preferences", async () => {
  const settings = store();
  const quality = { ...DEFAULT_QUALITY };
  const pending = settings.setQuality(quality);
  quality.frameRate = 60;
  await pending;
  const read = settings.quality;
  read.frameRate = 60;
  expect(settings.quality).toEqual(DEFAULT_QUALITY);
  const updates = { enabled: false };
  const saving = settings.setUpdates(updates);
  updates.enabled = true;
  await settings.flush();
  await saving;
  expect(store().updates.enabled).toBe(false);
  settings.updates.enabled = true;
  expect(settings.updates.enabled).toBe(false);
});

it("flush includes a save accepted while the earlier write is draining", async () => {
  const settings = store();
  const first = settings.setOutputDir("/first");
  const flushed = settings.flush();
  const second = settings.setOutputDir("/second");
  await flushed;
  expect(store().outputDir).toBe("/second");
  await Promise.all([first, second]);
});

describe("the icon's left click (2026-10-04)", () => {
  it("defaults to opening the menu and round-trips the choice", async () => {
    expect(defaultSettings("/a").trayClick).toBe("menu");
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", hotkey: DEFAULT_HOTKEY }))?.settings.trayClick).toBe("menu");
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", hotkey: DEFAULT_HOTKEY, trayClick: "menu" }))?.settings.trayClick).toBe("menu");
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, trayClick: "double" })))
      .toMatchObject({ settings: { trayClick: "menu" }, warnings: ["trayClick is unsupported: using menu"] });
    const s = store();
    expect(s.trayClick).toBe("menu");
    await s.setTrayClick("record");
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ trayClick: "record" });
    expect(store().trayClick).toBe("record");
    await expect(s.setTrayClick("double" as never)).rejects.toThrow("unsupported tray click");
  });
});

describe("the file name pattern and the Recordings layout (2026-10-05)", () => {
  it("defaults to the names recordings always had and the grid, and refuses a pattern that cannot name a file", async () => {
    expect(defaultSettings("/a")).toMatchObject({ fileNameTemplate: "{date} {time}", libraryLayout: "grid" });
    // A file from before the choice keeps both defaults, silently.
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", hotkey: DEFAULT_HOTKEY }))).toMatchObject({ settings: { fileNameTemplate: "{date} {time}", libraryLayout: "grid" } });
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, fileNameTemplate: "Meeting {date}", libraryLayout: "shelf" })))
      .toMatchObject({ settings: { fileNameTemplate: "{date} {time}", libraryLayout: "grid" },
        warnings: ["fileNameTemplate is unsupported: using {date} {time}", "libraryLayout is unsupported: using grid"] });
    const s = store();
    await s.setFileNameTemplate("  Demo {date} {time}  ");
    await s.setLibraryLayout("list");
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ fileNameTemplate: "Demo {date} {time}", libraryLayout: "list" });
    expect([store().fileNameTemplate, store().libraryLayout]).toEqual(["Demo {date} {time}", "list"]);
    await expect(s.setFileNameTemplate("Demo {date}")).rejects.toThrow("unsupported file name template");
    await expect(s.setFileNameTemplate("a/b {time}")).rejects.toThrow("unsupported file name template");
    await expect(s.setLibraryLayout("shelf" as never)).rejects.toThrow("unsupported library layout");
    expect(s.fileNameTemplate).toBe("Demo {date} {time}");
  });

  it("starts the Studio's preview at Power saving, reads a stored Off as it, and remembers the rate and the view (plan 092, 2026-10-25)", async () => {
    expect(defaultSettings("/a").studioPreview).toEqual({ rate: "power", view: "composed" });
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY }))).toMatchObject({ settings: { studioPreview: { rate: "power" } }, warnings: [] });
    // Off was a rate until 2026-10-25: a stored one keeps its view and reads as Power saving, without a warning.
    // Screen only was a view until plan 097: a stored one reads as the composed picture, also without a warning.
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, studioPreview: { rate: "off", view: "screen" } })))
      .toMatchObject({ settings: { studioPreview: { rate: "power", view: "composed" } }, warnings: [] });
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, studioPreview: { rate: "smooth", view: "screen" } })))
      .toMatchObject({ settings: { studioPreview: { rate: "smooth", view: "composed" } }, warnings: [] });
    for (const bad of ["standard", { rate: "fast", view: "composed" }, { rate: "standard" }, { rate: "standard", view: "selfie" }, { rate: "off" }]) {
      expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, studioPreview: bad })), JSON.stringify(bad))
        .toMatchObject({ settings: { studioPreview: { rate: "power", view: "composed" } }, warnings: ["studioPreview is invalid: using Power saving and the recorded picture"] });
    }
    const s = store();
    await s.setStudioPreview({ rate: "smooth" });
    await s.setStudioPreview({ view: "camera" });
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ studioPreview: { rate: "smooth", view: "camera" } });
    expect(store().studioPreview).toEqual({ rate: "smooth", view: "camera" });
    await expect(s.setStudioPreview({ view: "screen" }), "plan 097 removed Screen only").rejects.toThrow("unsupported Studio preview");
    await expect(s.setStudioPreview({ rate: "fast" })).rejects.toThrow("unsupported Studio preview");
    await expect(s.setStudioPreview({ view: "selfie" })).rejects.toThrow("unsupported Studio preview");
    await s.setStudioPreview({ view: "camera" });
    expect(store().studioPreview, "plan 094's Camera view is kept").toEqual({ rate: "smooth", view: "camera" });
    await s.setStudioPreview({ view: "composed" });
    await expect(s.setStudioPreview({})).rejects.toThrow("unsupported Studio preview");
    await expect(s.setStudioPreview({ rate: "off" } as never), "Off is no longer a rate").rejects.toThrow("unsupported Studio preview");
    await s.setStudioPreview({ rate: "power" });
    expect(store().studioPreview).toEqual({ rate: "power", view: "composed" });
  });

  it("keeps the previews' sound off until it is turned on, and remembers it (2026-10-14)", async () => {
    expect(defaultSettings("/a").libraryPreviewSound).toBe(false);
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", hotkey: DEFAULT_HOTKEY }))).toMatchObject({ settings: { libraryPreviewSound: false } });
    expect(parseSettings(JSON.stringify({ version: SETTINGS_VERSION, outputDir: "/a", quality: DEFAULT_QUALITY, hotkey: DEFAULT_HOTKEY, libraryPreviewSound: "on" })))
      .toMatchObject({ settings: { libraryPreviewSound: false }, warnings: ["libraryPreviewSound is not a boolean: using off"] });
    const s = store();
    await s.setLibraryPreviewSound(true);
    expect(JSON.parse(await fs.readFile(filePath, "utf8"))).toMatchObject({ libraryPreviewSound: true });
    expect(store().libraryPreviewSound).toBe(true);
    await expect(s.setLibraryPreviewSound("on" as never)).rejects.toThrow("unsupported preview sound");
    await s.setLibraryPreviewSound(false);
    expect(store().libraryPreviewSound).toBe(false);
  });
});

describe("after a recording, go back to the default screen (issue #53, 2026-12-05)", () => {
  it("is on by default, saves a change, and reads a value that is not a boolean as on", async () => {
    const first = store();
    expect(first.returnToDefaultScreen).toBe(true);
    await first.setReturnToDefaultScreen(false);
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).returnToDefaultScreen).toBe(false);
    expect(store().returnToDefaultScreen).toBe(false);
    const raw = JSON.parse(await fs.readFile(filePath, "utf8"));
    await fs.writeFile(filePath, JSON.stringify({ ...raw, returnToDefaultScreen: "no" }));
    expect(store().returnToDefaultScreen).toBe(true);
  });
});
