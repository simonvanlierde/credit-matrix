import { type Contributor, CREDIT_ROLES, type CreditRoleName } from "@/core";
import { creditSlug } from "@/core/credit-roles";
import data from "@/data/field-norms.json";

/** Where an author sits in the byline, as the census counts it. */
export type Position = "single" | "first" | "middle" | "last";

export const POSITIONS: readonly Position[] = ["single", "first", "middle", "last"];

/** The shape `census norms` writes; see census/src/census/norms.py. */
export interface FieldNorms {
  snapshot: string;
  dataset_version: string;
  code_commit: string | null;
  /** Date of the newest Europe PMC bulk file read, YYYY-MM-DD. */
  files_date: string | null;
  /** Weighted share (0..1) of hand-checked articles with every role right, and how many were checked. */
  checked_exact: number | null;
  checked_articles: number;
  checked_sample?: string | null;
  checked_encoder?: string | null;
  min_articles: number;
  min_authors: number;
  positions: string[];
  /** Role slugs from credit.niso.org, in the order of each shares list. */
  roles: string[];
  fields: Record<
    string,
    { articles: number; authors: Record<string, number>; shares: Record<string, number[] | null> }
  >;
}

export const NORMS = data as FieldNorms;

export function normsCheckProvenance(norms: FieldNorms) {
  // The committed archive predates explicit check metadata.
  if (norms.checked_sample === undefined && norms.code_commit === "2cc11ccbb7305691734151500dfb6a29d965f8dd") {
    return { sample: "oa-2026-11-human-a", encoder: "ettin-68m-onepass-b8-s2" };
  }
  return { sample: norms.checked_sample, encoder: norms.checked_encoder };
}

/** OpenAlex's English field names, in the file's order; the panel sorts them by their translated names. */
export const NORM_FIELDS = Object.keys(NORMS.fields);

/** The byline position of the author at `index` among `count` authors, or null when there is no such author. */
export function positionOf(index: number, count: number): Position | null {
  if (index < 0 || index >= count) return null;
  if (count === 1) return "single";
  if (index === 0) return "first";
  return index === count - 1 ? "last" : "middle";
}

/**
 * Where `selfId` sits among the authors only, as the census counts the byline: non-authors sit in
 * the acknowledgements, not the byline. "non-author" when that contributor is one, null when nobody is marked.
 */
export function selfPosition(authors: readonly Contributor[], selfId: string | null): Position | "non-author" | null {
  const self = authors.find((author) => author.id === selfId);
  if (!self) return null;
  if (self.contributorType === "non-author") return "non-author";
  const byline = authors.filter((author) => author.contributorType !== "non-author");
  return positionOf(byline.indexOf(self), byline.length);
}

interface NormRow {
  role: CreditRoleName;
  /** Share of authors in that position given the role, 0..1, or null when too few authors to say. */
  shares: Record<Position, number | null>;
}

/** One row per CRediT role, in the app's role order, for a field; null for a field the file does not hold. */
export function normRows(field: string | null, norms: FieldNorms = NORMS): NormRow[] | null {
  const entry = field ? norms.fields[field] : undefined;
  if (!entry) return null;
  return CREDIT_ROLES.map((role) => {
    const slug = creditSlug(role.url);
    const column = norms.roles.indexOf(slug);
    const shares = Object.fromEntries(
      POSITIONS.map((position) => [position, entry.shares[position]?.[column] ?? null]),
    ) as Record<Position, number | null>;
    return { role: role.name, shares };
  });
}
