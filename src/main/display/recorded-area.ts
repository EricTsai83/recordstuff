/**
 * What a recording takes of its display: the parts of the system's chrome left out, the strips then cut off (plan 099),
 * and where the engine finds the display. Read from the displays as a recording starts; the last answer is kept, since the
 * Recording Studio shows that size for as long as it shows that session.
 */
import { SHOW_SYSTEM_UI, systemUiCrop, type PixelRect, type SystemUiChoice } from "../../shared/system-ui";
import type { Rectangle } from "../../shared/countdown";

export interface RecordedAreaDeps {
  platform: NodeJS.Platform;
  /** Electron's connected displays. */
  displays: () => readonly { id: number; bounds: Rectangle; workArea: Rectangle; scaleFactor: number }[];
  /** A point in Electron's coordinates as the system's physical one (Windows). */
  toPhysical: (point: { x: number; y: number }) => { x: number; y: number };
  /** Which parts of the system's chrome recordings leave out. */
  hide: () => SystemUiChoice;
  log: (message: string) => void;
}

const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);

export class RecordedArea {
  /** What the last session started records of its display, in pixels; absent when that display was not found. */
  last: { display: string; width: number; height: number } | undefined;

  constructor(private readonly deps: RecordedAreaDeps) {}

  /**
   * Only ScreenCaptureKit can leave the system's chrome out (D6 of plan 076). A hidden menu bar or Dock that keeps a
   * strip on this display has it cut off (plan 099): the work area says which strips are kept, as the recording starts.
   */
  start(displayId: string): { hide: SystemUiChoice; crop?: PixelRect } {
    if (this.deps.platform !== "darwin") return { hide: SHOW_SYSTEM_UI };
    const hide = this.deps.hide();
    const display = this.find(displayId);
    const crop = display ? systemUiCrop(display.bounds, display.workArea, display.scaleFactor, hide) : undefined;
    this.last = crop ? { display: displayId, width: crop.width, height: crop.height }
      : display ? { display: displayId, width: even(display.bounds.width * display.scaleFactor), height: even(display.bounds.height * display.scaleFactor) }
      : undefined;
    if (crop) this.deps.log(`capture: display ${displayId} cut to ${crop.width}x${crop.height} at ${crop.x},${crop.y} without the system's strips`);
    return { hide, ...(crop ? { crop } : {}) };
  }

  /**
   * The strips the displays keep for the menu bar and Dock, while one of them is hidden (plan 099): a Dock moved, resized
   * or set to hide automatically changes the part of the display recorded, so a Live preview is prepared again.
   */
  strips(): unknown {
    const hide = this.deps.hide();
    if (this.deps.platform !== "darwin" || !(hide.menuBar || hide.dock)) return null;
    return this.deps.displays().map((display) => [display.id, display.bounds, display.workArea, display.scaleFactor]);
  }

  /** Windows: the engine finds the display by the physical point at its centre, since Electron's ids name no monitor there. */
  centre(displayId: string): { x: number; y: number } | undefined {
    const display = this.find(displayId);
    if (!display) return undefined;
    const { x, y, width, height } = display.bounds;
    const point = this.deps.toPhysical({ x: x + Math.floor(width / 2), y: y + Math.floor(height / 2) });
    return { x: Math.round(point.x), y: Math.round(point.y) };
  }

  private find(displayId: string) {
    return this.deps.displays().find((candidate) => String(candidate.id) === displayId);
  }
}
