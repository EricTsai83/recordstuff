import type { WindowInfo } from "../../shared/display";
import type { WindowThumbnailAnswer } from "./native-capture-host";

/** The size the Studio's grid draws a window's thumbnail at, in pixels, kept for a sharp picture on a 2× display. */
export const THUMBNAIL_MAX = { width: 320, height: 200 } as const;
/** `recordstuff-media://window-thumb/<id>?v=<version>`: the picture under a version never changes, so the page may keep it. */
export const WINDOW_THUMB_HOST = "window-thumb";

export interface WindowGalleryDeps {
  /** The windows on screen, front to back, in Electron's coordinates, without RecordStuff's own (window-list.ts). */
  listWindows(): Promise<readonly WindowInfo[]>;
  /** The engine's thumbnails (native-capture-host.ts `windowThumbnails`), each handed as it is taken. */
  thumbnails(ids: readonly number[], onThumbnail: (thumbnail: WindowThumbnailAnswer) => void): Promise<void>;
  /** A thumbnail's BGRA pixels as a JPEG (Electron's nativeImage in main). */
  encode(thumbnail: { width: number; height: number; bgra: Uint8Array }): Buffer;
  /** Whether windows may be listed: never while a session runs, as for the devices (device-lists.ts). */
  allowed(): boolean;
  /** What the gallery shows changed: the Studio draws again. */
  changed(): void;
  log(message: string): void;
}

/** One window as the Studio's grid shows it (plan 103, D4). */
export interface GalleryWindow {
  window: WindowInfo;
  /** Its thumbnail's address once one was taken; absent while it waits its turn or when it could not be taken. */
  thumbnail?: string;
}

/**
 * The Recording Studio's windows (plan 103, step 4, D4): the windows on screen, covered ones included and minimized
 * ones not (D18), each with a thumbnail that fills in as the engine takes them, one at a time. Refreshed when the
 * Studio comes into sight, when the Settings window comes forward (issue #53: Recording settings list them too) and by
 * Search again, never while a session runs; one refresh at a time, a second one
 * asked meanwhile running once the first ends. A thumbnail is served by its address until the next refresh drops it.
 */
export class WindowGallery {
  private listed: readonly WindowInfo[] = [];
  private readonly pictures = new Map<number, { jpeg: Buffer; version: number }>();
  private versions = 0;
  private running: Promise<void> | undefined;
  private again = false;
  /**
   * Thumbnails a Live preview's start ended (it ends every listing, while the state stays idle): taken again once, so
   * the grid does not stay half blank (plan 103 step 6, interrogate). A recording's start leaves listing not allowed.
   */
  private retried = false;
  /** Search again is running: its button reads Searching…. */
  searching = false;

  constructor(private readonly deps: WindowGalleryDeps) {}

  /** The windows and their thumbnails, front to back. */
  get windows(): GalleryWindow[] {
    return this.listed.map((window) => {
      const picture = this.pictures.get(window.id);
      return { window, ...(picture ? { thumbnail: `recordstuff-media://${WINDOW_THUMB_HOST}/${window.id}?v=${picture.version}` } : {}) };
    });
  }

  /** The window listed under `id` and `pid`, as the Studio's choice names it; undefined once it is no longer listed. */
  find(id: number, pid: number): WindowInfo | undefined {
    return this.listed.find((window) => window.id === id && window.pid === pid);
  }

  /** Lists the windows again and takes their thumbnails; resolves once both are done or given up. */
  refresh(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    if (!this.deps.allowed()) return Promise.resolve();
    this.searching = true;
    this.deps.changed();
    const run = this.run().finally(() => {
      this.running = undefined;
      this.searching = false;
      this.deps.changed();
      if (this.again) {
        this.again = false;
        void this.refresh();
      }
    });
    this.running = run;
    return run;
  }

  private async run(): Promise<void> {
    let windows: readonly WindowInfo[];
    try {
      windows = await this.deps.listWindows();
    } catch (cause) {
      this.deps.log(`studio: the windows could not be listed: ${describe(cause)}`);
      return;
    }
    // A picture of a window still listed is kept until its new one comes, so the grid never blanks on a refresh.
    const ids = new Set(windows.map((window) => window.id));
    for (const id of this.pictures.keys()) if (!ids.has(id)) this.pictures.delete(id);
    this.listed = windows;
    this.deps.changed();
    if (windows.length === 0 || !this.deps.allowed()) return;
    let gone = 0, failed = 0;
    try {
      await this.deps.thumbnails(windows.map((window) => window.id), (answer) => {
        if (!ids.has(answer.id)) return;
        if (!("bgra" in answer)) {
          if (answer.gone) gone += 1;
          else failed += 1;
          return;
        }
        try {
          this.pictures.set(answer.id, { jpeg: this.deps.encode(answer), version: ++this.versions });
          this.deps.changed();
        } catch (cause) {
          failed += 1;
          this.deps.log(`studio: window ${answer.id}'s thumbnail could not be encoded: ${describe(cause)}`);
        }
      });
    } catch (cause) {
      this.deps.log(`studio: the window thumbnails stopped: ${describe(cause)}`);
      if (this.deps.allowed() && !this.retried) {
        this.retried = true;
        this.again = true;
        return;
      }
    }
    this.retried = false;
    if (gone || failed) this.deps.log(`studio: ${windows.length} window(s) listed; ${gone} gone and ${failed} without a thumbnail`);
  }

  /** `recordstuff-media://window-thumb/<id>?v=<version>`: the thumbnail while it is the one listed, else 404. */
  handle(url: URL): Response {
    const id = Number(url.pathname.replace(/^\//, ""));
    const picture = Number.isSafeInteger(id) ? this.pictures.get(id) : undefined;
    if (!picture) return new Response(null, { status: 404 });
    const current = url.searchParams.get("v") === String(picture.version);
    return new Response(new Uint8Array(picture.jpeg), {
      headers: { "content-type": "image/jpeg", "cache-control": current ? "max-age=31536000, immutable" : "no-cache" },
    });
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
