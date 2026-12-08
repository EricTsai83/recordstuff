/**
 * A Share… morph that stuttered, as the page measured it (2026-12-08). The morph sometimes stalls once, for 100–270 ms
 * a frame, the first time after a while: measured, the page and main were idle then and the GPU process waited on Metal
 * compiling the morph's render pipelines, but it could not be made to happen at will. So the page measures every morph
 * and reports one only when a frame took `SHARE_STUTTER_FRAME_MS` or longer; main writes it to the log with what it
 * knows, so a stutter met in use tells which side it was.
 *
 * Without imports: the page, the preload's checks and main read it alike.
 */

/** A frame this long or longer in a morph is a stutter worth a log line. */
export const SHARE_STUTTER_FRAME_MS = 100;
/** The longest frames a report carries. */
export const SHARE_STUTTER_LONGEST = 4;

export interface ShareStutter {
  /** The panel growing out of its card (true) or shrinking back into it. */
  opening: boolean;
  /** From the morph's start to its end, ms. */
  durationMs: number;
  /** Frames drawn meanwhile. */
  frames: number;
  /** The longest frames, longest first: when in the morph they ended and how long each took, ms. */
  longest: Array<{ atMs: number; ms: number }>;
  /**
   * Of the slow frames meanwhile (the browser's long animation frames), the time the page itself worked: its scripts,
   * and its style, layout and paint. Near 0 beside long frames, the page was waiting on something else.
   */
  pageWorkMs: number;
  /** Which opening this was since the page loaded (a closing carries its opening's). */
  nth: number;
  /** Since the page loaded, ms. */
  sincePageMs: number;
}

/** What main adds to the page's report. */
export interface ShareStutterContext {
  /** Since the app started, ms. */
  upMs: number;
  /** Whether versions were being prepared when the report came. */
  preparing: boolean;
  /** Main's longest event-loop delay while the panel opened, ms; undefined when not measured (a closing). */
  mainLongestMs?: number | undefined;
}

const bounded = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;

/** A report as the page may send one: every number finite and in bounds, nothing else in it. */
export function isShareStutter(value: unknown): value is ShareStutter {
  if (typeof value !== "object" || value === null) return false;
  const report = value as Record<string, unknown>;
  const keys = ["opening", "durationMs", "frames", "longest", "pageWorkMs", "nth", "sincePageMs"];
  if (Object.keys(report).length !== keys.length || !keys.every((key) => key in report)) return false;
  const longest = report["longest"];
  return typeof report["opening"] === "boolean"
    && bounded(report["durationMs"], 60_000) && bounded(report["frames"], 10_000) && bounded(report["pageWorkMs"], 60_000)
    && bounded(report["nth"], 1_000_000) && Number.isInteger(report["nth"]) && bounded(report["sincePageMs"], 1e10)
    && Array.isArray(longest) && longest.length >= 1 && longest.length <= SHARE_STUTTER_LONGEST
    && longest.every((frame: unknown) => typeof frame === "object" && frame !== null && Object.keys(frame).length === 2
      && bounded((frame as Record<string, unknown>)["atMs"], 60_000) && bounded((frame as Record<string, unknown>)["ms"], 60_000));
}

/** A long animation frame as the browser reports it, the fields read here. */
export interface LongFrame { startTime: number; duration: number; renderStart?: number; scripts?: ReadonlyArray<{ startTime: number; duration: number }> }

/**
 * The page's own work in long animation frames that ended after `since`: its scripts before the frame's rendering, and
 * the rendering (animation frame callbacks, style, layout, paint), whose scripts are within it and are not counted twice.
 */
export function pageWorkOf(frames: Iterable<LongFrame>, since: number): number {
  let work = 0;
  for (const frame of frames) {
    const end = frame.startTime + frame.duration;
    if (end < since) continue;
    const renderStart = frame.renderStart || end;
    for (const script of frame.scripts ?? []) if (script.startTime < renderStart) work += Math.min(script.duration, renderStart - script.startTime);
    work += end - renderStart;
  }
  return work;
}

/**
 * The page's frames during a morph, as `[ended at, took]` ms from its start, and its long animation frames' own work:
 * a report when a frame took `SHARE_STUTTER_FRAME_MS` or longer, otherwise nothing.
 */
export function shareStutterOf(
  frames: ReadonlyArray<readonly [number, number]>,
  pageWorkMs: number,
  morph: { opening: boolean; durationMs: number; nth: number; sincePageMs: number },
): ShareStutter | undefined {
  const longest = [...frames].sort((a, b) => b[1] - a[1]).slice(0, SHARE_STUTTER_LONGEST);
  if (!longest.length || longest[0]![1] < SHARE_STUTTER_FRAME_MS) return undefined;
  const ms = (value: number): number => Math.max(0, Math.round(value));
  return {
    opening: morph.opening,
    durationMs: ms(morph.durationMs),
    frames: frames.length,
    longest: longest.map(([atMs, took]) => ({ atMs: ms(atMs), ms: ms(took) })),
    pageWorkMs: ms(pageWorkMs),
    nth: morph.nth,
    sincePageMs: ms(morph.sincePageMs),
  };
}

const seconds = (ms: number): string => `${Math.round(ms / 1000)} s`;

/** The log line for a report. */
export function shareStutterLine(report: ShareStutter, context: ShareStutterContext): string {
  const frames = report.longest.map((frame) => `${frame.ms} ms at ${frame.atMs} ms`).join(", ");
  const main = context.mainLongestMs === undefined ? "not measured" : `longest delay ${Math.round(context.mainLongestMs)} ms`;
  return `share: the ${report.opening ? "opening" : "closing"} stuttered: longest frames ${frames}; ${report.frames} frames in `
    + `${report.durationMs} ms; the page's own work in its slow frames ${report.pageWorkMs} ms; main ${main}; `
    + `opening ${report.nth} since the page loaded ${seconds(report.sincePageMs)} ago; app up ${seconds(context.upMs)}; `
    + `versions ${context.preparing ? "being prepared" : "idle"}`;
}
