// biome-ignore lint/correctness/noNodejsModules: Playwright tests run in Node.
import { readdirSync, readFileSync } from "node:fs";
// biome-ignore lint/correctness/noNodejsModules: Playwright tests run in Node.
import path from "node:path";
// biome-ignore lint/correctness/noNodejsModules: Playwright tests run in Node.
import process from "node:process";
import { parsePoFile } from "@lingui/format-po";
import { expect, type Page, test } from "@playwright/test";
import { seedStorage } from "./helpers";

/**
 * Interface messages live in the app (`src/locales`), not in core: they are
 * chrome, not domain logic, and core stays dependency-free.
 *
 * These guard the failure modes the catalogs actually have — a locale the
 * picker offers but cannot load, a key left behind by a rename, a translated
 * proper noun, malformed ICU, and a dropped placeholder.
 */
const MESSAGES_DIR = path.join(process.cwd(), "src", "locales");

const read = (locale: string): Record<string, string> =>
  Object.fromEntries(
    parsePoFile(readFileSync(path.join(MESSAGES_DIR, locale, "messages.po"), "utf8"))
      .items.filter(({ obsolete }) => !obsolete)
      .map(({ msgid, msgstr }) => [msgid, msgstr[0] ?? ""]),
  );

const EN = read("en");
const LOCALES = readdirSync(MESSAGES_DIR).filter((f: string) => !f.includes("."));
const TRANSLATED = LOCALES.filter((l: string) => l !== "en");

/**
 * Placeholder names an ICU message declares: {name}, {count, plural, ...}.
 * A brace that opens a plural or select branch ("other {blank}") is text, not a placeholder.
 */
function placeholders(s: string): Set<string> {
  const names = new Set<string>();
  // One entry per open brace: does it open a plural/select argument, whose next braces are branches?
  const stack: boolean[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "}") stack.pop();
    if (s[i] !== "{") continue;
    if (stack.at(-1)) {
      stack.push(false);
      continue;
    }
    const match = /^\{\s*(\w+)\s*(?:\}|,\s*(\w+))/.exec(s.slice(i));
    if (match?.[1]) names.add(match[1]);
    stack.push(["plural", "select", "selectordinal"].includes(match?.[2] ?? ""));
  }
  return names;
}

test.describe("interface messages", () => {
  /**
   * Key sets must match English exactly, in both directions.
   *
   * Extra keys are a rename that rotted. Missing keys are subtler: they fall
   * back to English, so the app still works and nobody notices one corner of
   * the interface quietly staying English. Enforcing both means adding a
   * string to en/messages.po is a visible, deliberate translation task.
   */
  test("matches English key for key, in both directions", () => {
    for (const locale of TRANSLATED) {
      const keys = Object.keys(read(locale));
      const unknown = keys.filter((key) => !(key in EN));
      const missing = Object.keys(EN).filter((key) => !keys.includes(key));
      expect(unknown, `${locale}/messages.po has keys absent from en/messages.po`).toEqual([]);
      expect(missing, `${locale}/messages.po is missing keys that en/messages.po defines`).toEqual([]);
    }
  });

  test("translates every string except the listed untranslatables", () => {
    // Identical to English is legitimate only for these: cognates, brand and
    // format names, or an identifier. Anything else is untranslated prose
    // that a missing-key check cannot see. Value: the locales where it applies.
    const SAME_AS_ENGLISH: Record<string, string[]> = {
      a11yOrcidInput: ["*"], // "ORCID iD" is the registry's name for it
      censusSeriesOpenAlex: ["*"], // the index's name
      censusSeriesCensus: ["nl"], // "census" is also Dutch
      heatmapLabel: ["de", "fr", "it", "nl"], // loanword in use
      heatmapLayout: ["de"], // "Layout" is also used in German.
      docsTitle: ["fr"], // "Documentation" is the French word too.
      heatmapOrientation: ["fr"], // "Orientation" has the same spelling in French.
      coauthorName: ["de"],
      aboutVersion: ["de", "fr"],
      colorOrange: ["de", "fr"],
      colorLabel: ["es"],
      tabTeam: ["de", "it", "nl"],
      stepContributions: ["fr"],
      privacy: ["it", "nl"],
      markerNo: ["es", "it"],
    };
    for (const locale of TRANSLATED) {
      const same = Object.entries(read(locale))
        .filter(([key, value]) => value === EN[key])
        .map(([key]) => key)
        .filter((key) => !(SAME_AS_ENGLISH[key] ?? []).some((l) => l === "*" || l === locale));
      expect(same, `${locale}/messages.po still has English text for these keys`).toEqual([]);
    }
  });

  test("never ships an empty string, which would render as a blank control", () => {
    for (const locale of LOCALES) {
      const blank = Object.entries(read(locale))
        .filter(([, value]) => value.trim() === "")
        .map(([key]) => key);
      expect(blank, `${locale}/messages.po has blank values`).toEqual([]);
    }
  });

  test("keeps product and format names untranslated", () => {
    // A submission system will not accept a translated "ORCID" or "CRediT".
    for (const locale of TRANSLATED) {
      for (const [key, value] of Object.entries(read(locale))) {
        for (const term of ["ORCID", "CRediT"]) {
          if (EN[key]?.includes(term)) {
            expect(value, `${locale}.${key} dropped "${term}"`).toContain(term);
          }
        }
      }
    }
  });

  test("balances ICU braces, so a malformed plural cannot reach the runtime", () => {
    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(read(locale))) {
        const open = (value.match(/\{/g) ?? []).length;
        const close = (value.match(/\}/g) ?? []).length;
        expect(open, `${locale}.${key} has unbalanced ICU braces: ${value}`).toBe(close);
      }
    }
  });

  test("keeps every placeholder English declares", () => {
    // Dropping {name} from a translation silently loses the contributor's name.
    for (const locale of TRANSLATED) {
      for (const [key, value] of Object.entries(read(locale))) {
        for (const name of placeholders(EN[key] ?? "")) {
          expect(placeholders(value), `${locale}.${key} dropped {${name}}`).toContain(name);
        }
        // Dropping <link> keeps the words but silently loses the link.
        const tags = (text: string) => [...text.matchAll(/<(\w+)>/g)].map(([, tag]) => tag).sort();
        expect(tags(value), `${locale}.${key} changed its rich-text tags`).toEqual(tags(EN[key] ?? ""));
      }
    }
  });
});

/**
 * The catalog checks above are static. This renders the app in a non-English
 * locale, which nothing else does: every other spec runs in English, so a
 * broken ICU message, a locale chunk that fails to load, or a provider wired to
 * the wrong locale would pass the whole suite and only surface for a real user.
 */
test.describe("rendering a non-English locale", () => {
  const seed = (page: Page, uiLocale: string, outputLocale: string) =>
    seedStorage(page, { authors: [], welcomeSeen: true, uiLocale, outputLocale });

  test("translates the interface and declares the document language", async ({ page }) => {
    await seed(page, "nl", "nl");
    await page.goto("/");

    // A translated string that only exists in the Dutch catalog.
    await expect(page.getByRole("button", { name: "Voorbeeldgegevens laden" })).toBeVisible();
    // Screen readers pick pronunciation from this; "en" here would be a lie.
    await expect(page.locator("html")).toHaveAttribute("lang", "nl");
  });

  test("keeps the statement in the output language when the two differ", async ({ page }) => {
    await seed(page, "nl", "en");
    await page.goto("/");
    await page.getByRole("button", { name: "Voorbeeldgegevens laden" }).click();

    // Interface Dutch, document declared Dutch...
    await expect(page.locator("html")).toHaveAttribute("lang", "nl");
    // ...but the statement is English and says so, so a screen reader switches.
    const statement = page.locator("section[lang]");
    await expect(statement).toHaveAttribute("lang", "en");
    await expect(statement).toContainText("Conceptualization");
  });

  test("no raw message key leaks into the rendered page", async ({ page }) => {
    // NOTE: this does not exercise the English-fallback path — every key is
    // translated (the parity test above enforces it), so the fallback never
    // runs here. It only catches a raw key rendered as text. The prefix list
    // is best-effort; extend it when a new key family appears.
    await seed(page, "nl", "nl");
    await page.goto("/");
    // textContent also covers sr-only text; any inline script is part of it, and has no such keys.
    const visible = await page.locator("body").textContent();
    // A raw key leaking into the page is the failure this guards against.
    expect(visible).not.toMatch(/\b(a11y|ann|err|dnd|step|bulk)[A-Z]\w+/);
  });
});
