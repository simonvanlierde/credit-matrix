import { ArrowLeft, Info } from "lucide-react";
import type { ReactNode } from "react";
import { BarList, LineChart, type Point, TableToggle } from "@/components/census/charts";
import { ExternalLink } from "@/components/ui/external-link";
import { IN_TEXT_LINK } from "@/components/ui/license-link";
import { CREDIT_ROLES } from "@/core";
import { fieldKey } from "@/lib/field-names";
import { useFormatter, useTranslations } from "@/lib/translations";
import { useCreditTranslators } from "@/lib/use-credit-translators";
import type censusJson from "../../../public/data/census.json";

type CensusJson = typeof censusJson;
type CensusYear = Omit<CensusJson["years"][number], "explicit_credit" | "narrative_roles" | "with_openalex"> & {
  explicit_credit?: number;
  narrative_roles?: number;
  with_openalex?: number;
};
type CensusData = Omit<CensusJson, "years" | "encoder" | "openalex_roles_fetched" | "openalex_lookups"> & {
  years: CensusYear[];
  encoder?: string | null;
  openalex_roles_fetched?: string | null;
  openalex_lookups?: { eligible: number; queried: number } | null;
};

// The shipped encoder's (census/model.json) pair F1 on the untouched test200b set; see census/MODEL_CARD.md.
const CHECKED = { run: "ettin-68m-onepass-b8-s2", articles: 200, worded: 0.971, narrative: 0.964 };
const PLACES = ["all", "first", "middle", "last"] as const;
const SOURCE = "https://github.com/simonvanlierde/credit-matrix/tree/main/census";
const MODEL_CARD = "https://github.com/simonvanlierde/credit-matrix/blob/main/census/MODEL_CARD.md";

/** In the order the parser picks them: an article counts under the first it uses. */
const STYLE_KEYS = {
  jats4r: ["censusStyleJats4r", "censusStyleJats4rNote"],
  plos_uri: ["censusStylePlosUri", "censusStylePlosUriNote"],
  contrib_text: ["censusStyleContribText", "censusStyleContribTextNote"],
  statement_text: ["censusStyleStatement", "censusStyleStatementNote"],
} as const;
const STYLES = Object.keys(STYLE_KEYS) as (keyof typeof STYLE_KEYS)[];

const PLACE_KEYS = {
  all: "censusPlaceAll",
  first: "censusPlaceFirst",
  middle: "censusPlaceMiddle",
  last: "censusPlaceLast",
} as const;

/** The English role name for a credit.niso.org slug, which the role catalog translates. */
function roleName(slug: string): string {
  return CREDIT_ROLES.find((r) => r.url.endsWith(`/${slug}/`))?.name ?? slug;
}

function Section({ title, caption, children }: { title: string; caption: ReactNode; children: ReactNode }) {
  return (
    <section className="border-t border-outline-variant pt-8">
      <h3 className="font-headline text-2xl font-semibold text-balance text-on-surface">{title}</h3>
      <p className="mt-1.5 max-w-[80ch] text-sm text-pretty text-on-surface-variant">{caption}</p>
      <div className="mt-5">{children}</div>
    </section>
  );
}

/** A square shaded by the share, so the eye finds the large cells; the printed share gives the value. */
function Swatch({ shade }: { shade: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block size-3.5 shrink-0 rounded-[3px] border border-outline-variant"
      style={{
        background: `color-mix(in oklab, var(--color-primary) ${Math.round(shade * 100)}%, var(--color-surface-bright))`,
      }}
    />
  );
}

export function CensusDashboard({ data }: { data: CensusData }) {
  const t = useTranslations();
  const format = useFormatter();
  const { translateInterfaceRole } = useCreditTranslators();
  const pct = (share: number, digits = 0) =>
    format.number(share, { style: "percent", maximumFractionDigits: digits, minimumFractionDigits: digits });
  const count = (n: number) => format.number(n);
  const score = (f1: number) => format.number(f1, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const years = data.years;
  const focusYear = data.focus_year;
  // Years after the focus year are still being published.
  const partialAfter = focusYear ?? Number.POSITIVE_INFINITY;
  const partialYear = years.at(-1)?.year;
  const yearLabel = (year: number) => (year > partialAfter ? `${year} ${t("censusPartial")}` : year);
  const focus = years.find((y) => y.year === focusYear);
  const explicitByYear = new Map<number, number>();
  for (const row of data.styles) {
    if (STYLES.some((style) => style === row.style)) {
      explicitByYear.set(row.year, (explicitByYear.get(row.year) ?? 0) + row.articles);
    }
  }
  // Older exports have the four disjoint source counts but omit the yearly split.
  const explicit = (row: CensusYear) => row.explicit_credit ?? explicitByYear.get(row.year) ?? 0;
  const explicitSeries = years.map((row) => ({ x: row.year, y: explicit(row) / row.articles }));
  const hasNarrative = years.length > 0 && years.every((row) => row.narrative_roles !== undefined);
  const narrativeSeries = years.map((row) => ({ x: row.year, y: (row.narrative_roles ?? 0) / row.articles }));
  const useMax = Math.max(0.05, ...explicitSeries.map((p) => p.y), ...narrativeSeries.map((p) => p.y));
  const coverage = years.map((row) => ({ x: row.year, y: row.with_roles / row.articles }));
  const openalexYears = years.filter(
    (year): year is CensusYear & { with_openalex: number } => year.with_openalex !== undefined,
  );
  const openalex = openalexYears.map((y) => ({ x: y.year, y: y.with_openalex / y.articles }));
  const lookups = data.openalex_lookups;
  const openalexDate = data.openalex_roles_fetched;
  const showOpenAlex =
    lookups &&
    lookups.eligible > 0 &&
    lookups.queried === lookups.eligible &&
    openalexDate &&
    openalex.length > 0 &&
    openalex.length === years.length;
  const perAuthor = years.flatMap((y) => (y.roles_per_author === null ? [] : [{ x: y.year, y: y.roles_per_author }]));
  const total = new Map(years.map((y) => [y.year, y.articles]));
  const styleSeries = Object.fromEntries(
    STYLES.map((style) => [
      style,
      years.map((y) => {
        const row = data.styles.find((s) => s.year === y.year && s.style === style);
        return { x: y.year, y: (row?.articles ?? 0) / (total.get(y.year) ?? 1) };
      }),
    ]),
  ) as Record<(typeof STYLES)[number], Point[]>;
  const styleMax = Math.max(...Object.values(styleSeries).flatMap((s) => s.map((p) => p.y)));
  /** The chart's trend in one sentence, over the settled years only. */
  const trend = (points: Point[], formatY: (y: number) => string) => {
    const settled = points.filter((p) => p.x <= partialAfter);
    const [from, to] = [settled[0], settled.at(-1)];
    const max = settled.reduce<Point | undefined>((best, p) => (best && best.y >= p.y ? best : p), undefined);
    if (!from || !to || !max) return "";
    return t("censusTrend", {
      from: formatY(from.y),
      first: from.x,
      to: formatY(to.y),
      last: to.x,
      max: formatY(max.y),
      maxYear: max.x,
    });
  };
  const perAuthorFormat = (v: number) => format.number(v, { maximumFractionDigits: 1 });
  const shares = new Map(data.roles.map((r) => [`${r.role} ${r.place}`, r.share]));
  const roles = [...new Set(data.roles.map((r) => r.role))].sort(
    (a, b) => (shares.get(`${b} all`) ?? 0) - (shares.get(`${a} all`) ?? 0),
  );
  const roleMax = Math.max(...data.roles.map((r) => r.share));
  const bar = (name: string, row: { articles: number; with_roles: number }) => ({
    label: name,
    share: row.with_roles / row.articles,
    detail: t("censusOfArticles", { count: row.articles }),
  });
  const cell = (role: string, place: (typeof PLACES)[number]) => {
    const share = shares.get(`${role} ${place}`) ?? 0;
    return (
      <>
        <Swatch shade={share / roleMax} />
        <span className={place === "all" ? "font-semibold" : undefined}>{pct(share)}</span>
      </>
    );
  };
  const byShare = (a: { share: number }, b: { share: number }) => b.share - a.share;
  const fieldName = (name: string) => {
    const key = fieldKey(name);
    return key ? t(key) : name;
  };
  const fields = data.fields.map((r) => bar(fieldName(r.field), r)).sort(byShare);
  const publishers = data.publishers.map((r) => bar(r.publisher, r)).sort(byShare);

  return (
    // relative: the sr-only text inside is absolutely placed, and must not size the page.
    <div data-census-page className="desk:relative desk:h-full desk:overflow-y-auto">
      <article className="mx-auto max-w-5xl space-y-10 px-4 pt-6 pb-16 sm:px-8">
        <header className="space-y-5">
          {/* From lg the header's lockup links home; below it the lockup opens the menu. */}
          <a href="/" className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline lg:hidden">
            <ArrowLeft className="size-4" aria-hidden="true" />
            {t("censusBack")}
          </a>
          <h2 className="font-headline text-4xl font-semibold tracking-tight text-on-surface sm:text-5xl">
            {t("censusTitle")}
          </h2>
          {focus && (
            <p className="max-w-[34ch] font-headline text-2xl leading-snug text-balance text-on-surface sm:text-3xl">
              {t("censusHeadline", { year: focus.year, share: pct(explicit(focus) / focus.articles) })}
            </p>
          )}
          <p className="max-w-[80ch] text-on-surface-variant">{t("censusLead", { articles: count(data.articles) })}</p>
          <aside
            aria-labelledby="census-accuracy"
            className="flex max-w-[80ch] gap-3 rounded-lg border border-outline bg-surface-container-low p-4 text-sm"
          >
            <Info className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            <div className="space-y-1">
              <p id="census-accuracy" className="font-semibold text-on-surface">
                {t("censusAccuracyTitle")}
              </p>
              <p className="text-pretty text-on-surface-variant">
                {t("censusAccuracy", {
                  reader: CHECKED.run,
                  articles: count(CHECKED.articles),
                  worded: score(CHECKED.worded),
                  narrative: score(CHECKED.narrative),
                })}
              </p>
              {!data.complete && <p className="font-semibold text-on-surface">{t("censusIncomplete")}</p>}
            </div>
          </aside>
        </header>

        <Section title={t("censusAdoptionTitle")} caption={t("censusAdoptionCaption", { year: partialYear ?? "" })}>
          <div className={hasNarrative ? "grid gap-x-8 gap-y-6 sm:grid-cols-2" : undefined}>
            {[
              { label: t("censusExplicit"), points: explicitSeries },
              ...(hasNarrative ? [{ label: t("censusNarrative"), points: narrativeSeries }] : []),
            ].map(({ label, points }) => (
              <figure key={label}>
                <figcaption className="mb-1 text-sm font-semibold text-on-surface">{label}</figcaption>
                <LineChart
                  points={points}
                  yMax={useMax}
                  formatY={pct}
                  label={label}
                  description={trend(points, pct)}
                  partialAfter={partialAfter}
                />
              </figure>
            ))}
          </div>
          {!hasNarrative && <p className="mt-3 text-sm text-on-surface-variant">{t("censusNarrativeUnavailable")}</p>}
          <h4 className="mt-8 text-sm font-semibold text-on-surface">{t("censusRolesPerAuthorTitle")}</h4>
          <p className="mt-1 max-w-[80ch] text-sm text-on-surface-variant">{t("censusRolesPerAuthorCaption")}</p>
          <LineChart
            points={perAuthor}
            formatY={perAuthorFormat}
            label={t("censusRolesPerAuthorTitle")}
            description={trend(perAuthor, perAuthorFormat)}
            partialAfter={partialAfter}
            height={160}
          />
          <TableToggle
            summary={t("censusShowTable")}
            label={t("censusTableLabel", { chart: t("censusAdoptionTitle") })}
            columns={[
              t("censusYear"),
              t("censusResearchArticles"),
              t("censusWithRoles"),
              t("censusExplicit"),
              ...(hasNarrative ? [t("censusNarrative")] : []),
              t("censusRolesPerAuthorTitle"),
            ]}
            rows={years.map((y) => [
              yearLabel(y.year),
              count(y.articles),
              count(y.with_roles),
              pct(explicit(y) / y.articles, 1),
              ...(hasNarrative && y.narrative_roles !== undefined ? [pct(y.narrative_roles / y.articles, 1)] : []),
              y.roles_per_author === null ? "–" : format.number(y.roles_per_author),
            ])}
          />
        </Section>

        {showOpenAlex && (
          <Section
            title={t("censusCompareTitle")}
            caption={t("censusCompareCaption", {
              date: openalexDate,
              queried: count(lookups.queried),
              eligible: count(lookups.eligible),
            })}
          >
            <p className="mb-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-on-surface-variant">
              <span className="inline-flex items-center gap-1.5">
                <svg aria-hidden="true" className="shrink-0" width="18" height="4">
                  <line x1="0" x2="18" y1="2" y2="2" className="stroke-primary" strokeWidth={2} />
                </svg>
                {t("censusSeriesCensus")}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <svg aria-hidden="true" className="shrink-0" width="18" height="4">
                  <line
                    x1="0"
                    x2="18"
                    y1="2"
                    y2="2"
                    className="stroke-on-surface-variant"
                    strokeWidth={1.5}
                    strokeDasharray="2 3"
                  />
                </svg>
                {t("censusSeriesOpenAlex")}
              </span>
            </p>
            <LineChart
              points={coverage}
              compare={openalex}
              yMax={Math.max(...coverage.map((p) => p.y), ...openalex.map((p) => p.y))}
              formatY={pct}
              label={t("censusCompareTitle")}
              description={`${t("censusSeriesCensus")}: ${trend(coverage, pct)} ${t("censusSeriesOpenAlex")}: ${trend(openalex, pct)}`}
              partialAfter={partialAfter}
            />
            <TableToggle
              summary={t("censusShowTable")}
              label={t("censusTableLabel", { chart: t("censusCompareTitle") })}
              columns={[t("censusYear"), t("censusSeriesCensus"), t("censusSeriesOpenAlex")]}
              rows={openalexYears.map((y) => [
                yearLabel(y.year),
                pct(y.with_roles / y.articles, 1),
                pct(y.with_openalex / y.articles, 1),
              ])}
            />
          </Section>
        )}

        <Section title={t("censusStylesTitle")} caption={t("censusStylesCaption", { year: partialYear ?? "" })}>
          <div className="grid gap-x-8 gap-y-6 sm:grid-cols-2">
            {STYLES.map((style) => {
              const [name, note] = STYLE_KEYS[style];
              return (
                <figure key={style}>
                  <figcaption>
                    <span className="block text-sm font-semibold text-on-surface">{t(name)}</span>
                    <span className="block text-xs text-on-surface-variant">{t(note)}</span>
                  </figcaption>
                  <LineChart
                    points={styleSeries[style]}
                    yMax={styleMax}
                    formatY={pct}
                    label={t(name)}
                    description={trend(styleSeries[style], pct)}
                    partialAfter={partialAfter}
                    height={140}
                    compact
                  />
                </figure>
              );
            })}
          </div>
          <TableToggle
            summary={t("censusShowTable")}
            label={t("censusTableLabel", { chart: t("censusStylesTitle") })}
            columns={[t("censusYear"), ...STYLES.map((s) => t(STYLE_KEYS[s][0]))]}
            rows={years.map((y) => [
              yearLabel(y.year),
              ...STYLES.map((s) => pct(styleSeries[s].find((p) => p.x === y.year)?.y ?? 0, 1)),
            ])}
          />
        </Section>

        <Section title={t("censusFieldsTitle")} caption={t("censusFieldsCaption", { year: focusYear ?? "" })}>
          <BarList bars={fields} formatShare={pct} />
        </Section>

        <Section
          title={t("censusPublishersTitle")}
          caption={t("censusPublishersCaption", { count: publishers.length, year: focusYear ?? "" })}
        >
          <BarList bars={publishers} formatShare={pct} />
        </Section>

        <Section title={t("censusRolesTitle")} caption={t("censusRolesCaption")}>
          {/* The table is the chart: each share is printed, its swatch only adds the shade. A phone
              gets one block per role instead, as four columns of shares do not fit its width. */}
          <ul className="divide-y divide-outline-variant/60 sm:hidden">
            {roles.map((role) => (
              <li key={role} className="py-2.5">
                <p className="text-sm font-semibold text-on-surface">{translateInterfaceRole(roleName(role))}</p>
                <dl className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-1 text-sm tabular-nums">
                  {PLACES.map((place) => (
                    <div key={place} className="flex items-center justify-between gap-2">
                      <dt className="text-xs text-on-surface-variant">{t(PLACE_KEYS[place])}</dt>
                      <dd className="inline-flex items-center gap-2 text-on-surface">{cell(role, place)}</dd>
                    </div>
                  ))}
                </dl>
              </li>
            ))}
          </ul>
          <section className="hidden sm:block" aria-label={t("censusRolesTitle")}>
            <table className="w-full min-w-[34rem] text-sm tabular-nums">
              <thead>
                <tr className="border-b border-outline text-xs text-on-surface-variant">
                  <th scope="col" className="py-2 pr-3 text-left font-semibold">
                    {t("censusRole")}
                  </th>
                  {PLACES.map((place) => (
                    <th key={place} scope="col" className="px-3 py-2 text-left font-semibold">
                      {t(PLACE_KEYS[place])}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant/60">
                {roles.map((role) => (
                  <tr key={role}>
                    <th scope="row" className="py-1.5 pr-3 text-left font-normal text-on-surface">
                      {translateInterfaceRole(roleName(role))}
                    </th>
                    {PLACES.map((place) => (
                      <td key={place} className="px-3 py-1.5">
                        <span className="inline-flex items-center gap-2 text-on-surface">{cell(role, place)}</span>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </Section>

        <section
          aria-labelledby="census-how"
          className="space-y-3 border-t border-outline-variant pt-8 text-sm text-on-surface-variant"
        >
          <h3 id="census-how" className="font-headline text-xl font-semibold text-on-surface">
            {t("censusHowTitle")}
          </h3>
          <p className="max-w-[80ch] text-pretty">{t("censusHowRules")}</p>
          <p className="max-w-[80ch] text-pretty">{t("censusHowModel")}</p>
          <p className="flex flex-wrap gap-x-5 gap-y-1">
            <ExternalLink href={SOURCE} className="gap-1 text-primary hover:underline">
              {t("censusHowCode")}
            </ExternalLink>
            <ExternalLink href={MODEL_CARD} className="gap-1 text-primary hover:underline">
              {t("censusHowModelCard")}
            </ExternalLink>
          </p>
        </section>

        <footer className="space-y-3 border-t border-outline-variant pt-8 text-sm text-on-surface-variant">
          <h3 className="font-headline text-xl font-semibold text-on-surface">{t("censusAboutTitle")}</h3>
          <p className="max-w-[80ch] text-pretty">{t("censusMethod")}</p>
          <dl className="grid max-w-xl grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt>{t("censusSnapshot")}</dt>
            <dd className="font-mono text-xs leading-5 text-on-surface">{data.snapshot}</dd>
            <dt>{t("censusDatasetVersion")}</dt>
            <dd className="font-mono text-xs leading-5 text-on-surface">{data.dataset_version}</dd>
            <dt>{t("censusCodeCommit")}</dt>
            <dd className="font-mono text-xs leading-5 text-on-surface">
              {data.code_commit ? (
                <a
                  href={`https://github.com/simonvanlierde/credit-matrix/commit/${data.code_commit}`}
                  className={IN_TEXT_LINK}
                >
                  {data.code_commit.slice(0, 7)}
                </a>
              ) : (
                "–"
              )}
            </dd>
            <dt>{t("censusParser")}</dt>
            <dd className="font-mono text-xs leading-5 text-on-surface">{data.parser ?? "–"}</dd>
            <dt>{t("censusEncoder")}</dt>
            <dd className="break-all font-mono text-xs leading-5 text-on-surface">{data.encoder ?? "–"}</dd>
            <dt>{t("censusOpenAlex")}</dt>
            <dd className="font-mono text-xs leading-5 text-on-surface">{data.openalex_sources ?? "–"}</dd>
          </dl>
          <p className="flex flex-wrap gap-x-5 gap-y-1">
            <a href="/data/census.json" download className={IN_TEXT_LINK}>
              {t("censusDownload")}
            </a>
          </p>
        </footer>
      </article>
    </div>
  );
}
