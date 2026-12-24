import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { moveTarget } from "./move-target";

it.each(["ino", "dev"] as const)("distinguishes adjacent %s values that round to the same Number", async field => {
  // Model a case-sensitive volume with two existing entries and force the path check to agree.
  // Only an exact comparison of the device and file IDs can distinguish them in this test.
  const read = fs.lstat;
  const stat = vi.spyOn(fs, "lstat").mockImplementation(async (file, options) => {
    const info = await read(import.meta.filename, options);
    const id = file === "Talk" ? 2n ** 53n : 2n ** 53n + 1n;
    info[field] = options?.bigint ? id : Number(id);
    return info;
  });
  const canonical = vi.spyOn(fs, "realpath").mockResolvedValue("Talk");
  try {
    expect(await moveTarget("Talk", "talk")).toBe("taken");
  } finally {
    stat.mockRestore();
    canonical.mockRestore();
  }
});

it.each([
  ["Κόσμος.mp4", "ΚΌΣΜΟΣ.mp4", "Κόσμος.mp4", "case-only"],
  ["Talk.mp4", "talk.mp4", "talk.mp4", "taken"],
])("checks the on-disk spelling when %s and %s have identical IDs", async (from, to, resolved, expected) => {
  // Simulate a case-insensitive alias and two hard links on a case-sensitive volume.
  const info = await fs.lstat(import.meta.filename, { bigint: true });
  const stat = vi.spyOn(fs, "lstat").mockResolvedValue(info);
  const canonical = vi.spyOn(fs, "realpath").mockImplementation(async file => file === from ? from : resolved);
  try {
    expect(await moveTarget(from, to)).toBe(expected);
  } finally {
    stat.mockRestore();
    canonical.mockRestore();
  }
});

it("recognizes a taken category name while preparing a child recording's edit", async () => {
  const stat = vi.spyOn(fs, "lstat").mockRejectedValueOnce(Object.assign(new Error("not a directory"), { code: "ENOTDIR" }));
  try {
    expect(await moveTarget("Clips/child.mp4", "Taken/child.mp4")).toBe("taken");
  } finally { stat.mockRestore(); }
});
