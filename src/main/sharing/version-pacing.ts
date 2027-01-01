/**
 * Versions prepared alongside a recording never cost it a picture (plan 100 step 4): held where they are by a recording
 * (by its health, on a Mac whose class passed the gate), a Live preview, a save, heat or Low Power Mode. `governor.ts`
 * decides; this brings it what main hears, and asks for the one condition nothing tells main about, Low Power Mode.
 */
import os from "node:os";
import type { HealthSample } from "../../shared/protocol";
import { Governor, pacePolicy, type Conditions } from "./governor";
import { LOW_POWER_POLL_MS, readLowPower } from "./low-power";
import { VERSION_PACE_ENV } from "./pace-env";
import type { Sharing } from "./sharing";

export interface VersionPacingDeps {
  sharing: Pick<Sharing, "pace" | "working">;
  /** Development only (`pnpm matrix -- pace`): the pace forced, as the environment gives it. */
  forcedPace: string | undefined;
  log: (message: string) => void;
  /** Tests pass their own. */
  readLowPower?: () => Promise<boolean>;
}

export class VersionPacing {
  private readonly governor: Governor;
  private lowPowerTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: VersionPacingDeps) {
    const chip = os.cpus()[0]?.model;
    const forced = deps.forcedPace;
    const policy = forced === "governed" || forced === "pause" ? forced : pacePolicy(process.platform, chip);
    this.governor = new Governor({ policy, changed: (pace) => deps.sharing.pace(pace), log: deps.log });
    deps.log(`versions: during a recording, ${policy === "governed" ? "paced by its health" : "held until it ends"} on this Mac (${chip ?? "unknown chip"}${forced ? `; ${VERSION_PACE_ENV}=${forced}` : ""})`);
  }

  /** What capture is doing: a recording, a Live preview, a save. */
  capture(doing: Pick<Conditions, "recording" | "preview" | "saving">): void {
    this.governor.update(doing);
  }

  /** One second of the running recording's health. */
  health(sample: HealthSample): void {
    this.governor.sample(sample);
  }

  /** Serious or critical heat holds the versions being prepared; macOS says it, other systems do not. */
  heat(thermal: Conditions["thermal"]): void {
    this.governor.update({ thermal });
  }

  /**
   * Versions started or ended being prepared. Low Power Mode, which Electron does not tell, is read as they start and
   * every `LOW_POWER_POLL_MS` while they are, never while idle, which allows no timer of its own.
   */
  workChanged(): void {
    if (!this.deps.sharing.working) { this.stopReading(); return; }
    if (this.lowPowerTimer) return;
    this.readPower();
    // Each tick looks again, so the polling ends with the work however it ended (Codex F2).
    this.lowPowerTimer = setInterval(() => { if (this.deps.sharing.working) this.readPower(); else this.stopReading(); }, LOW_POWER_POLL_MS);
    this.lowPowerTimer.unref();
  }

  dispose(): void {
    this.stopReading();
  }

  private readPower(): void {
    void (this.deps.readLowPower ?? readLowPower)().then((lowPower) => this.governor.update({ lowPower }));
  }

  private stopReading(): void {
    clearInterval(this.lowPowerTimer);
    this.lowPowerTimer = undefined;
  }
}
