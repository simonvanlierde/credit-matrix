import { expect, test } from "@playwright/test";
import data from "../public/data/census.json";
import { asReturningVisitor, scan } from "./helpers";

test.describe("CRediT census page", () => {
  test.beforeEach(async ({ page }) => {
    await asReturningVisitor(page);
  });

  test("is linked from the header at every width and from the Published practice tab", async ({ page }) => {
    // Below lg the brand menu shows it as a row.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("heading", { name: "CRediT Matrix" }).getByRole("button").click();
    await expect(page.getByRole("dialog").getByRole("link", { name: "CRediT census", exact: true })).toHaveAttribute(
      "href",
      "/census",
    );
    // From lg the nav shows the labelled link.
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.keyboard.press("Escape");
    const navLink = page.getByRole("banner").getByRole("link", { name: "CRediT census" });
    await expect(navLink).toBeVisible();
    await expect(navLink.getByText("CRediT census")).toBeVisible();
    // From xl it stays visible.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(navLink.getByText("CRediT census")).toBeVisible();

    await page.getByRole("tab", { name: "Published practice" }).click();
    await page
      .getByRole("tabpanel", { name: "Published practice" })
      .getByRole("link", { name: /CRediT census/ })
      .click();
    await expect(page).toHaveURL(/\/census\/?$/);

    await expect(page.getByRole("heading", { name: "CRediT census", exact: true })).toBeVisible();
    await expect(page.getByText("How well does the model read statements?")).toBeVisible();
    await expect(page.getByText("0.97 F1 for author–role pairs in CRediT wording")).toBeVisible();
    await expect(page.getByText(data.snapshot, { exact: true })).toBeVisible();
    await expect(page.getByText(data.dataset_version, { exact: true })).toBeVisible();
    await expect(page.getByText(data.openalex_sources ?? "", { exact: true })).toBeVisible();
    await expect(page.getByRole("img", { name: "Explicit CRediT use" })).toBeVisible();
    // Role names come from the CRediT catalog, not the census slugs.
    await expect(page.getByRole("rowheader", { name: "Writing – review & editing" })).toBeVisible();
    await expect(page.getByText(data.publishers[0]?.publisher ?? "")).toBeVisible();
    // The page holds no draft, so the header offers no draft actions.
    await expect(page.getByRole("button", { name: "Import" })).toBeHidden();

    await page.getByText("Show as a table").first().click();
    await expect(page.getByRole("region", { name: "CRediT use by year, as a table" })).toBeVisible();
  });

  test("shows the overlap and the lookup denominator", async ({ page }) => {
    await page.goto("/census");
    const format = new Intl.NumberFormat("en");
    const { queried, eligible } = data.openalex_lookups;
    await expect(page.getByRole("img", { name: "Overlap with OpenAlex" })).toBeVisible();
    await expect(page.getByText("Articles with roles in both sources", { exact: true }).first()).toBeVisible();
    await expect(
      page.getByText(
        `${format.format(queried)} of ${format.format(eligible)} articles with census roles and a queryable DOI`,
      ),
    ).toBeVisible();
  });

  test("says how it reads statements, with links to the code and the model card", async ({ page }) => {
    await page.goto("/census");
    const how = page.getByRole("region", { name: "How the census reads statements" });
    await expect(how.getByRole("heading", { name: "How the census reads statements" })).toBeVisible();
    await expect(how.getByRole("link", { name: /Census methods and code/ })).toHaveAttribute(
      "href",
      "https://github.com/simonvanlierde/credit-matrix/tree/main/census",
    );
    await expect(how.getByRole("link", { name: /Model card and evaluation/ })).toHaveAttribute(
      "href",
      "https://github.com/simonvanlierde/credit-matrix/blob/main/census/MODEL_CARD.md",
    );
  });

  test("scrolls inside its pane on a desktop, not as a page", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/census");
    await expect(page.getByRole("img", { name: "Explicit CRediT use" })).toBeVisible();
    const extra = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    expect(extra).toBeLessThanOrEqual(2);
  });

  for (const scheme of ["light", "dark"] as const) {
    test(`has no detectable violations (${scheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto("/census");
      await expect(page.getByRole("img", { name: "Explicit CRediT use" })).toBeVisible();
      // Open the tables, so their contents are scanned too.
      for (const summary of await page.getByText("Show as a table").all()) await summary.click();
      expect((await scan(page)).violations).toEqual([]);
    });
  }

  test("has no detectable violations on a phone", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/census");
    await expect(page.getByRole("img", { name: "Explicit CRediT use" })).toBeVisible();
    // Below sm the byline table gives way to one block per role, each place labelled.
    await expect(page.getByRole("region", { name: "Roles by place in the byline" })).toBeHidden();
    await expect(page.getByText("Middle authors").first()).toBeVisible();
    expect((await scan(page)).violations).toEqual([]);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
});
