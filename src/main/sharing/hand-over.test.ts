import path from "node:path";
import type { WebContents } from "electron";
import { beforeEach, expect, it, vi } from "vitest";
import { HandOver, type HandOverDeps } from "./hand-over";

const electron = vi.hoisted(() => ({
  app: { getFileIcon: vi.fn(async (file: string) => `icon of ${file}`) },
  nativeImage: { createFromBuffer: () => ({ resize: () => "thumbnail" }) },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })) },
  clipboard: {}, ClipboardItem: class {},
}));
vi.mock("electron", () => electron);

const FILE = path.resolve("/Movies/Meeting.mp4");
beforeEach(() => { electron.app.getFileIcon.mockClear(); });

function setup(handOut: HandOverDeps["sharing"]["handOut"], thumbnail?: Buffer) {
  const startDrag = vi.fn();
  const whenReady = vi.fn(async () => FILE);
  const handOver = new HandOver({
    library: { find: (id: string) => (id === "listed" ? { path: FILE } : undefined), madeThumbnail: () => thumbnail } as unknown as HandOverDeps["library"],
    sharing: { handOut, whenReady, openShare: async () => undefined } as unknown as HandOverDeps["sharing"],
    cacheRoot: "/cache", language: () => "en", focus: () => undefined, log: () => undefined,
  });
  return { handOver, whenReady, startDrag, page: { startDrag } as unknown as WebContents };
}

it("drags what the card plays, or the original, with the thumbnail made already", async () => {
  const { handOver, startDrag, page } = setup(async (_file, kind) => ({ file: `/cache/${kind}.mp4` }), Buffer.from("jpeg"));
  expect(await handOver.drag(page, "listed", false)).toBe(true);
  expect(await handOver.drag(page, "listed", true)).toBe(true);
  expect(startDrag.mock.calls).toEqual([[{ file: "/cache/video.mp4", icon: "thumbnail" }], [{ file: "/cache/original.mp4", icon: "thumbnail" }]]);
});

it("starts no drag for a version not ready, one that failed, or a recording no longer listed, and says which", async () => {
  const preparing = setup(async () => ({ preparing: true }) as never);
  expect(await preparing.handOver.drag(preparing.page, "listed", false)).toEqual({ problem: "preparing" });
  const failing = setup(async () => { throw new Error("disk"); });
  expect(await failing.handOver.drag(failing.page, "listed", false)).toEqual({ problem: "failed" });
  expect(await failing.handOver.drag(failing.page, "gone", false)).toBe(false);
  expect([preparing.startDrag.mock.calls.length, failing.startDrag.mock.calls.length]).toEqual([0, 0]);
});

it("drags Share…'s versions together or not at all, with the first one's own icon when no thumbnail is made", async () => {
  let ready = false;
  const { handOver, startDrag, page } = setup(async (_file, kind) => (kind === "original" && !ready ? { preparing: true } as never : { file: `/cache/${kind}.mp4` }));
  const kinds = ["video", "original"] as const;
  expect(await handOver.share(page, "listed", { action: "drag", kinds: [...kinds] })).toEqual({ problem: "preparing" });
  expect(startDrag).not.toHaveBeenCalled();
  ready = true;
  expect(await handOver.share(page, "listed", { action: "drag", kinds: [...kinds] })).toBe(true);
  expect(startDrag).toHaveBeenCalledWith({ file: "/cache/video.mp4", files: ["/cache/video.mp4", "/cache/original.mp4"], icon: "icon of /cache/video.mp4" });
});

it("waits for no version when no folder was chosen to save into", async () => {
  const { handOver, whenReady, page } = setup(async () => ({ file: FILE }));
  expect(await handOver.share(page, "listed", { action: "save" })).toEqual({ problem: "cancelled" });
  expect(whenReady).not.toHaveBeenCalled();
});
