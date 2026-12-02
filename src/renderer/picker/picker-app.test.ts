import { describe, expect, it } from "vitest";
import { cardPosition } from "./picker-app";

const window = (x: number, y: number, width = 800, height = 600) => ({ id: 1, app: "Notes", title: "t", browser: false, x, y, width, height });
const card = { width: 300, height: 120 };
const viewport = { width: 1920, height: 1080 };

describe("cardPosition (plan 103, the card since 2026-12-01)", () => {
  it("sits at the centre of the window under the pointer", () => {
    expect(cardPosition(window(100, 300), card, viewport)).toEqual({ left: 350, top: 540 });
  });

  it("stays wholly inside the display for a window past an edge or smaller than the card", () => {
    expect(cardPosition(window(1800, 300), card, viewport)).toEqual({ left: 1612, top: 540 });
    expect(cardPosition(window(-700, 1000), card, viewport)).toEqual({ left: 8, top: 952 });
    expect(cardPosition(window(500, 500, 100, 60), card, viewport)).toEqual({ left: 400, top: 470 });
  });
});
