import { afterEach, expect, it, vi } from "vitest";
import { DesktopBlockedError, beginDesktopRound, parseDisplayPeriod, parseScreenLocked, type DesktopProbe, type DisplayState } from "./desktop-session.mts";

const session = (extra = "") => `<plist><dict><key>IOConsoleUsers</key><array><dict>
  <key>kCGSSessionOnConsoleKey</key><true/>${extra}</dict></array></dict></plist>`;
afterEach(() => { vi.useRealTimers(); });

const ON: DisplayState = { on: true, period: "0x1" };

function probe(states: Array<boolean | undefined>, platform: NodeJS.Platform = "darwin", displays: Array<DisplayState | undefined> = [ON]) {
  const calls: string[] = [];
  const stop = vi.fn(() => { calls.push("stop"); });
  const fake: DesktopProbe = {
    platform,
    locked: () => { calls.push("locked"); return states.length > 1 ? states.shift() : states[0]; },
    display: () => { calls.push("display"); return displays.length > 1 ? displays.shift() : displays[0]; },
    wake: () => { calls.push("wake"); },
    keepAwake: pid => { calls.push(`keepAwake ${pid}`); return { stop }; },
  };
  return { fake, calls, stop };
}

it("reads the console session lock flag and treats an absent flag as unlocked", () => {
  expect(parseScreenLocked(session("<key>CGSSessionScreenIsLocked</key>\n\t\t\t<true/>"))).toBe(true);
  expect(parseScreenLocked(session("<key>CGSSessionScreenIsLocked</key><false/>"))).toBe(false);
  expect(parseScreenLocked(session())).toBe(false);
  expect(parseScreenLocked("unexpected output")).toBeUndefined();
});

it("wakes before checking, refuses a locked session and never holds an assertion for it", async () => {
  const { fake, calls } = probe([true]);
  await expect(beginDesktopRound({ probe: fake, log: vi.fn() })).rejects.toBeInstanceOf(DesktopBlockedError);
  expect(calls).toEqual(["wake", "display", "locked"]);
});

it("keeps the display awake for the runner process and releases it once", async () => {
  const { fake, calls, stop } = probe([false]);
  const round = await beginDesktopRound({ probe: fake, log: vi.fn() });
  expect(calls.slice(0, 4)).toEqual(["wake", "display", "locked", `keepAwake ${process.pid}`]);
  expect(round.summary).toContain("session stayed unlocked and the display on");
  round.end(); round.end();
  expect(stop).toHaveBeenCalledOnce();
  expect(round.lostAt).toBeUndefined();
});

it("marks a round blocked when the screen locks during it", async () => {
  vi.useFakeTimers();
  const log = vi.fn();
  const { fake, stop } = probe([false, false, true]);
  const round = await beginDesktopRound({ probe: fake, pollMs: 1000, log });
  await vi.advanceTimersByTimeAsync(1000);
  expect(round.lostAt).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  expect(round.lostAt).toEqual(expect.any(String));
  expect(log).toHaveBeenLastCalledWith(expect.stringContaining("BLOCKED"));
  round.end();
  expect(round.summary).toContain("BLOCKED");
  expect(stop).toHaveBeenCalledOnce();
});

it("detects a lock that appears just before the round ends", async () => {
  const { fake } = probe([false, true]);
  const round = await beginDesktopRound({ probe: fake, pollMs: 60_000, log: vi.fn() });
  round.end();
  expect(round.lostAt).toEqual(expect.any(String));
});

it("proceeds with an honest summary when the lock state cannot be read, and does nothing off macOS", async () => {
  const unknown = await beginDesktopRound({ probe: probe([undefined]).fake, log: vi.fn() });
  unknown.end();
  expect(unknown.summary).toContain("lock state could not always be read");
  const { fake, calls } = probe([false], "win32");
  const other = await beginDesktopRound({ probe: fake, log: vi.fn() });
  other.end();
  expect(calls).toEqual([]);
  expect(other.summary).toContain("not macOS");
});

it("reads powerd's display-on assertion by its id, and nothing when the display is off", () => {
  const line = (id: string) => `   pid 628(powerd): [${id}] 00:03:46 PreventUserIdleSystemSleep named: "Powerd - Prevent sleep while display is on"  `;
  const other = '   pid 931(sharingd): [0x0000d5ee0001953c] 00:00:03 PreventUserIdleSystemSleep named: "Handoff"  ';
  expect(parseDisplayPeriod(`${other}\n${line("0x0000d5f200019549")}\n${other}`)).toBe("0x0000d5f200019549");
  expect(parseDisplayPeriod(other)).toBeUndefined();
});

it("refuses a display that stays off after the wake, without holding an assertion", async () => {
  // macOS reports the session locked while the display is off.
  const { fake, calls } = probe([true], "darwin", [{ on: false }]);
  await expect(beginDesktopRound({ probe: fake, log: vi.fn() })).rejects.toThrow("the display is off");
  expect(calls).toEqual(["wake", "display"]);
});

it.each([
  { name: "is off when polled", locked: [false, false, true, false], later: { on: false }, how: "the display was off" },
  { name: "went off and on again between two polls", locked: [false], later: { on: true, period: "0x2" }, how: "off and on again" },
])("marks a round blocked when the display $name, and names the display, not a lock", async ({ locked, later, how }) => {
  vi.useFakeTimers();
  const log = vi.fn();
  const round = await beginDesktopRound({ probe: probe([...locked], "darwin", [ON, ON, later, ON]).fake, pollMs: 1000, log });
  await vi.advanceTimersByTimeAsync(1000);
  expect(round.lostAt).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  const { lostAt } = round;
  expect(lostAt).toEqual(expect.any(String));
  expect(log).toHaveBeenLastCalledWith(expect.stringContaining(how));
  await vi.advanceTimersByTimeAsync(3000);
  round.end();
  expect(round.lostAt).toBe(lostAt);
  expect(round.summary).toContain("BLOCKED");
  expect(round.summary).toContain(how);
});

it("does not take a missing period for a display that went off, and says when the state cannot be read", async () => {
  const noPeriod = await beginDesktopRound({ probe: probe([false], "darwin", [ON, { on: true }, ON]).fake, log: vi.fn() });
  noPeriod.end();
  expect(noPeriod.lostAt).toBeUndefined();
  const unread = await beginDesktopRound({ probe: probe([false], "darwin", [undefined]).fake, log: vi.fn() });
  unread.end();
  expect(unread.lostAt).toBeUndefined();
  expect(unread.summary).toContain("display state could not always be read");
});
