import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { CancellableRun } from "../lib/cancellable";
import { workerStep } from "./worker-step";

/** A worker whose answer comes when the test says, and what was asked of it. */
function worker() {
  const asked: string[] = [];
  let answer!: () => void, refuse!: (cause: unknown) => void;
  const answered = new Promise<void>((resolve, reject) => { answer = resolve; refuse = reject; });
  return { asked, answer, refuse, answered };
}

const tick = async (): Promise<void> => { for (let n = 0; n < 20; n++) await new Promise((resolve) => setImmediate(resolve)); };

describe("a step of the export worker's", () => {
  it.each([["while it is asked", true], ["while it works", false]])("cancelled %s: the worker is told, and the clean-up waits for its answer", async (_when, asAsked) => {
    const { asked, answered, refuse } = worker(), run = new CancellableRun();
    let cleaned = false;
    run.start(Effect.ensuring(
      Effect.ignore(workerStep(() => {
        asked.push("render");
        if (asAsked) run.cancel();
        return answered;
      }, () => { asked.push("stop"); })),
      Effect.sync(() => { cleaned = true; }),
    ));
    await tick();
    if (!asAsked) run.cancel();
    await tick();
    expect([asked, cleaned]).toEqual([["render", "stop"], false]);
    refuse(new Error("stopped"));
    await run.ended();
    expect(cleaned).toBe(true);
  });

  it("asks nothing once cancelled", async () => {
    const { asked, answered } = worker(), run = new CancellableRun();
    run.cancel();
    run.start(Effect.ignore(workerStep(() => { asked.push("render"); return answered; }, () => { asked.push("stop"); })));
    await run.ended();
    expect(asked).toEqual([]);
  });
});
