/**
 * One desktop round (docs/testing.md#environment-and-shared-machine-use):
 * wake a display that idled off, refuse a password-locked session or a display
 * that stays off, and keep the display awake until the runner exits. Synthetic
 * input such as `sendInputEvent` or System Events keystrokes does not reset the
 * macOS idle timer, so a long unattended round would otherwise reach display
 * sleep and, with a password policy, the lock screen. A lock is never bypassed.
 * The assertion stops idle sleep only: `pmset displaysleepnow`, from another
 * task for example, still turns the display off, which ends a capture. macOS
 * reports the session locked while the display is off, password or not, and
 * without one unlocks it as the display returns, so the lock alone misses a
 * short interruption and misnames a long one. Either one loses the desktop and
 * makes the round blocked, not a pass or a failure.
 */
import { spawn, spawnSync } from "node:child_process";

/** Exit code for a round that could not run on an available desktop. */
export const DESKTOP_BLOCKED_EXIT = 2;

export class DesktopBlockedError extends Error {}

export interface DisplayState {
  on: boolean;
  /** Names the time the display has been on without a break; `undefined` when macOS does not tell. */
  period?: string | undefined;
}

export interface DesktopProbe {
  platform: NodeJS.Platform;
  /** `undefined` when the lock state cannot be read. */
  locked(): boolean | undefined;
  /** `undefined` when the display's state cannot be read. */
  display(): DisplayState | undefined;
  /** Declares user activity, which turns an idle-slept display back on. */
  wake(): void;
  /** Holds display and idle-sleep prevention until `stop` or the process exits. */
  keepAwake(pid: number): { stop(): void };
}

export interface DesktopRound {
  /** First time the session was seen locked, or the display off or back from being off, during the round. */
  readonly lostAt: string | undefined;
  /** One report line describing the desktop during the round. */
  readonly summary: string;
  /** Checks once more, then stops the assertion and polling; safe to call more than once. */
  end(): void;
}

/** Reads `CGSSessionScreenIsLocked` from `ioreg -a -n Root -d1`; absent means unlocked. */
export function parseScreenLocked(plist: string): boolean | undefined {
  if (!plist.includes("<key>IOConsoleUsers</key>")) return undefined;
  const match = /<key>CGSSessionScreenIsLocked<\/key>\s*<(true|false)\/>/.exec(plist);
  return match ? match[1] === "true" : false;
}

/**
 * The id of the assertion powerd holds while the display is on, from `pmset -g assertions`. It takes a new one each
 * time the display comes back, so a changed id shows a display that was off between two polls, however briefly.
 */
export function parseDisplayPeriod(assertions: string): string | undefined {
  return /\[(0x[0-9a-f]+)\][^\n]*"Powerd - Prevent sleep while display is on"/i.exec(assertions)?.[1];
}

const DISPLAY_ASLEEP = 'ObjC.import("CoreGraphics"); $.CGDisplayIsAsleep($.CGMainDisplayID())';

/** Whether the display is on. powerd's wording is not an API, so only CoreGraphics may call the display off. */
function readDisplay(): DisplayState | undefined {
  const read = (command: string, args: string[]): string => spawnSync(command, args, { encoding: "utf8", timeout: 5000 }).stdout ?? "";
  const period = parseDisplayPeriod(read("pmset", ["-g", "assertions"]));
  if (period) return { on: true, period };
  const asleep = read("osascript", ["-l", "JavaScript", "-e", DISPLAY_ASLEEP]).trim();
  return asleep === "1" ? { on: false } : asleep === "0" ? { on: true } : undefined;
}

export const macProbe: DesktopProbe = {
  platform: process.platform,
  locked: () => {
    const result = spawnSync("ioreg", ["-a", "-n", "Root", "-d1"], { encoding: "utf8", timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    return result.error || result.status !== 0 ? undefined : parseScreenLocked(result.stdout);
  },
  display: readDisplay,
  wake: () => { spawnSync("caffeinate", ["-u", "-t", "1"], { stdio: "ignore", timeout: 5000 }); },
  keepAwake: pid => {
    // `-w` also ends the assertion if this runner is killed before `stop`.
    const child = spawn("caffeinate", ["-d", "-i", "-w", String(pid)], { stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
    return { stop: () => { if (child.exitCode === null) child.kill(); } };
  },
};

export async function beginDesktopRound(options: { probe?: DesktopProbe; pollMs?: number; log?(line: string): void } = {}): Promise<DesktopRound> {
  const probe = options.probe ?? macProbe;
  const log = options.log ?? ((line: string) => console.log(line));
  if (probe.platform !== "darwin") {
    return { lostAt: undefined, summary: "Desktop: not macOS; no display assertion, lock or display check.", end() {} };
  }
  probe.wake();
  const first = probe.display();
  if (first?.on === false) {
    throw new DesktopBlockedError("the display is off and did not turn on. Turn it on and run again.");
  }
  const initial = probe.locked();
  if (initial) {
    throw new DesktopBlockedError("the screen is locked. Unlock it and run again; automated desktop tests never bypass a password.");
  }
  const hold = probe.keepAwake(process.pid);
  let lost: { at: string; how: string } | undefined;
  let lockUnknown = initial === undefined;
  let displayUnknown = first === undefined;
  let period = first?.period;
  const check = (): void => {
    const locked = probe.locked();
    const display = probe.display();
    if (locked === undefined) lockUnknown = true;
    if (display === undefined) displayUnknown = true;
    const how = display?.on === false ? "the display was off"
      : locked ? "the screen was locked"
      : period && display?.period && display.period !== period ? "the display had been off and on again"
      : undefined;
    period = display?.period ?? period;
    if (how && !lost) {
      lost = { at: new Date().toISOString(), how };
      log(`BLOCKED: ${how} at ${lost.at}; this round's results are not a pass or a failure.`);
    }
  };
  const timer = setInterval(check, options.pollMs ?? 2000);
  timer.unref();
  let ended = false;
  const unknown = (): string[] => [...(lockUnknown ? ["lock state"] : []), ...(displayUnknown ? ["display state"] : [])];
  log(`Desktop: display kept awake for this round${unknown().length ? `; ${unknown().join(" and ")} unknown` : ""}.`);
  return {
    get lostAt() { return lost?.at; },
    get summary() {
      return lost
        ? `Desktop: BLOCKED — ${lost.how} at ${lost.at}; results from this round are not a pass or a failure.`
        : `Desktop: display kept awake (caffeinate -d -i); ${unknown().length ? `${unknown().join(" and ")} could not always be read` : "session stayed unlocked and the display on"}.`;
    },
    end() {
      if (ended) return;
      ended = true;
      check();
      clearInterval(timer);
      hold.stop();
    },
  };
}
