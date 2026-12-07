import path from "node:path";

/**
 * Open at login (2026-12-07, the maintainer's request: on by default). The system owns whether RecordStuff opens at
 * login: macOS's Login Items (SMAppService, through Electron) and Windows's Run key with its Startup apps switch. The
 * settings file keeps only whether the default was applied once (`openAtLoginDefaulted`), so a choice made later in
 * System Settings or Task Manager is never undone at the next launch.
 *
 * Only a build that is the installed app registers: a packaged app, on macOS run from the Applications folder. A
 * development build (`pnpm start:app`'s bundle in `dist/`, or Electron itself) would otherwise put itself in the
 * user's login items, so it shows the switch unavailable and leaves the default for the installed app.
 */

/**
 * `approval`: registered, but the user turned it off outside RecordStuff (macOS: System Settings → General → Login
 * Items; Windows: Startup apps), so it does not open until allowed there. `unavailable`: this build may not register.
 */
export type LoginItemState = "on" | "off" | "approval" | "unavailable";

/** What Electron's `app.getLoginItemSettings()` answers that this module reads. */
export interface LoginItemReading {
  openAtLogin: boolean;
  /** macOS 13 and later: SMAppService's status. */
  status?: string;
  /** Windows: false when Startup apps has it turned off though the Run key is there. */
  executableWillLaunchAtLogin?: boolean;
}

export interface LoginItemSystem {
  /** Whether this build is the installed app and may register itself. */
  registrable(): boolean;
  read(): LoginItemReading;
  write(openAtLogin: boolean): void;
}

/** The part of the settings store that remembers the default was applied. */
export interface LoginItemDefaultStore {
  readonly openAtLoginDefaulted: boolean;
  setOpenAtLoginDefaulted(done: boolean): Promise<void>;
}

export function loginItemState(reading: LoginItemReading): LoginItemState {
  if (reading.status === "requires-approval") return "approval";
  if (reading.status === "enabled") return "on";
  if (reading.status !== undefined) return "off";
  if (reading.openAtLogin && reading.executableWillLaunchAtLogin === false) return "approval";
  return reading.openAtLogin ? "on" : "off";
}

/** What `installedApp` needs to know about the running build. */
export interface BuildFacts {
  platform: NodeJS.Platform;
  packaged: boolean;
  /** macOS: `app.isInApplicationsFolder()`. */
  inApplications: () => boolean;
  execPath: string;
  exists: (file: string) => boolean;
}

/**
 * Whether this build is the installed app: packaged, and on macOS run from the Applications folder. On Windows
 * `pnpm dist:win`'s `win-unpacked` copy is packaged too; only the NSIS install has its uninstaller beside the exe.
 * Other platforms are not shipped, so they never register.
 */
export function installedApp(build: BuildFacts): boolean {
  if (!build.packaged) return false;
  if (build.platform === "darwin") return build.inApplications();
  if (build.platform === "win32") return build.exists(path.win32.join(path.win32.dirname(build.execPath), "Uninstall RecordStuff.exe"));
  return false;
}

/**
 * The options `app.getLoginItemSettings` reads with. On Windows the path goes in quoted: Electron before 44.10.0 cut
 * an unquoted one at its first space, so an entry in a spaced path (a user name with a space) read as turned off in
 * Startup apps. It strips the quotes itself when it compares with the Run value it wrote.
 */
export function readOptions(platform: NodeJS.Platform, execPath: string): { path: string } | undefined {
  return platform === "win32" ? { path: `"${execPath}"` } : undefined;
}

export class LoginItem {
  private shown: LoginItemState;

  constructor(
    private readonly system: LoginItemSystem,
    private readonly store: LoginItemDefaultStore,
    private readonly log: (line: string) => void,
  ) {
    this.shown = this.read();
  }

  /** The state as last read: at launch, after each change, and as Settings comes back into sight (`reread`). */
  get state(): LoginItemState {
    return this.shown;
  }

  /** Reads the system again; true when the state changed, so the panel is redrawn. */
  reread(): boolean {
    const previous = this.shown;
    this.shown = this.read();
    return this.shown !== previous;
  }

  /**
   * The user turns opening at login on or off; answers the state the system reports afterwards. A choice that took
   * (off, or on that the system did not refuse) also counts as the default applied, so the next launch never undoes it.
   */
  async choose(openAtLogin: boolean): Promise<LoginItemState> {
    const state = this.set(openAtLogin);
    if (state !== "unavailable" && (!openAtLogin || state !== "off")) await this.remember();
    return state;
  }

  /**
   * The first launch of the installed app turns opening at login on and remembers that it did. A build that may not
   * register leaves the default unapplied, for the installed app's next launch, and so does a registration the system
   * refused (Electron logs most refusals instead of throwing): the user never chose off for an item that never came on.
   */
  async applyDefault(): Promise<void> {
    if (this.store.openAtLoginDefaulted) return;
    if (!this.system.registrable()) {
      this.log("login item: default not applied: this build is not the installed app");
      return;
    }
    // Already registered (the marker's save failed after a registration, or a 3.4.0 launch dropped it): only remember,
    // since registering again on Windows would clear a Startup apps switch the user turned off.
    if (this.shown === "on" || this.shown === "approval") {
      await this.remember();
      return;
    }
    if (this.set(true) === "off") {
      this.log("login item: default not applied: the system did not register it; it is tried again at the next launch");
      return;
    }
    await this.remember();
  }

  private set(openAtLogin: boolean): LoginItemState {
    if (!this.system.registrable()) {
      this.log(`login item: not ${openAtLogin ? "registered" : "removed"}: this build is not the installed app`);
      return this.shown;
    }
    try {
      this.system.write(openAtLogin);
    } catch (cause) {
      this.log(`login item: ${openAtLogin ? "register" : "remove"} failed: ${String(cause)}`);
    }
    this.shown = this.read();
    this.log(`login item: open at login ${openAtLogin ? "on" : "off"} asked; now ${this.shown}`);
    return this.shown;
  }

  private async remember(): Promise<void> {
    if (this.store.openAtLoginDefaulted) return;
    try {
      await this.store.setOpenAtLoginDefaulted(true);
    } catch (cause) {
      this.log(`login item: not remembered; the default applies again at the next launch: ${String(cause)}`);
    }
  }

  private read(): LoginItemState {
    if (!this.system.registrable()) return "unavailable";
    try {
      return loginItemState(this.system.read());
    } catch (cause) {
      this.log(`login item: reading the state failed: ${String(cause)}`);
      return "off";
    }
  }
}
