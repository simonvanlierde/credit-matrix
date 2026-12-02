import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { IntlProvider } from "@/lib/translations";
import { messages } from "@/locales/en/messages";
import census from "../../../public/data/census.json";
import { CensusDashboard } from "./CensusDashboard";

const year = { year: 2020, articles: 100, with_roles: 12, roles_per_author: 3 };

function render(data: ComponentProps<typeof CensusDashboard>["data"]) {
  return renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages}>
      <CensusDashboard data={data} />
    </IntlProvider>,
  );
}

describe("CensusDashboard", () => {
  it("shows legacy explicit-use counts without a prose series or a comparison when OpenAlex data is absent", () => {
    const html = render({
      ...census,
      years: [year],
      focus_year: year.year,
      styles: [{ year: year.year, style: "jats4r", articles: 8 }],
      openalex_roles_fetched: null,
    });
    expect(html).toContain("8% of open-access research articles in the census used CRediT explicitly");
    expect(html).toContain("This snapshot does not have a complete count for prose statements.");
    expect(html).not.toContain(">Roles found in prose<");
    expect(html).not.toContain("NaN%");
    expect(html).not.toContain("Overlap with OpenAlex");
  });

  it("identifies the benchmarked run independently of the snapshot's encoder", () => {
    const html = render({ ...census, encoder: "unscored-corpus-run" });
    expect(html).toContain("ettin-68m-onepass-b8-s2 scored");
    expect(html).toContain("unscored-corpus-run");
  });

  it("shows a measured zero in the prose series", () => {
    const html = render({
      ...census,
      years: [{ ...year, explicit_credit: 9, narrative_roles: 0 }],
      focus_year: year.year,
    });
    expect(html).toContain("9% of open-access research articles in the census used CRediT explicitly");
    expect(html).toContain(">Roles found in prose<");
    expect(html).toContain("0% in 2020");
    expect(html).not.toContain("This snapshot does not have a complete count");
  });

  it("hides older and partial comparisons without proof of complete coverage", () => {
    for (const lookups of [undefined, { eligible: 12, queried: 2 }]) {
      const html = render({
        ...census,
        years: [{ ...year, with_openalex: 1 }],
        openalex_roles_fetched: "2026-01-15",
        openalex_lookups: lookups,
      });
      expect(html).toContain("CRediT use by year");
      expect(html).not.toContain("Overlap with OpenAlex");
    }
  });

  it("shows the comparison when OpenAlex has a recorded zero", () => {
    const html = render({
      ...census,
      years: [{ ...year, with_openalex: 0 }],
      openalex_roles_fetched: "2026-01-15",
      openalex_lookups: { eligible: 12, queried: 12 },
    });
    expect(html).toContain("Overlap with OpenAlex, as a table");
    expect(html).toContain("Articles with roles in both sources: 0% in 2020");
    expect(html).toContain("12 of 12 articles with census roles and a queryable DOI");
    expect(html).toContain("Earliest lookup: 2026-01-15");
  });
});
