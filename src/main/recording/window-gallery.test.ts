import { describe, expect, it, vi } from "vitest";
import { WindowGallery, type WindowGalleryDeps } from "./window-gallery";
import type { WindowInfo } from "../../shared/display";
import type { WindowThumbnailAnswer } from "./native-capture-host";

const window = (id: number, title = `Window ${id}`): WindowInfo => ({
  id, pid: 500 + id, title, app: { id: "com.apple.TextEdit", name: "TextEdit", path: "/System/Applications/TextEdit.app" },
  frame: { x: 0, y: 0, width: 800, height: 600 }, order: id,
});
const picture = (id: number): WindowThumbnailAnswer => ({ type: "windowThumbnail", id, width: 1, height: 1, bgra: new Uint8Array([1, 2, 3, 255]) });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(options: { windows?: WindowInfo[]; answers?: (ids: readonly number[]) => WindowThumbnailAnswer[]; allowed?: () => boolean } = {}) {
  let windows = options.windows ?? [window(1), window(2)];
  const logs: string[] = [];
  const deps = {
    listWindows: vi.fn(async () => windows),
    thumbnails: vi.fn(async (ids: readonly number[], onThumbnail: (answer: WindowThumbnailAnswer) => void) => {
      for (const answer of options.answers?.(ids) ?? ids.map(picture)) onThumbnail(answer);
    }),
    encode: vi.fn((thumbnail: { bgra: Uint8Array }) => Buffer.from(`jpeg:${thumbnail.bgra.join(",")}`)),
    allowed: options.allowed ?? (() => true),
    changed: vi.fn(),
    log: (line: string) => logs.push(line),
  } satisfies WindowGalleryDeps;
  return { gallery: new WindowGallery(deps), deps, logs, list: (next: WindowInfo[]) => { windows = next; } };
}

describe("WindowGallery (plan 103, step 4, D4)", () => {
  it("lists the windows, then fills in each one's thumbnail, which its address serves while it is the current one", async () => {
    const { gallery, deps } = setup();
    const refreshed = gallery.refresh();
    expect(gallery.searching).toBe(true);
    await refreshed;
    expect(gallery.searching).toBe(false);
    expect(deps.thumbnails).toHaveBeenCalledWith([1, 2], expect.any(Function));
    const shown = gallery.windows;
    expect(shown.map((entry) => entry.window.id)).toEqual([1, 2]);
    expect(shown[0]!.thumbnail).toMatch(/^recordstuff-media:\/\/window-thumb\/1\?v=\d+$/);
    const served = gallery.handle(new URL(shown[0]!.thumbnail!));
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/jpeg");
    expect(served.headers.get("cache-control")).toContain("immutable");
    expect(Buffer.from(await served.arrayBuffer()).toString()).toBe("jpeg:1,2,3,255");
    // An older version's address still answers, but is not kept; an unknown window is not found.
    expect(gallery.handle(new URL("recordstuff-media://window-thumb/1?v=0")).headers.get("cache-control")).toBe("no-cache");
    expect(gallery.handle(new URL("recordstuff-media://window-thumb/9?v=1")).status).toBe(404);
    expect(gallery.find(1, 501)).toEqual(window(1));
    expect(gallery.find(1, 999), "the same id under another process is another window").toBeUndefined();
  });

  it("keeps a window's picture until its new one comes, and drops the pictures of windows no longer listed", async () => {
    const { gallery, list } = setup();
    await gallery.refresh();
    const before = gallery.windows[1]!.thumbnail;
    list([window(2), window(3)]);
    await gallery.refresh();
    expect(gallery.windows.map((entry) => entry.window.id)).toEqual([2, 3]);
    expect(gallery.windows[0]!.thumbnail).not.toBe(before);
    expect(gallery.handle(new URL("recordstuff-media://window-thumb/1?v=1")).status).toBe(404);
  });

  it("leaves a window without a picture when it is gone or could not be pictured, and says so once", async () => {
    const { gallery, logs } = setup({
      answers: () => [{ type: "windowThumbnail", id: 1, error: "gone", gone: true }, { type: "windowThumbnail", id: 2, error: "failed" }, picture(77)],
    });
    await gallery.refresh();
    expect(gallery.windows.every((entry) => entry.thumbnail === undefined)).toBe(true);
    expect(logs).toEqual(["studio: 2 window(s) listed; 1 gone and 1 without a thumbnail"]);
  });

  it("never lists while a session runs, and keeps what it had when the listing fails", async () => {
    let allowed = false;
    const { gallery, deps, logs } = setup({ allowed: () => allowed });
    await gallery.refresh();
    expect(deps.listWindows).not.toHaveBeenCalled();
    allowed = true;
    await gallery.refresh();
    deps.listWindows.mockRejectedValueOnce(new Error("the window server did not answer"));
    await gallery.refresh();
    expect(gallery.windows).toHaveLength(2);
    expect(logs).toContainEqual("studio: the windows could not be listed: the window server did not answer");
    // A session that began after the listing takes no thumbnails.
    deps.thumbnails.mockClear();
    deps.listWindows.mockImplementationOnce(async () => { allowed = false; return [window(1)]; });
    await gallery.refresh();
    expect(deps.thumbnails).not.toHaveBeenCalled();
  });

  it("runs one refresh at a time, and a refresh asked meanwhile once more after it", async () => {
    const { gallery, deps } = setup();
    let release!: () => void;
    deps.listWindows.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([window(1)]); }));
    const first = gallery.refresh();
    const second = gallery.refresh();
    expect(second).toBe(first);
    expect(deps.listWindows).toHaveBeenCalledTimes(1);
    release();
    await first;
    await flush();
    await flush();
    expect(deps.listWindows).toHaveBeenCalledTimes(2);
  });

  it("logs a thumbnail that could not be encoded and goes on with the rest", async () => {
    const { gallery, deps, logs } = setup();
    deps.encode.mockImplementationOnce(() => { throw new Error("bad bitmap"); });
    await gallery.refresh();
    expect(gallery.windows.map((entry) => entry.thumbnail === undefined)).toEqual([true, false]);
    expect(logs).toContainEqual("studio: window 1's thumbnail could not be encoded: bad bitmap");
  });

  it("takes the thumbnails again once when a Live preview's start ended them, never while a session runs (step 6, interrogate)", async () => {
    let allowed = true;
    const { gallery, deps } = setup({ allowed: () => allowed });
    deps.thumbnails.mockImplementationOnce(async (ids, onThumbnail) => {
      onThumbnail(picture(ids[0]!));
      throw new Error("a recording started before the window thumbnails were taken");
    });
    await gallery.refresh();
    await flush();
    await flush();
    expect(deps.thumbnails).toHaveBeenCalledTimes(2);
    expect(gallery.windows.every((entry) => entry.thumbnail !== undefined)).toBe(true);
    // Ended by a recording: listing is not allowed, so nothing is taken again.
    deps.thumbnails.mockClear();
    deps.thumbnails.mockImplementationOnce(async () => { allowed = false; throw new Error("a recording started"); });
    await gallery.refresh();
    await flush();
    expect(deps.thumbnails).toHaveBeenCalledTimes(1);
    // Ending again and again is retried only once.
    allowed = true;
    deps.thumbnails.mockClear();
    deps.thumbnails.mockImplementation(async () => { throw new Error("ended"); });
    await gallery.refresh();
    for (let i = 0; i < 6; i++) await flush();
    expect(deps.thumbnails).toHaveBeenCalledTimes(2);
  });
});
