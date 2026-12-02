import { act, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CREDIT_ROLES, createAuthor } from "@/core";
import { creditSlug } from "@/core/credit-roles";
import {
  type FieldNorms,
  NORM_FIELDS,
  NORMS,
  normRows,
  normsCheckProvenance,
  positionOf,
  selfPosition,
} from "@/lib/field-norms";
import { english } from "@/lib/test-messages";
import { IntlProvider } from "@/lib/translations";
import { messages as en } from "@/locales/en/messages";
import { messages as fr } from "@/locales/fr/messages";
import { useContributionStore } from "@/store/contribution-store";
import { NormsPanel } from "./NormsPanel";

describe("positionOf", () => {
  it("names the byline position the census counts", () => {
    expect(positionOf(0, 1)).toBe("single");
    expect(positionOf(0, 2)).toBe("first");
    expect(positionOf(1, 2)).toBe("last");
    expect(positionOf(1, 3)).toBe("middle");
    expect(positionOf(-1, 3)).toBeNull(); // nobody marked as you
    expect(positionOf(3, 3)).toBeNull();
  });
});

describe("selfPosition", () => {
  const katherine = createAuthor("Katherine Johnson", { id: "a" });
  const grace = createAuthor("Grace Hopper", { id: "b" });
  const tech = createAuthor("Dorothy Hodgkin", { id: "c", contributorType: "non-author" });

  it("counts the byline over authors only, as the census does", () => {
    // A non-author listed last does not make Grace a middle author.
    expect(selfPosition([katherine, grace, tech], "b")).toBe("last");
    expect(selfPosition([tech, katherine], "a")).toBe("single");
    expect(selfPosition([katherine, grace, tech], null)).toBeNull();
  });

  it("names a non-author self instead of giving a position", () => {
    expect(selfPosition([katherine, grace, tech], "c")).toBe("non-author");
  });
});

describe("normRows", () => {
  const norms: FieldNorms = {
    ...NORMS,
    // Reversed on purpose: rows follow the app's role order, not the file's.
    roles: [...NORMS.roles].reverse(),
    fields: {
      Ecology: {
        articles: 1000,
        authors: { single: 10, first: 100, middle: 100, last: 100 },
        shares: {
          single: null,
          first: [0.5, ...Array(13).fill(0)],
          middle: Array(14).fill(0),
          last: Array(14).fill(0),
        },
      },
    },
  };

  it("maps each role by its slug, in the app's role order", () => {
    const rows = normRows("Ecology", norms);
    expect(rows?.map((row) => row.role)).toEqual(CREDIT_ROLES.map((role) => role.name));
    expect(rows?.at(-1)).toEqual({
      role: "Writing – review & editing",
      shares: { single: null, first: 0.5, middle: 0, last: 0 },
    });
  });

  it("has nothing for no field or one the file does not hold", () => {
    expect(normRows(null, norms)).toBeNull();
    expect(normRows("Astrology", norms)).toBeNull();
  });

  it("holds every role for every field in the committed file", () => {
    expect(NORM_FIELDS.length).toBeGreaterThan(0);
    for (const field of NORM_FIELDS) {
      expect(NORMS.fields[field]?.articles).toBeGreaterThanOrEqual(NORMS.min_articles);
      for (const row of normRows(field) ?? []) {
        for (const share of Object.values(row.shares)) {
          if (share !== null) expect(share).toBeGreaterThanOrEqual(0);
        }
      }
    }
    // A renamed slug on either side would leave a row of dashes.
    expect(NORMS.roles).toEqual(CREDIT_ROLES.map((role) => creditSlug(role.url)));
  });
});

it("reports the applied run and sample of a rebuilt hand check", () => {
  const snapshot = { ...NORMS, code_commit: "new", checked_sample: "oa-2026-11-human-a", checked_encoder: "other-run" };
  expect(normsCheckProvenance(snapshot)).toEqual({ sample: "oa-2026-11-human-a", encoder: "other-run" });
  expect(normsCheckProvenance({ ...NORMS, checked_sample: null, checked_encoder: null })).toEqual({
    sample: null,
    encoder: null,
  });
});

describe("NormsPanel", () => {
  function renderPanel(locale = "en", messages: typeof en = en) {
    render(
      <IntlProvider locale={locale} messages={messages}>
        <NormsPanel />
      </IntlProvider>,
    );
  }

  it("shows the field's shares as a table, marks your column, and leaves the grid alone", () => {
    const field = NORM_FIELDS[0] ?? "";
    act(() => {
      const store = useContributionStore.getState();
      store.createDraft();
      for (const name of ["Katherine Johnson", "Grace Hopper", "Dorothy Hodgkin"]) store.addAuthor(name);
      const last = useContributionStore.getState().authors[2];
      if (last) store.setSelfId(last.id);
      store.setNormsField(field);
    });
    const before = useContributionStore.getState().authors;
    renderPanel();

    const table = screen.getByRole("table", { name: english.normsCaption });
    expect(within(table).getAllByRole("row")).toHaveLength(15);
    expect(within(table).getByRole("columnheader", { name: /Last\s*You/ })).toBeTruthy();
    expect(screen.getByText("Your position in this draft: last author.")).toBeTruthy();
    const checked = screen.getByText(/A person checked/).textContent;
    const exact = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 }).format(
      NORMS.checked_exact ?? 0,
    );
    expect(checked).toContain(`matched in ${exact}`);
    expect(checked).toContain("2022–2026 articles with a DOI");
    expect(checked).toContain("ettin-68m-onepass-b8-s2");
    const articles = (NORMS.fields[field]?.articles ?? 0).toLocaleString("en");
    const coverage = screen.getByText(new RegExp(`^${articles} open-access research articles`));
    // A translated field name needs no lang of its own.
    expect(coverage.textContent).toContain(field);
    expect(coverage.querySelector("[lang]")).toBeNull();
    // Context only: showing the norms writes nothing to the roster.
    expect(useContributionStore.getState().authors).toBe(before);
  });

  it("translates the field name in the UI language", () => {
    act(() => useContributionStore.getState().setNormsField("Medicine"));
    renderPanel("fr", fr);
    expect(screen.getByText(/en libre accès en Médecine avec/)).toBeTruthy();
  });

  it("marks no column for a non-author and says why", () => {
    act(() => {
      const store = useContributionStore.getState();
      store.createDraft();
      for (const name of ["Katherine Johnson", "Grace Hopper"]) store.addAuthor(name);
      const tech = useContributionStore.getState().authors[1];
      if (tech) {
        store.setAuthorType(tech.id, "non-author");
        store.setSelfId(tech.id);
      }
      store.setNormsField(NORM_FIELDS[0] ?? "");
    });
    renderPanel();
    expect(screen.getByText(english.normsNonAuthor)).toBeTruthy();
    expect(screen.queryByText(english.teamYou)).toBeNull();
  });

  it("asks for a field when none is picked", () => {
    act(() => useContributionStore.getState().setNormsField(null));
    renderPanel();
    expect(screen.getByText(english.normsEmpty)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("says when the saved field has no data in this snapshot", () => {
    act(() => useContributionStore.getState().setNormsField("Astrology"));
    renderPanel();
    expect(screen.getByText(/has no data in this snapshot/).textContent).toContain("Your saved field, Astrology,");
    expect(screen.getByText("Astrology").getAttribute("lang")).toBe("en");
    expect(screen.queryByRole("table")).toBeNull();
  });
});
