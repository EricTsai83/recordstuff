import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ BrowserWindow: class {}, app: {}, screen: {} }));

const { menuWidth } = await import("./sources-popup");

describe("menuWidth", () => {
  it("measures a heading at the smaller header font, so a long one does not push the menu off centre", () => {
    // Measured on macOS 26 (2026-12-05): this heading drew the menu 296 points wide.
    const heading = { label: "“文字編輯 — SourceTest.txt” is no longer open.", header: true };
    expect(Math.abs(menuWidth([heading, { label: "內建Retina顯示器 — Default" }]) - 296)).toBeLessThan(12);
    expect(menuWidth([{ ...heading, header: false }])).toBeGreaterThan(menuWidth([heading]));
  });

  it("counts East Asian characters double but not curly quotes or dashes, and never goes below a menu's least width", () => {
    expect(menuWidth([{ label: "顯示器" }])).toBe(menuWidth([{ label: "abcdef" }]));
    expect(menuWidth([{ label: "“—”" }])).toBe(menuWidth([{ label: "abc" }]));
    expect(menuWidth([{ label: "Hi" }])).toBe(160);
  });
});
