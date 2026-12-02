import { ChartLine, Info } from "lucide-react";
import { type ReactNode, useId } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { fieldKey } from "@/lib/field-names";
import { NORM_FIELDS, NORMS, normRows, normsCheckProvenance, POSITIONS, selfPosition } from "@/lib/field-norms";
import { useFormatter, useLocale, useTranslations } from "@/lib/translations";
import { useCreditTranslators } from "@/lib/use-credit-translators";
import { cn } from "@/lib/utils";
import { useContributionStore } from "@/store/contribution-store";

/**
 * How often published papers in a field give each role, by author position.
 *
 * Context only: it never fills, suggests or judges a cell. The grid stays the
 * team's account; this tab is what the published record looks like beside it.
 * The numbers are a table first (every value as text, read with its row and
 * column headers), with a thin bar under each value as the picture. Bars and
 * the user's column stay neutral: primary is for actions, and a colored value
 * would read as a target.
 */
export function NormsPanel() {
  const t = useTranslations();
  const format = useFormatter();
  const { translateInterfaceRole } = useCreditTranslators();
  const field = useContributionStore((s) => s.normsField);
  const setField = useContributionStore((s) => s.setNormsField);
  const self = useContributionStore((s) => selfPosition(s.authors, s.selfId));
  const position = self === "non-author" ? null : self;
  const labelId = useId();
  // A saved field the current file no longer lists counts as none picked, with a line saying so.
  const rows = normRows(field);
  const locale = useLocale();
  const label = (name: string) => {
    const key = fieldKey(name);
    return key ? t(key) : name;
  };
  // A field with no translation shows OpenAlex's English name, marked as English.
  const english = (name: string) => (chunks: ReactNode) => (fieldKey(name) ? chunks : <span lang="en">{chunks}</span>);
  const fields = NORM_FIELDS.map((name) => ({ name, label: label(name) })).sort((a, b) =>
    a.label.localeCompare(b.label, locale),
  );
  const entry = rows && field ? NORMS.fields[field] : undefined;
  const check = normsCheckProvenance(NORMS);
  const filesDate = NORMS.files_date
    ? format.dateTime(new Date(NORMS.files_date), { dateStyle: "medium", timeZone: "UTC" })
    : "";

  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-xs leading-relaxed text-on-surface-variant">{t("normsIntro")}</p>
      <div className="grid gap-1.5 text-xs font-medium text-on-surface">
        <span id={labelId}>{t("normsField")}</span>
        <Select value={rows && field ? field : ""} onValueChange={setField}>
          <SelectTrigger aria-labelledby={labelId} className="min-h-9 w-full text-sm font-normal">
            <SelectValue placeholder={t("normsFieldPlaceholder")} />
          </SelectTrigger>
          <SelectContent>
            {fields.map(({ name, label: text }) => (
              // The span, not the item, sets lang: the trigger shows a copy of the item's text.
              <SelectItem key={name} value={name} className="text-sm">
                {english(name)(text)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {rows && entry ? (
        <>
          <div className="flex gap-2 rounded-lg bg-surface-container-low p-3 text-xs leading-relaxed text-on-surface-variant">
            <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <div className="flex flex-col gap-1.5">
              <p className="text-on-surface">
                {t.rich("normsCoverage", {
                  articles: entry.articles,
                  field: field ? label(field) : "",
                  date: filesDate,
                  name: english(field ?? ""),
                })}
              </p>
              {NORMS.checked_exact !== null && (
                <p>
                  {t("normsChecked", {
                    articles: NORMS.checked_articles,
                    exact: format.number(NORMS.checked_exact, { style: "percent", maximumFractionDigits: 1 }),
                  })}
                  {check.sample === "oa-2026-11-human-a" && <> {t("normsCheckedScope")}</>}
                  {check.encoder && <> {t("normsCheckedEncoder", { reader: check.encoder })}</>}
                </p>
              )}
            </div>
          </div>

          <p className="text-xs text-on-surface-variant">
            {self === "non-author"
              ? t("normsNonAuthor")
              : position
                ? t("normsYourPosition", { position })
                : t("normsNoSelf")}
          </p>

          <table className="w-full border-collapse text-xs">
            <caption className="mb-2 text-left text-xs font-semibold text-on-surface">{t("normsCaption")}</caption>
            <thead>
              <tr className="border-b border-outline-variant/60">
                <th scope="col" className="py-1.5 pr-2 text-left align-bottom font-medium text-on-surface-variant">
                  {t("normsRole")}
                </th>
                {POSITIONS.map((column) => (
                  <th
                    key={column}
                    scope="col"
                    className={cn(
                      "w-[17%] px-1.5 py-1.5 text-right align-bottom font-medium text-on-surface-variant",
                      column === position && "rounded-t bg-on-surface/6 text-on-surface",
                    )}
                  >
                    {t("normsPosition", { position: column })}
                    {column === position && (
                      <span className="block text-[11px] font-semibold text-on-surface">{t("teamYou")}</span>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.role} className="border-b border-outline-variant/30 last:border-b-0">
                  <th scope="row" className="py-1.5 pr-2 text-left align-top font-normal leading-snug text-on-surface">
                    {translateInterfaceRole(row.role)}
                  </th>
                  {POSITIONS.map((column) => {
                    const share = row.shares[column];
                    return (
                      <td
                        key={column}
                        className={cn("px-1.5 py-1.5 text-right align-top", column === position && "bg-on-surface/6")}
                      >
                        {share === null ? (
                          <>
                            <span aria-hidden="true" className="text-on-surface-variant">
                              –
                            </span>
                            <span className="sr-only">{t("normsTooFew")}</span>
                          </>
                        ) : (
                          <>
                            <span className="tabular-nums text-on-surface">
                              {format.number(share, { style: "percent" })}
                            </span>
                            <span aria-hidden="true" className="mt-1 block h-1 rounded-full bg-on-surface/10">
                              <span
                                className="block h-full rounded-full bg-on-surface-variant/35"
                                style={{ width: `${share * 100}%` }}
                              />
                            </span>
                          </>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>

          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("normsFootnote", {
              minArticles: NORMS.min_articles,
              minAuthors: NORMS.min_authors,
              snapshot: NORMS.snapshot,
              version: NORMS.dataset_version,
            })}
          </p>
        </>
      ) : (
        <p className="text-xs text-on-surface-variant">
          {field ? t.rich("normsFieldGone", { field: label(field), name: english(field) }) : t("normsEmpty")}
        </p>
      )}
      {/* The census page holds every field and year; this tab shows one field at a time. */}
      <p className="border-t border-outline-variant/30 pt-3">
        <a href="/census" className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline">
          <ChartLine className="size-3.5 shrink-0" aria-hidden="true" />
          {t("censusAboutLink")}
        </a>
      </p>
    </div>
  );
}
