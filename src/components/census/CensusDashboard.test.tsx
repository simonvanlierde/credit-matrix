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
  it("shows adoption without the comparison when OpenAlex data is absent", () => {
    const html = render({ ...census, years: [year], openalex_roles_fetched: null });
    expect(html).toContain("Adoption over time");
    expect(html).not.toContain("NaN%");
    expect(html).not.toContain("OpenAlex beside the census");
  });

  it("hides older and partial comparisons without proof of complete coverage", () => {
    for (const lookups of [undefined, { eligible: 12, queried: 2 }]) {
      const html = render({
        ...census,
        years: [{ ...year, with_openalex: 1 }],
        openalex_roles_fetched: "2026-01-15",
        openalex_lookups: lookups,
      });
      expect(html).toContain("Adoption over time");
      expect(html).not.toContain("OpenAlex beside the census");
    }
  });

  it("shows the comparison when OpenAlex has a recorded zero", () => {
    const html = render({
      ...census,
      years: [{ ...year, with_openalex: 0 }],
      openalex_roles_fetched: "2026-01-15",
      openalex_lookups: { eligible: 12, queried: 12 },
    });
    expect(html).toContain("OpenAlex beside the census, as a table");
    expect(html).toContain("Roles recorded by both the census and OpenAlex: 0% in 2020");
    expect(html).toContain("12 of 12 eligible articles");
    expect(html).toContain("fetched from 2026-01-15");
  });
});
