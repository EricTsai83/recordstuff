import { describe, expect, it } from "vitest";
import { labelPosition } from "./picker-app";

const window = (x: number, y: number) => ({ id: 1, app: "Notes", title: "t", browser: false, x, y, width: 800, height: 600 });
const label = { width: 300, height: 80 };
const viewport = { width: 1920, height: 1080 };

describe("labelPosition (plan 103, step 3; review pass 1, F2)", () => {
  it("sits above the window's top-left when there is room, else inside its top-left corner", () => {
    expect(labelPosition(window(100, 300), label, viewport)).toEqual({ left: 108, top: 212 });
    expect(labelPosition(window(100, 40), label, viewport)).toEqual({ left: 108, top: 48 });
  });

  it("stays wholly inside the display for a window at its right or bottom edge, or reaching past its left", () => {
    expect(labelPosition(window(1800, 300), label, viewport)).toEqual({ left: 1612, top: 212 });
    expect(labelPosition(window(-500, 1050), label, viewport)).toEqual({ left: 8, top: 962 });
  });
});
