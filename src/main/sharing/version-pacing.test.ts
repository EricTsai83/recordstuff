import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LOW_POWER_POLL_MS } from "./low-power";
import { VersionPacing } from "./version-pacing";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const sharing = { working: false, pace: vi.fn() };
  const readLowPower = vi.fn(async () => false);
  const pacing = new VersionPacing({ sharing, forcedPace: "pause", log: () => undefined, readLowPower });
  return { sharing, readLowPower, pacing };
}

it("reads Low Power Mode only while versions are being prepared, and stops with the work even if nobody says so", async () => {
  const { sharing, readLowPower, pacing } = setup();
  pacing.workChanged();
  expect([readLowPower.mock.calls.length, vi.getTimerCount()]).toEqual([0, 0]);
  sharing.working = true;
  pacing.workChanged();
  pacing.workChanged();
  expect([readLowPower.mock.calls.length, vi.getTimerCount()]).toEqual([1, 1]);
  await vi.advanceTimersByTimeAsync(LOW_POWER_POLL_MS);
  expect(readLowPower).toHaveBeenCalledTimes(2);
  sharing.working = false;
  await vi.advanceTimersByTimeAsync(LOW_POWER_POLL_MS);
  expect([readLowPower.mock.calls.length, vi.getTimerCount()]).toEqual([2, 0]);
});

it("reads it at once when work starts again, and leaves no timer behind once disposed of", () => {
  const { sharing, readLowPower, pacing } = setup();
  sharing.working = true;
  pacing.workChanged();
  sharing.working = false;
  pacing.workChanged();
  sharing.working = true;
  pacing.workChanged();
  expect(readLowPower).toHaveBeenCalledTimes(2);
  pacing.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("holds versions for Low Power Mode, heat and a recording, each until it is over", async () => {
  const { sharing, readLowPower, pacing } = setup();
  const held = (): string | undefined => (sharing.pace.mock.lastCall?.[0] as { held?: string } | undefined)?.held;
  readLowPower.mockResolvedValue(true);
  sharing.working = true;
  pacing.workChanged();
  await vi.advanceTimersByTimeAsync(0);
  expect(held()).toBe("Low Power Mode");
  pacing.heat("serious");
  expect(held()).toBe("the system's heat (serious)");
  pacing.capture({ recording: true, preview: false, saving: false });
  expect(held()).toBe("a recording");
  readLowPower.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(LOW_POWER_POLL_MS);
  pacing.heat("nominal");
  pacing.capture({ recording: false, preview: false, saving: false });
  expect(held()).toBeUndefined();
  pacing.dispose();
});
