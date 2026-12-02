/**
 * The window picker in a hidden host (plan 103, step 3, D3; the card since 2026-12-01): the production `WindowPicker`, its
 * overlays, preload and page, over windows the test lists. Hovering outlines the window under the pointer with a card at
 * its centre, a browser adds the tab hint, the card's button picks it and closes the overlays, Esc cancels,
 * and a click anywhere else does nothing. Whether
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
const record = (page: Page) => page.getByRole("button", { name: /Record this window|錄這個視窗/ });
const outline = (page: Page) => page.locator(".picker-outline");

test("P01 hovering a window outlines it with its app, title and how to pick, and a browser adds the tab hint", async () => {
  const page = await open();
  await page.mouse.move(100, 220);
  await expect(outline(page)).toHaveAttribute("data-window", "101");
  await expect(label(page)).toContainText("Notes — Shopping");
  await expect(label(page)).toContainText("Notes");
  await expect(record(page)).toBeVisible();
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

test("P02 the card's button picks the window under the pointer, remembers it and closes every overlay; a click elsewhere does nothing", async () => {
  const page = await open();
  await page.mouse.click(900, 900);
  // A click on the window itself, away from its card, picks nothing either: only the button does (2026-12-01).
  await page.mouse.move(600, 450);
  await expect(outline(page)).toHaveAttribute("data-window", "202");
  const card = (await label(page).boundingBox())!;
  await page.mouse.click(card.x - 20 > 300 ? card.x - 20 : card.x + card.width + 20, card.y + card.height + 30);
  expect(await host.evaluate(h => ({ results: h.results, open: h.overlays().length }))).toEqual({ results: [], open: 1 });
  await page.mouse.move(600, 450);
  // Moving onto the card keeps its window shown.
  await record(page).hover();
  await expect(outline(page)).toHaveAttribute("data-window", "202");
  await record(page).click();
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
  await expect(record(page)).toHaveText("錄這個視窗");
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
