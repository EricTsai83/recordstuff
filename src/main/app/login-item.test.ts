import { describe, expect, it } from "vitest";
import { LoginItem, installedApp, loginItemState, readOptions, type LoginItemReading, type LoginItemSystem } from "./login-item";

/** A system whose login item is `reading`, changed by writes as macOS's SMAppService changes it. */
function fakeSystem(options: { registrable?: boolean; reading?: LoginItemReading; approval?: boolean; failWrite?: boolean; refuse?: () => boolean } = {}) {
  const writes: boolean[] = [];
  let reading: LoginItemReading = options.reading ?? { openAtLogin: false, status: "not-registered" };
  const system: LoginItemSystem = {
    registrable: () => options.registrable ?? true,
    read: () => reading,
    write: (openAtLogin) => {
      writes.push(openAtLogin);
      if (options.failWrite) throw new Error("refused");
      // Electron logs most SMAppService refusals instead of throwing: the write returns and nothing changes.
      if (options.refuse?.()) return;
      reading = openAtLogin
        ? { openAtLogin: !options.approval, status: options.approval ? "requires-approval" : "enabled" }
        : { openAtLogin: false, status: "not-registered" };
    },
  };
  return { system, writes, setReading: (next: LoginItemReading) => { reading = next; } };
}

function store(defaulted = false, failSave = false) {
  const saved: boolean[] = [];
  return {
    saved,
    get openAtLoginDefaulted() { return defaulted; },
    setOpenAtLoginDefaulted: async (done: boolean) => {
      if (failSave) throw new Error("disk full");
      saved.push(done); defaulted = done;
    },
  };
}

describe("loginItemState", () => {
  it("reads macOS's status, which outranks openAtLogin", () => {
    expect(loginItemState({ openAtLogin: true, status: "enabled" })).toBe("on");
    expect(loginItemState({ openAtLogin: false, status: "requires-approval" })).toBe("approval");
    expect(loginItemState({ openAtLogin: false, status: "not-registered" })).toBe("off");
    expect(loginItemState({ openAtLogin: false, status: "not-found" })).toBe("off");
  });

  it("reads Windows's Run key and its Startup apps switch", () => {
    expect(loginItemState({ openAtLogin: true, executableWillLaunchAtLogin: true })).toBe("on");
    expect(loginItemState({ openAtLogin: true, executableWillLaunchAtLogin: false })).toBe("approval");
    expect(loginItemState({ openAtLogin: false, executableWillLaunchAtLogin: false })).toBe("off");
  });
});

describe("installedApp and readOptions", () => {
  const build = { packaged: true, inApplications: () => true, execPath: "C:\\Users\\A B\\AppData\\Local\\Programs\\RecordStuff\\RecordStuff.exe" };

  it("registers only the installed app: packaged, from Applications on macOS, the NSIS install on Windows", () => {
    expect(installedApp({ ...build, platform: "darwin", exists: () => false })).toBe(true);
    expect(installedApp({ ...build, platform: "darwin", inApplications: () => false, exists: () => true })).toBe(false);
    expect(installedApp({ ...build, platform: "darwin", packaged: false, exists: () => true })).toBe(false);
    const files: string[] = [];
    expect(installedApp({ ...build, platform: "win32", exists: file => { files.push(file); return true; } })).toBe(true);
    expect(files).toEqual(["C:\\Users\\A B\\AppData\\Local\\Programs\\RecordStuff\\Uninstall RecordStuff.exe"]);
    // `pnpm dist:win`'s win-unpacked copy is packaged too, but has no uninstaller beside it.
    expect(installedApp({ ...build, platform: "win32", exists: () => false })).toBe(false);
    expect(installedApp({ ...build, platform: "linux", exists: () => true })).toBe(false);
  });

  it("reads Windows's entry with the path quoted, so a path with a space matches", () => {
    expect(readOptions("win32", build.execPath)).toEqual({ path: `"${build.execPath}"` });
    expect(readOptions("darwin", "/Applications/RecordStuff.app/Contents/MacOS/RecordStuff")).toBeUndefined();
  });
});

describe("LoginItem", () => {
  it("turns opening at login on at the installed app's first launch, once", async () => {
    const { system, writes } = fakeSystem();
    const lines: string[] = [];
    const settings = store();
    const item = new LoginItem(system, settings, line => lines.push(line));
    await item.applyDefault();
    expect(writes).toEqual([true]);
    expect(settings.saved).toEqual([true]);
    expect(item.state).toBe("on");
    await item.applyDefault();
    expect(writes).toEqual([true]);
    expect(lines).toContain("login item: open at login on asked; now on");
  });

  it("never undoes a choice made after the default, in RecordStuff or in the system", async () => {
    const { system, writes, setReading } = fakeSystem({ reading: { openAtLogin: false, status: "not-registered" } });
    const item = new LoginItem(system, store(true), () => undefined);
    await item.applyDefault();
    expect(writes).toEqual([]);
    expect(item.state).toBe("off");
    // Turned off in System Settings while RecordStuff runs: read again as Settings comes back.
    setReading({ openAtLogin: false, status: "requires-approval" });
    expect(item.reread()).toBe(true);
    expect(item.state).toBe("approval");
    expect(item.reread()).toBe(false);
  });

  it("leaves a development build out of login items and the default for the installed app", async () => {
    const { system, writes } = fakeSystem({ registrable: false });
    const lines: string[] = [];
    const settings = store();
    const item = new LoginItem(system, settings, line => lines.push(line));
    await item.applyDefault();
    expect(await item.choose(true)).toBe("unavailable");
    expect(writes).toEqual([]);
    expect(settings.saved).toEqual([]);
    expect(item.state).toBe("unavailable");
    expect(lines).toEqual(["login item: default not applied: this build is not the installed app",
      "login item: not registered: this build is not the installed app"]);
  });

  it("answers what the system reports after a change: approval when the user must allow it, off once removed", async () => {
    const item = new LoginItem(fakeSystem({ approval: true }).system, store(), () => undefined);
    expect(await item.choose(true)).toBe("approval");
    expect(await item.choose(false)).toBe("off");
  });

  it("logs a refused change or an unreadable state instead of throwing", async () => {
    const lines: string[] = [];
    const item = new LoginItem(fakeSystem({ failWrite: true }).system, store(), line => lines.push(line));
    expect(await item.choose(true)).toBe("off");
    expect(lines[0]).toBe("login item: register failed: Error: refused");
    const unreadable: LoginItemSystem = { registrable: () => true, read: () => { throw new Error("xpc"); }, write: () => undefined };
    expect(new LoginItem(unreadable, store(), line => lines.push(line)).state).toBe("off");
    expect(lines.at(-1)).toBe("login item: reading the state failed: Error: xpc");
  });

  it("keeps the default for the next launch when the system refused the registration, and counts approval as applied", async () => {
    let refuse = true;
    const { system } = fakeSystem({ refuse: () => refuse });
    const settings = store();
    const lines: string[] = [];
    await new LoginItem(system, settings, line => lines.push(line)).applyDefault();
    expect(settings.saved).toEqual([]);
    expect(lines.at(-1)).toBe("login item: default not applied: the system did not register it; it is tried again at the next launch");
    refuse = false;
    const next = new LoginItem(system, settings, () => undefined);
    await next.applyDefault();
    expect(next.state).toBe("on");
    expect(settings.saved).toEqual([true]);

    const approval = store();
    await new LoginItem(fakeSystem({ approval: true }).system, approval, () => undefined).applyDefault();
    expect(approval.saved).toEqual([true]);
  });

  it("remembers a choice made in RecordStuff before the default took, so the next launch keeps it off", async () => {
    let refuse = true;
    const { system, writes, setReading } = fakeSystem({ refuse: () => refuse });
    const settings = store();
    const first = new LoginItem(system, settings, () => undefined);
    await first.applyDefault();
    expect(settings.saved).toEqual([]);
    // A refused switch-on is not a choice: the default still applies at the next launch.
    expect(await first.choose(true)).toBe("off");
    expect(settings.saved).toEqual([]);
    // Turned on outside RecordStuff, then off with the switch: the off alone is remembered.
    refuse = false;
    setReading({ openAtLogin: true, status: "enabled" });
    expect(await first.choose(false)).toBe("off");
    expect(settings.saved).toEqual([true]);
    const next = new LoginItem(system, settings, () => undefined);
    await next.applyDefault();
    expect(next.state).toBe("off");
    expect(writes).toEqual([true, true, false]);
  });

  it("only remembers the default when the item is already registered, never registering it again", async () => {
    // Windows: registering again would clear a Startup apps switch the user turned off.
    for (const reading of [{ openAtLogin: true, executableWillLaunchAtLogin: true }, { openAtLogin: true, executableWillLaunchAtLogin: false }]) {
      const { system, writes } = fakeSystem({ reading });
      const settings = store();
      await new LoginItem(system, settings, () => undefined).applyDefault();
      expect(writes).toEqual([]);
      expect(settings.saved).toEqual([true]);
    }
  });

  it("applies again at the next launch when remembering the default failed", async () => {
    const { system, writes } = fakeSystem();
    const lines: string[] = [];
    await new LoginItem(system, store(false, true), line => lines.push(line)).applyDefault();
    expect(writes).toEqual([true]);
    expect(lines.at(-1)).toBe("login item: not remembered; the default applies again at the next launch: Error: disk full");
  });
});
