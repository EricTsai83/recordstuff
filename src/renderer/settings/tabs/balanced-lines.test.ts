import { describe, expect, it } from "vitest";
import { balancedLines } from "./balanced-lines";

describe("balancedLines (the Studio's sources, 2026-12-03)", () => {
  const six = [120, 110, 110, 100, 120, 130];

  it("keeps every source on one line while they fit", () => {
    expect(balancedLines(six, 800, 6)).toEqual([]);
  });

  it("splits them evenly, never leaving one alone, once one line is too narrow", () => {
    // 690 + 30 of gaps would fit five on the first line and leave the sixth alone.
    expect(balancedLines(six, 700, 6)).toEqual([3]);
  });

  it("takes three lines of two where three a line do not fit", () => {
    expect(balancedLines(six, 300, 6)).toEqual([2, 4]);
  });

  it("puts the extra one on the first line for an odd count", () => {
    expect(balancedLines([100, 100, 100, 100, 100], 420, 6)).toEqual([3]);
  });

  it("lets lines differ by one, the fuller first as far as the widths allow, never one beside lines of two", () => {
    expect(balancedLines([100, 100, 100, 100, 100, 100, 100], 320, 6)).toEqual([3, 5]);
    expect(balancedLines([100, 100, 100, 100, 100, 100, 100], 220, 6)).toEqual([1, 2, 3, 4, 5, 6]);
    // The first two too wide to share a line with a third: two, then three.
    expect(balancedLines([150, 150, 100, 100, 100], 320, 6)).toEqual([2]);
    // The last two too wide to pair, so two, two, one and one is not taken: one a line.
    expect(balancedLines([100, 100, 100, 100, 200, 200], 300, 6)).toEqual([1, 2, 3, 4, 5]);
  });

  it("does not take a line wider than the room by a fraction of a pixel, which the browser would wrap (review S1)", () => {
    expect(balancedLines([100.25, 100.25, 100.25], 312.7, 6)).toEqual([1, 2]);
    expect(balancedLines([100.25, 100.25, 100.25], 312.75, 6)).toEqual([]);
  });

  it("gives each its own line when not even two fit, and answers nothing for none", () => {
    expect(balancedLines(six, 150, 6)).toEqual([1, 2, 3, 4, 5]);
    expect(balancedLines([], 100, 6)).toEqual([]);
  });
});
