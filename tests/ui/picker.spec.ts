/**
 * The window picker in a hidden host (plan 103, step 3, D3; the card since 2026-12-01): the production `WindowPicker`, its
 * overlays, preload and page, over windows the test lists. Hovering outlines the window under the pointer with a card at
 * its centre, a browser adds the tab hint, a click on the window or its card picks it and closes the overlays, Esc
 * cancels, and a click on the desktop does nothing (2026-12-02). Whether
 * the overlays draw over real apps, take the keys from them and never reach a recording is the desktop round's (step 8).
 */
import { test, expect, type Launched } from "./fixtures";
import type { Page } from "@playwright/test";

let host: Launched;
test.beforeEach(async ({ launchPicker }) => { host = await launchPicker(); });

const open = async (): Promise<Page> => {
  const waiting = host.page("picker.html");
  await host.evaluate(h => { h.start(); });
  const page = await waiting;
  await page.waitForLoadState("domcontentloaded");
  return page;
};
const label = (page: Page) => page.locator(".picker-card");
const outline = (page: Page) => page.locator(".picker-outline");

test("P01 hovering a window outlines it with its app, title and how to pick, and a browser adds the tab hint", async () => {
  const page = await open();
  await page.mouse.move(100, 220);
  await expect(outline(page)).toHaveAttribute("data-window", "101");
  await expect(label(page)).toContainText("Notes — Shopping");
  await expect(label(page)).toContainText("Notes");
  await expect(label(page)).toContainText("Click to record");
  await expect(label(page)).toContainText("Esc to cancel");
  await expect(label(page)).not.toContainText("drag it out");
  // Where they overlap, the window in front wins; beyond the front one, the one behind.
  await page.mouse.move(350, 300);
  await expect(outline(page)).toHaveAttribute("data-window", "101");
  await page.mouse.move(600, 450);
  await expect(outline(page)).toHaveAttribute("data-window", "202");
  await expect(label(page)).toContainText("To record one tab, drag it out into its own window");
  // Over the desktop nothing is drawn.
  await page.mouse.move(900, 900);
  await expect(outline(page)).toHaveCount(0);
  await expect(label(page)).toHaveCount(0);
});

test("P02 a click on the window under the pointer, away from its card, picks it, remembers it and closes every overlay; a click on the desktop does nothing", async () => {
  const page = await open();
  await page.mouse.click(900, 900);
  // A press on the desktop released on a window is a drag, not a click on it (review pass 1).
  await page.mouse.down();
  await page.mouse.move(600, 450);
  await page.mouse.up();
  expect(await host.evaluate(h => ({ results: h.results, open: h.overlays().length }))).toEqual({ results: [], open: 1 });
  await expect(outline(page)).toHaveAttribute("data-window", "202");
  const card = (await label(page).boundingBox())!;
  const away = { x: card.x - 20 > 300 ? card.x - 20 : card.x + card.width + 20, y: card.y + card.height + 30 };
  await page.mouse.move(away.x, away.y);
  await expect(outline(page)).toHaveAttribute("data-window", "202");
  await page.mouse.click(away.x, away.y);
  await expect.poll(() => host.evaluate(h => h.results)).toEqual([{ picked: 202 }]);
  expect(await host.evaluate(h => ({ chosen: h.chosen, open: h.overlays().length }))).toEqual({ chosen: [202], open: 0 });
});

test("P06 a click on the card picks the card's window", async () => {
  const page = await open();
  await page.mouse.move(600, 450);
  await expect(outline(page)).toHaveAttribute("data-window", "202");
  // Moving onto the card keeps its window shown, and a click there picks it.
  await label(page).hover();
  await expect(outline(page)).toHaveAttribute("data-window", "202");
  await label(page).click();
  await expect.poll(() => host.evaluate(h => h.results)).toEqual([{ picked: 202 }]);
  expect(await host.evaluate(h => ({ chosen: h.chosen, open: h.overlays().length }))).toEqual({ chosen: [202], open: 0 });
});

test("P03 Esc cancels with its reason, remembering nothing and closing every overlay", async () => {
  const page = await open();
  await page.mouse.move(100, 220);
  await expect(outline(page)).toHaveCount(1);
  // Only the key's press: the overlay closes on it, before a release could reach the page.
  await page.keyboard.down("Escape");
  await expect.poll(() => host.evaluate(h => h.results)).toEqual([{ kind: "cancelled", reason: "esc" }]);
  expect(await host.evaluate(h => ({ chosen: h.chosen, open: h.overlays().length }))).toEqual({ chosen: [], open: 0 });
});

test("P04 the label speaks the app's language", async () => {
  await host.evaluate(h => { h.setLanguage("zh-TW"); });
  const page = await open();
  await page.mouse.move(600, 450);
  await expect(label(page)).toContainText("點一下開始錄影");
  await expect(label(page)).toContainText("按 Esc 取消");
  await expect(label(page)).toContainText("想只錄一個分頁？把分頁拖出來成為新視窗");
});

test("P05 the card stays wholly inside the display for a window at its right edge", async () => {
  const page = await open();
  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await page.mouse.move(size.width - 60, 650);
  await expect(outline(page)).toHaveAttribute("data-window", "303");
  await expect(label(page)).toBeVisible();
  const box = (await label(page).boundingBox())!;
  expect(box.x, "left edge inside").toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, "right edge inside").toBeLessThanOrEqual(size.width);
  expect(box.y + box.height, "bottom edge inside").toBeLessThanOrEqual(size.height);
});
