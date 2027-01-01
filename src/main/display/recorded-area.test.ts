import { expect, it } from "vitest";
import { RecordedArea } from "./recorded-area";
import type { SystemUiChoice } from "../../shared/system-ui";

const DISPLAY = { id: 7, bounds: { x: 100, y: 0, width: 1001, height: 800 }, workArea: { x: 100, y: 30, width: 1001, height: 700 }, scaleFactor: 1 };

function setup(hide: Partial<SystemUiChoice> = {}, platform: NodeJS.Platform = "darwin") {
  const lines: string[] = [];
  const area = new RecordedArea({ platform, displays: () => [DISPLAY], toPhysical: ({ x, y }) => ({ x: x * 1.5, y: y * 1.5 }),
    hide: () => ({ menuBar: false, dock: false, desktop: false, ...hide }), log: (line) => lines.push(line) });
  return { area, lines };
}

it("keeps the size the last recording took: the whole display made even, or what is left without a hidden part's strip", () => {
  const whole = setup();
  expect(whole.area.start("7")).toEqual({ hide: { menuBar: false, dock: false, desktop: false } });
  expect(whole.area.last).toEqual({ display: "7", width: 1002, height: 800 });
  const cut = setup({ menuBar: true });
  const { crop } = cut.area.start("7");
  expect(crop).toMatchObject({ y: 30, height: 770 });
  expect(cut.area.last).toEqual({ display: "7", width: crop!.width, height: crop!.height });
  expect(cut.lines).toHaveLength(1);
});

it("forgets it when the next recording's display is not found, and hides nothing off macOS", () => {
  const { area } = setup();
  area.start("7");
  area.start("8");
  expect(area.last).toBeUndefined();
  const windows = setup({ menuBar: true, dock: true }, "win32").area;
  expect(windows.start("7")).toEqual({ hide: { menuBar: false, dock: false, desktop: false } });
  expect(windows.last).toBeUndefined();
});

it("says what the displays keep only while a part that keeps a strip is hidden", () => {
  expect(setup().area.strips()).toBeNull();
  expect(setup({ desktop: true }).area.strips()).toBeNull();
  expect(setup({ dock: true }).area.strips()).toEqual([[7, DISPLAY.bounds, DISPLAY.workArea, 1]]);
});

it("gives a display's centre in the system's own pixels", () => {
  expect(setup({}, "win32").area.centre("7")).toEqual({ x: 900, y: 600 });
  expect(setup().area.centre("8")).toBeUndefined();
});
