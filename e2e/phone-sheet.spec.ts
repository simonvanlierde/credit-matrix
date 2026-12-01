import { expect, type Page, test } from "@playwright/test";
import { asReturningVisitor } from "./helpers";

/**
 * Tab through the page and list each main-content tab stop the fixed bottom
 * sheet covers, fully or in part (WCAG 2.4.11).
 */
async function obscuredStops(page: Page, steps: number) {
  const hits: string[] = [];
  for (let i = 0; i < steps; i++) {
    await page.keyboard.press("Tab");
    const hit = await page.evaluate(() => {
      const active = document.activeElement;
      const sheet = document.getElementById("inspector");
      if (!active || active === document.body || !sheet || sheet.contains(active)) return null;
      const box = active.getBoundingClientRect();
      const cover = sheet.getBoundingClientRect();
      if (box.height === 0) return null;
      const covered = Math.min(box.bottom, cover.bottom) - Math.max(box.top, cover.top);
      return covered > 0
        ? `${active.tagName} ${active.getAttribute("aria-label") ?? active.textContent?.slice(0, 40)}`
        : null;
    });
    if (hit) hits.push(hit);
  }
  return hits;
}

const toggleOf = (page: Page) => page.getByRole("button", { name: "Show or hide the panel" });

test.describe("Phone inspector sheet", () => {
  test.beforeEach(async ({ page }) => {
    await asReturningVisitor(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("button", { name: "Load sample data" }).click();
  });

  test("Escape from inside the open sheet closes it and leaves focus on the toggle", async ({ page }) => {
    await page.getByRole("tab", { name: "Statement", exact: true }).click();
    await page.getByRole("button", { name: "Copy statement" }).focus();
    await page.keyboard.press("Escape");
    await expect(toggleOf(page)).toHaveAttribute("aria-expanded", "false");
    await expect(toggleOf(page)).toBeFocused();
  });

  test("closes when focus moves to the page, and hides no tab stop open or closed", async ({ page }) => {
    await page.locator("body").click({ position: { x: 5, y: 70 } });
    expect(await obscuredStops(page, 150)).toEqual([]);

    await page.getByRole("tab", { name: "Statement", exact: true }).click();
    await expect(toggleOf(page)).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("textbox", { name: "New author names or ORCID iD" }).focus();
    await expect(toggleOf(page)).toHaveAttribute("aria-expanded", "false");

    await page.getByRole("tab", { name: "Statement", exact: true }).click();
    await page.locator("body").click({ position: { x: 5, y: 70 } });
    expect(await obscuredStops(page, 120)).toEqual([]);
  });

  test("leaves the last of the page above the closed sheet", async ({ page }) => {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const { lastBottom, sheetTop } = await page.evaluate(() => {
      const sheet = document.getElementById("inspector");
      const main = document.getElementById("main-content");
      if (!sheet || !main) throw new Error("expected the workspace");
      const shown = [...main.querySelectorAll<HTMLElement>("button, a, input, select, textarea, p, h2, h3")].filter(
        (element) => !sheet.contains(element) && element.offsetParent,
      );
      return {
        lastBottom: shown.at(-1)?.getBoundingClientRect().bottom ?? Number.POSITIVE_INFINITY,
        sheetTop: sheet.getBoundingClientRect().top,
      };
    });
    expect(lastBottom).toBeLessThanOrEqual(sheetTop);
  });

  test("rings the toggle for the guide's Copy step while the sheet is closed", async ({ page }) => {
    await page.evaluate(() => {
      document.documentElement.dataset.guide = "copy";
    });
    const ringed = page.locator('[data-guide-target="copy"]:visible');
    await expect(ringed).toHaveCount(1);
    await expect(ringed).toHaveAccessibleName("Show or hide the panel");
    await toggleOf(page).click();
    await expect(ringed).toHaveAccessibleName("Copy statement");
  });

  test("caps the open sheet on a phone held sideways", async ({ page }) => {
    await page.setViewportSize({ width: 667, height: 375 });
    await page.getByRole("tab", { name: "Statement", exact: true }).click();
    const sheet = await page.locator("#inspector").boundingBox();
    // Uncapped it took 290 of 375 px, leaving 21 px of page under the header.
    expect(sheet?.height).toBeLessThanOrEqual(375 * 0.55);
  });
});

test("keeps the welcome dialog's focus in view on a small phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/#getting-started");
  const dialog = page.locator("dialog#getting-started");
  await expect(dialog).toBeVisible();
  // Polled: the dialog scales in, so its first frames measure short.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const dlg = document.querySelector("dialog#getting-started");
        const focused = document.activeElement;
        const title = document.getElementById("getting-started-title");
        if (!dlg || !focused || !title) throw new Error("expected the welcome dialog");
        const box = dlg.getBoundingClientRect();
        const at = focused.getBoundingClientRect();
        return {
          visible: at.top >= box.top && at.bottom <= box.bottom,
          titleShown: title.getBoundingClientRect().top >= box.top,
        };
      }),
    )
    .toEqual({ visible: true, titleShown: true });
});
