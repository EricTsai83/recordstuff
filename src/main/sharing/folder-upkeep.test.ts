import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FolderUpkeep } from "./folder-upkeep";

const OLD = path.resolve("/Movies/Old"), NEW = path.resolve("/Movies/New");
let calls: string[];
beforeEach(() => { vi.useFakeTimers(); calls = []; });
afterEach(() => { vi.useRealTimers(); });

function setup(options: { picks?: string; answers?: number; keptFor?: string[] } = {}) {
  let dir = OLD;
  let event: () => void = () => undefined;
  const ask = vi.fn(async () => ({ response: options.answers ?? 0 }));
  const upkeep = new FolderUpkeep({
    housekeeping: { run: async () => { calls.push("check"); }, removeIn: async (folder) => { calls.push(`remove edits in ${folder}`); } },
    outputDir: () => dir,
    keptFor: () => options.keptFor ?? [path.join(OLD, "Meeting.mp4")],
    language: () => "en",
    focus: () => undefined,
    pickFolder: async () => options.picks ? { canceled: false, filePaths: [options.picks] } : { canceled: true, filePaths: [] },
    ask,
    log: () => undefined,
    watch: (folder, listener) => { calls.push(`watch ${folder}`); event = listener; return { close: () => undefined, on: () => undefined as never }; },
  });
  return { upkeep, ask, event: () => event(), applied: (folder: string) => { dir = folder; } };
}

it("checks once after a burst of listings, and follows the folder from then on", () => {
  const { upkeep } = setup();
  upkeep.listed();
  vi.advanceTimersByTime(200);
  upkeep.listed();
  vi.advanceTimersByTime(299);
  expect(calls).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(calls).toEqual([`watch ${OLD}`, "check"]);
});

it("checks after the folder changed, without watching it twice", () => {
  const { upkeep, event } = setup();
  upkeep.follow();
  event();
  vi.runAllTimers();
  expect(calls).toEqual([`watch ${OLD}`, "check"]);
});

describe("changing the output folder", () => {
  async function change(answers: number): Promise<string | undefined> {
    const { upkeep, applied } = setup({ picks: NEW, answers });
    const folder = await upkeep.chooseFolder();
    if (folder) { applied(folder); upkeep.folderChanged(); }
    await vi.advanceTimersByTimeAsync(0);
    return folder;
  }

  it("keeps the old folder's edits unless their removal was chosen", async () => {
    expect(await change(0)).toBe(NEW);
    expect(calls).toEqual([`watch ${NEW}`, "check"]);
  });

  it("removes them when it was, before the next check", async () => {
    expect(await change(1)).toBe(NEW);
    expect(calls).toEqual([`watch ${NEW}`, `remove edits in ${OLD}`, "check"]);
  });

  it("changes nothing when the question is cancelled", async () => {
    expect(await change(2)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("forgets a removal chosen for a change that was not applied", async () => {
    const { upkeep, ask } = setup({ picks: NEW, answers: 1 });
    await upkeep.chooseFolder();
    ask.mockResolvedValue({ response: 0 });
    await upkeep.chooseFolder();
    upkeep.folderChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([`watch ${OLD}`, "check"]);
  });

  it("asks nothing when the folder holds nothing of its own, the same folder is chosen, or none is", async () => {
    for (const options of [{ picks: NEW, keptFor: [path.join(NEW, "Other.mp4")] }, { picks: `${OLD}${path.sep}` }, {}]) {
      const { upkeep, ask } = setup(options);
      expect(await upkeep.chooseFolder()).toBe(options.picks);
      expect(ask).not.toHaveBeenCalled();
    }
  });
});
