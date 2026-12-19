/**
 * Rule-based parser for free-text CRediT statements, matched against the paper's author list.
 *
 * A port of the census parser (census/src/census/statement.py and roles.py), kept to the same
 * output: the parity test runs both over census/tests/corpus.jsonl. Change the two together.
 *
 * It handles the two layouts publishers use, whatever the punctuation:
 *
 * - author first: "AP: conceptualization, methodology; NZ, LS: writing - original draft."
 * - role first (MDPI): "Conceptualization, A.B. and C.D.; Methodology, A.B."
 *
 * It finds every author mention (full name, surname plus initials, or initials resolved against the
 * author list) and every role name, splits the text into clauses, and within each clause groups
 * neighbours of the same kind into runs and pairs each run with the run that follows it. Prose
 * ("A.B. conceived the study") names no CRediT role, so it yields nothing rather than a guess.
 * Initials that fit no author, or several, are reported, never guessed.
 */
import { CREDIT_ROLES, type CreditRoleName, creditSlug } from "./credit-roles";
import { NAME_PARTICLES } from "./parse-authors";

/** An author as the parser needs it: given names and surname, as separate strings. */
export interface StatementAuthor {
  given: string;
  surname: string;
  /** A group: matched on its whole name (in `surname`) or its alias, never on initials. */
  group?: boolean;
  alias?: string;
}

/**
 * A contributor's name split the way the parser needs it. The given names are everything in the
 * display name before the surname, so "Grace Brewster Murray Hopper" keeps all three, and "Hopper, Grace"
 * reads the part after the comma.
 */
export function statementAuthor(author: {
  name: string;
  kind?: "person" | "group";
  alias?: string;
  firstName?: string;
  middleName?: string;
  surname?: string;
}): StatementAuthor {
  // A group has no given name: its whole name stands in the surname slot.
  if (author.kind === "group") {
    return { given: "", surname: author.name, group: true, ...(author.alias ? { alias: author.alias } : {}) };
  }
  const { name, surname = "" } = author;
  const comma = name.indexOf(",");
  if (surname && comma > 0 && name.slice(0, comma).includes(surname)) {
    return { given: name.slice(comma + 1).trim(), surname };
  }
  const at = surname ? name.lastIndexOf(surname) : -1;
  const given = at > 0 ? name.slice(0, at).trim() : [author.firstName, author.middleName].filter(Boolean).join(" ");
  return { given, surname };
}

/** What {@link parseStatement} read. */
export interface ParsedStatement {
  /** Each author (an index into the list passed in) and role the statement pairs, in author then CRediT order. */
  assignments: { author: number; role: CreditRoleName }[];
  /** Initials-like tokens and names that matched no author, or more than one, in the order found. */
  unresolved: string[];
  /**
   * Each distinct unresolved token once, in the order found: the authors it could be (empty when it
   * fits no one) and the roles the statement gives it, which `assignments` leaves out.
   * For review, a joined token can also expose its individual initials and candidates without assigning roles.
   */
  unmatched: { token: string; candidates: number[]; roles: CreditRoleName[] }[];
}

/**
 * The longest statement {@link parseStatement} reads, in UTF-16 code units: a full draft's by-author
 * statement with every role (117,000). Real ones are under 5,000. Parsing is linear in length times
 * contributors: 120,000 characters of distinct three-letter initials take about 1.5 s against 420.
 */
export const MAX_STATEMENT_LENGTH = 120_000;

// Python's \w: any letter, digit or number, or "_". JS's \w and \b are ASCII-only.
const W = String.raw`[\p{L}\p{N}_]`;
// Python's case-insensitive match also reads dotless ı and dotted İ as i ("ınvestigation"); JS's does not.
// The only letter where the two differ.
const dotlessI = (pattern: string) =>
  pattern.replace(/\[[^\]]*\]|i/g, (m) => (m === "i" ? "[iıİ]" : m.replace("i", "iıİ")));
// A capital for initials: any letter or number but a-z and digits (Python's [^\W\d_a-z]).
const U = String.raw`(?![a-z])[\p{L}\p{Nl}\p{No}]`;

/** CRediT wording publishers use, by role slug, matched case-insensitively on `clean`ed text. */
const ROLE_PATTERNS: Record<string, string> = {
  conceptualization: "conceptuali[sz]ation",
  "data-curation": "data curation",
  "formal-analysis": "formal analys[ie]s",
  "funding-acquisition": "funding acquisition",
  investigation: "investigation",
  methodology: "methodology",
  "project-administration": "project administration",
  resources: "resources",
  software: "software",
  supervision: "supervision",
  validation: "validation",
  visualization: "visuali[sz]ation",
  // Bare "writing" only as a label, never "writing of the manuscript"; `findRoles` keeps it only beside
  // other CRediT wording.
  "writing-original-draft":
    "(?:writing(?: ?- ?| ?: ?|,? ))?original draft(?: preparation)?" +
    // biome-ignore lint/security/noSecrets: a regex, not a credential.
    "|writing(?<=(?:^|[;:.,(] ?)writing)(?! ?[,:]? ?(?:and )?(?:review|revision|edit|original))(?= ?(?:[,;:.)]|$))",
  // "Writing, review, and editing" and "writing review editing" also match; parseStatement decides
  // whether they include the original draft (EITHER).
  "writing-review-editing":
    "(?:writing(?: ?- ?| ?: ?|,? ))?(?:review(?:ing|ed)?|revision),? and edit(?:ing|ed)?|writing,? review,? editing",
};
const BARE_WRITING = "writing".length;
const SLUGS = Object.keys(ROLE_PATTERNS);
const ROLE_RE = new RegExp(
  Object.values(ROLE_PATTERNS)
    .map((p) => `((?<!${W})(?:${dotlessI(p)})(?!${W}))`)
    .join("|"),
  "giu",
);
const ROLE_BY_SLUG = new Map(CREDIT_ROLES.map((role) => [creditSlug(role.url), role.name]));

// Terms prose rarely uses. "Supervision", "software" or "investigation" alone turn up in narrative
// statements ("under the supervision of NS") and ICMJE lists, which are not CRediT.
const DISTINCT = new Set([
  "conceptualization",
  "data-curation",
  "formal-analysis",
  "funding-acquisition",
  "project-administration",
  "visualization",
  "writing-original-draft",
  "writing-review-editing",
]);

const DASHES = / ?[‐-―−-]+ ?/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Python also treats these separators as whitespace.
const SPACES = /[\s\u0085\u001c-\u001f]+/gu;

/**
 * One kind of dash, single spaces, "&" as "and". Keeps case, which initials need.
 *
 * Spaces collapse first, as in roles.py: `\s*dashes\s*` would take quadratic time on a long run of
 * spaces, and the output is the same.
 */
function clean(text: string): string {
  return text.replaceAll("&", " and ").replace(SPACES, " ").replace(DASHES, " - ").replace(SPACES, " ").trim();
}

/** (start, end, slug) for each role named in `clean`ed text, in order. */
function findRoles(text: string): [number, number, string][] {
  const roles: [number, number, string][] = Array.from(text.matchAll(ROLE_RE), (m) => [
    m.index,
    m.index + m[0].length,
    SLUGS[m.findIndex((group, i) => i > 0 && group !== undefined) - 1] ?? "",
  ]);
  // Bare "writing" counts only in text that also uses CRediT's own wording: "data collection, writing, and
  // revision" is an ICMJE-style list.
  const bare = ([start, end, slug]: [number, number, string]) =>
    slug === "writing-original-draft" && end - start === BARE_WRITING;
  if (roles.some(bare) && !roles.some((r) => DISTINCT.has(r[2]) && !bare(r))) return roles.filter((r) => !bare(r));
  // Beside an explicit original draft, bare "writing" is the other writing role.
  if (roles.some((r) => r[2] === "writing-original-draft" && !bare(r)))
    return roles.map((r) => (bare(r) ? [r[0], r[1], "writing-review-editing"] : r));
  return roles;
}

/**
 * Whether text uses CRediT's own vocabulary, not just a common word that is also a role: at least
 * one of conceptualization, data curation, formal analysis, funding acquisition, project
 * administration, visualization, original draft or review and editing.
 */
export function namesCredit(text: string): boolean {
  return findRoles(clean(text.normalize("NFC"))).some(([, , slug]) => DISTINCT.has(slug));
}

const ALL_AUTHORS = -1;
/**
 * "All other authors": every author but the ones it is set against. Heading a list item ("A.B.:
 * software. C.D.: validation. All other authors: writing"), those are everyone named before it;
 * anywhere else ("draft, A.B.; review and editing, all other authors"), the run of authors given roles
 * just before it. Beside named authors ("A.B. and all other authors"), it is everyone. Followed by names,
 * in brackets or after a comma ("the remaining authors (C.D., E.F.)", "the remaining authors, C.D. and
 * E.F., ..."), it adds no one: the names are who it means, if the first resolves to an author and is
 * not an exception ("C.D. excepted"). Authors named
 * without roles ("A.B. was the PI and all other authors wrote the draft") are not left out: which of
 * them the roles belong to is unclear. After "all authors" it is no one. A clause of roles alone after
 * it ("All other authors: validation; visualization"), or another "all other authors" right after it,
 * leaves out the same authors.
 */
const OTHER_AUTHORS = -2;
/**
 * Holds an unresolved author's place, so the roles next to it are not paired with a neighbour:
 * UNRESOLVED - k for the k-th entry of `unmatched`.
 */
const UNRESOLVED = -3;

// Initials such as "AP", "Q.M.L.", "H.Š.", "YiL" (Frontiers adds letters to tell authors apart),
// "L. - J. Z.". Tokens that start lower-case are skipped later. A space after a dot only continues
// the token before another initial with a dot, so "EF. AB is the guarantor" stops at "EF.".
// Lower-case particles between dots ("F.d.S.N." for Fernanda da Silva Nunes) belong to the token.
const PARTICLES = String.raw`(?:\.[a-z](?=\.))*`;
// Reject a truncated initial token so the length cap falls back to the previous name boundary.
const initialsPatterns = new Map<number, { scan: RegExp; whole: RegExp }>();
function initialsRegex(maximum: number): { scan: RegExp; whole: RegExp } {
  const cached = initialsPatterns.get(maximum);
  if (cached) return cached;
  // Compact runs keep their six-initial limit so uppercase prose stays outside a name token.
  const initial = `(?!(?:${U}[a-z]{0,2}){7})${U}[a-z]{0,2}${PARTICLES}`;
  const scan = new RegExp(
    String.raw`(?<![\p{L}\p{N}_.])${initial}` +
      String.raw`(?:(?:\.(?! )|\. (?=${U}\.)|\.? - )?${initial}){0,${maximum - 1}}(?!\.(?: - )?(?:${U}[a-z]{0,2}){1,6}(?!${W}))\.?(?!${W})`,
    "gu",
  );
  const patterns = { scan, whole: new RegExp(`^(?:${scan.source})$`, "u") };
  if (initialsPatterns.size >= 32) {
    const oldest = initialsPatterns.keys().next().value;
    if (oldest !== undefined) initialsPatterns.delete(oldest);
  }
  initialsPatterns.set(maximum, patterns);
  return patterns;
}

// "(The) remaining authors" reads as "all other authors" where it opens a clause or heads one ("Remaining
// authors: validation"), and "all remaining authors" anywhere. Elsewhere it is prose ("with input from the
// remaining authors"), and so is "the other authors": read as mentions, they would hand the roles nearby to
// everyone else.
const ALL_RE = new RegExp(
  dotlessI(
    `(?<!${W})all (?:(?:of )?the )?(?:(other|remaining) )?(?:co(?: - | )?)?authors(?!${W})` +
      `|(?:^|(?<=[,;:.] ?))((?:the )?remaining (?:co(?: - | )?)?authors)(?!${W})` +
      String.raw`|(?<!${W})((?:the )?remaining (?:co(?: - | )?)?authors)(?=\s*:)`,
  ),
  "giu",
);
// The closing "All authors read and approved the manuscript." is not a role assignment, nor is "The remaining
// authors read and approved it". "All authors contributed to the investigation" is, so only approval wording
// is dropped.
const APPROVAL_RE = new RegExp(
  dotlessI(
    `(?<!${W})(?:all (?:(?:of )?the )?(?:remaining )?|(?:the )?remaining )(?:co(?: - | )?)?authors (?:have |has )?` +
      "(?:read|approved|agreed|critically reviewed|reviewed and approved|gave)" +
      String.raw`[^;]*?(?:\.(?=\s|$)|;|$)`,
  ),
  "giu",
);
const NEW_CLAUSE_WORD_RE = /(?<![\p{L}\p{N}_])(?:under|by|with|from)(?![\p{L}\p{N}_])/u;
const APPOSITION_RE = /^\s*[(,]\s*(?:authors? \d+\s*[-\u2013]\s*\d+\s*:\s*)?$/iu;
const UNDER_RE = new RegExp(String.raw`(?<!${W})under\s+(?:the\s+)?(?:${W}+\s+)?$`, "iu");
const LIST_JOIN_RE = new RegExp(String.raw`^\s*(?:,(?:\s*and(?!${W}))?|and(?!${W}))\s*$`, "iu"); // a comma or "and", not a full stop
const OF_RE = /\s+of\s+/iuy;
// Not a role pattern: that would move the census role counts and style detection.
const SUPERVISED_BY_RE = new RegExp(dotlessI(String.raw`(?<!${W})supervised\s+by\s+`), "giu");
const EXCEPTED_RE = /\s*(?:excepted|excluded|aside)(?![\p{L}\p{N}_])/uy;
const SURNAME_PARTICLES = new Set(NAME_PARTICLES);
const isParticle = (word: string): boolean => SURNAME_PARTICLES.has(fold(word).replace(/[’ʼ]/gu, "'"));

// A colon after a name, initials or a role: "MG: conceptualization", "Conceptualization: M.G.".
const LABEL_COLON_RE = /[\p{L}.)] ?:(?!\/\/)/u;
// Two capitals or more as initials, right after or right before a role: "Methodology, A.B." or "NZ - software".
const INITIALS_AFTER_RE = /^[ ,;:-]*\p{Lu}\.?(?: ?- ?)?\p{Lu}(?!\p{Ll})/u;
const INITIALS_BEFORE_RE = /(?<!\p{L})\p{Lu}\.?(?: ?- ?)?\p{Lu}\.?[ ,;:-]*$/u;
const SENTENCE_END_RE = /(?<!\p{Ll})\p{Ll}{2,}[.!?](?= \p{Lu}|$)/gu;
const LOWER_WORD_RE = /(?<!\p{L})\p{Ll}{2,}(?!\p{L})/gu;
const AUTHOR_VERB_RE =
  /(?:\bauthors?\b[^.;]{0,80}?|^(?:\p{Lu}\.\s*){2,6})\b(?:wrote|written|performed|contributed|conceived|designed|drafted|revised|analy[sz]ed|collected|supervised|edited|reviewed|carried out)\b/iu;

/**
 * Whether pasted text reads as a contribution statement rather than a list of names: CRediT wording
 * laid out as assignments (a colon after a name or role, or initials next to a role), or prose about
 * what authors did (two sentences or more, or "authors" or dotted initials with an action). Prose names no
 * contributors to import, so it belongs with statements even when {@link parseStatement} finds no role.
 */
export function readsAsStatement(text: string): boolean {
  const cleaned = clean(text.normalize("NFC"));
  const lowerWords = (cleaned.replace(ROLE_RE, " ").match(LOWER_WORD_RE) ?? []).filter(
    (w) => w !== "and" && !isParticle(w),
  );
  if (AUTHOR_VERB_RE.test(cleaned)) return true;
  if ((cleaned.match(SENTENCE_END_RE) ?? []).length >= 2 && lowerWords.length >= 4) return true;
  const roles = findRoles(cleaned);
  if (!roles.some(([, , slug]) => DISTINCT.has(slug))) return false;
  if (LABEL_COLON_RE.test(cleaned) || lowerWords.length >= 3) return true;
  return roles.some(
    ([start, end]) =>
      INITIALS_AFTER_RE.test(cleaned.slice(end, end + 12)) ||
      INITIALS_BEFORE_RE.test(cleaned.slice(Math.max(0, start - 12), start)),
  );
}

const isUpper = (ch: string) => /^\p{Uppercase}/u.test(ch);
const isAlnum = (ch: string | undefined) => ch !== undefined && /^[\p{L}\p{N}_]/u.test(ch);
const first = (s: string) => [...s][0] ?? "";
// Python's casefold, for the letters where it differs from lower case and names use them.
const fold = (s: string) => s.toLowerCase().replaceAll("ß", "ss").replaceAll("ς", "σ");

/** Python's str.islower: some cased letter, and no upper- or title-case one. */
function isLowerWord(s: string): boolean {
  let cased = false;
  for (const ch of s) {
    if (/\p{Uppercase}|\p{Lt}/u.test(ch)) return false;
    if (/\p{Lowercase}/u.test(ch)) cased = true;
  }
  return cased;
}

type Parts = string[];

/**
 * Given-name parts, surname parts without lower-case particles ("de", "van" rarely get an initial
 * of their own), every surname word, and the surname without particles in any case ("De Luca").
 */
function nameParts(author: StatementAuthor): [Parts, Parts, Parts, Parts] {
  // No parts, so no initials fit a group: "A" would otherwise name "Alpha Consortium".
  if (author.group) return [[], [], [], []];
  const given = author.given.split(/[\s.-]+/u).filter(Boolean);
  const words = author.surname.split(/[\s-]+/u).filter(Boolean);
  const surname = words.filter((p) => !isLowerWord(p));
  const core = words.filter((p) => !isParticle(p));
  return [given, surname, words, core.length ? core : words];
}

function fits(chunks: string[], parts: Parts): boolean {
  return chunks.length === parts.length && chunks.every((c, i) => fold(parts[i] ?? "").startsWith(fold(c)));
}

/** Initials for a given name written as one word: "Q.M. Li" for Qinming Li. */
function fitsLoosely(chunks: string[], given: Parts, surname: Parts): boolean {
  if (surname.length === 0) return false;
  const head = chunks.slice(0, -surname.length);
  const tail = chunks.slice(-surname.length);
  const [lead, ...others] = head;
  if (lead === undefined || !fits(tail, surname)) return false;
  const rest = fold(given.join(""));
  if (!rest.startsWith(fold(lead))) return false;
  let pos = lead.length;
  for (const chunk of others) {
    pos = rest.indexOf(fold(chunk), pos);
    if (pos < 0) return false;
    pos += chunk.length;
  }
  return true;
}

/** "YiL" -> ["Yi", "L"], "Q.M.L." -> ["Q", "M", "L"]: a new chunk at each capital. */
function chunksOf(token: string): string[] {
  const chunks: string[] = [];
  for (const ch of token.replace(/(?<=\.)[a-z](?=\.)/g, "")) {
    if (!/\p{L}/u.test(ch)) continue;
    if (isUpper(ch) || chunks.length === 0) chunks.push(ch);
    else chunks[chunks.length - 1] += ch;
  }
  return chunks;
}

/**
 * Index of the one author whose initials `token` spells, or null if none or several do.
 *
 * Orders are tried in turn, most usual first: given then surname, surname then given, first given
 * name plus surname, initials from a one-word given name; then particles as lower-case initials
 * ("JvdB" for Jan van der Berg), the surname without particles ("CL" for Chiara De Luca), and the first surname word,
 * with or without a particle ("JG" for José García López, "AA" for Anna Al Bell).
 * The first order any author fits decides, so "L.H." is Liang Hong even when
 * Hao Leng fits surname-first.
 */
export function resolveInitials(token: string, authors: readonly StatementAuthor[]): number | null {
  const hits = initialsCandidates(token, authors);
  return hits.length === 1 ? (hits[0] ?? null) : null;
}

const partsCache = new WeakMap<StatementAuthor, ReturnType<typeof nameParts>>();
function cachedParts(author: StatementAuthor): ReturnType<typeof nameParts> {
  let parts = partsCache.get(author);
  if (!parts) {
    parts = nameParts(author);
    partsCache.set(author, parts);
  }
  return parts;
}

// Đ has no decomposition; Vietnamese statements write it as D, like Á as A.
const unmarked = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{Mn}/gu, "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d");

const foldedCache = new WeakMap<StatementAuthor, ReturnType<typeof nameParts>>();
function foldedParts(author: StatementAuthor): ReturnType<typeof nameParts> {
  let parts = foldedCache.get(author);
  if (!parts) {
    parts = cachedParts(author).map((p) => p.map(unmarked)) as ReturnType<typeof nameParts>;
    foldedCache.set(author, parts);
  }
  return parts;
}

/**
 * Every author the first order that fits any author finds for `token`; see {@link resolveInitials}.
 * Initials often drop diacritics ("N.N.A." for Nguyễn Ngọc Ánh), so they are dropped on both sides,
 * but only when no author fits as written: folded, "ŞY" for Şilan Yavuz fits Sema Y. too.
 */
function initialsCandidates(token: string, authors: readonly StatementAuthor[]): number[] {
  const chunks = chunksOf(token);
  if (chunks.length === 0) return [];
  const hits = tierHits(chunks, authors.map(cachedParts));
  if (hits.length > 0) return hits;
  const folded = chunks.map(unmarked);
  // Nothing to fold on either side: the second pass would only repeat the first.
  if (folded.every((chunk, i) => chunk === chunks[i]) && !anyMarked(authors)) return [];
  return tierHits(folded, authors.map(foldedParts));
}

const markedCache = new WeakMap<readonly StatementAuthor[], boolean>();
function anyMarked(authors: readonly StatementAuthor[]): boolean {
  let marked = markedCache.get(authors);
  if (marked === undefined) {
    marked = authors.some((author) =>
      foldedParts(author).some((part, i) => part.some((word, j) => word !== cachedParts(author)[i]?.[j])),
    );
    markedCache.set(authors, marked);
  }
  return marked;
}

function tierHits(chunks: string[], parts: ReturnType<typeof nameParts>[]): number[] {
  const letters = chunks.join("");
  const tiers: ((g: Parts, s: Parts, w: Parts, c: Parts) => boolean)[] = [
    (g, s, w) => (s.length > 0 || w.length === 0) && fits(chunks, [...g, ...s]),
    (g, s, w) => (s.length > 0 || w.length === 0) && fits(chunks, [...s, ...g]),
    (g, s, w) => (s.length > 0 || w.length === 0) && fits(chunks, [...g.slice(0, 1), ...s]),
    (g, s) => fitsLoosely(chunks, g, s),
    (g, s, w) => letters === [...g, ...w].map(first).join("") || (s.length < w.length && fits(chunks, [...g, ...w])),
    (g, _s, _w, c) => fits(chunks, [...g, ...c]),
    (g, _s, _w, c) => fits(chunks, [...g, ...c.slice(0, 1)]) || fits(chunks, [...g.slice(0, 1), ...c.slice(0, 1)]),
    (g, _s, w, c) =>
      w[0] !== c[0] && (fits(chunks, [...g, ...w.slice(0, 1)]) || fits(chunks, [...g.slice(0, 1), ...w.slice(0, 1)])),
  ];
  for (const tier of tiers) {
    const hits = parts.flatMap((p, i) => (tier(...p) ? [i] : []));
    if (hits.length > 0) return hits;
  }
  return [];
}

/** `text` with each (start, end) range, in order and apart, replaced by spaces: one pass, one copy. */
function maskRanges(text: string, ranges: readonly (readonly [number, number, ...unknown[]])[]): string {
  if (ranges.length === 0) return text;
  let out = "";
  let at = 0;
  for (const [start, end] of ranges) {
    out += text.slice(at, start) + " ".repeat(end - start);
    at = end;
  }
  return out + text.slice(at);
}

/** Whether `name` is a full name whose initials are `initials`: "G.M." and "Giovanni Messina". */
function bracketNameOf(initials: string, name: string): boolean {
  const words = name.split(/[\s-]+/u).filter(Boolean);
  const letters = [...initials].filter((c) => /\p{L}/u.test(c)).join("");
  return words.length > 1 && fold(words.map(first).join("")) === fold(letters);
}

/** Given names as written, with or without dots on initials, or shortened to the first full name. */
function givenSpellings(given: string): Set<string> {
  const words = given.split(/\s+/u).filter(Boolean);
  if (words.length < 2) return new Set([given]);
  // A loop, not /\.+$/: that regex is quadratic on a long run of dots followed by another character.
  const trimDots = (w: string) => {
    let end = w.length;
    while (end > 0 && w[end - 1] === ".") end -= 1;
    return w.slice(0, end);
  };
  const letters = (w: string) => [...trimDots(w)].length;
  const dotted = words.map((w) => ([...w].length === 1 && /\p{L}/u.test(w) ? `${w}.` : w)).join(" ");
  const bare = words.map((w) => (letters(w) === 1 ? trimDots(w) : w)).join(" ");
  const spellings = new Set([given, dotted, bare]);
  if (letters(words[0] as string) > 1) spellings.add(words[0] as string);
  return spellings;
}

/** Reserve each part of a compound surname so another author cannot claim an ambiguous spelling. */
function oneSurnameWord(author: StatementAuthor): string[] {
  const [, , parts] = cachedParts(author);
  if (parts.length < 2 || !author.given) return [];
  return [...givenSpellings(author.given)].flatMap((g) => parts.map((w) => clean(`${g} ${w}`)));
}

/** Full names that leave out some given names or change their dots, e.g. "Eman Younis". */
function shorterNames(author: StatementAuthor): Set<string> {
  if (!author.surname) return new Set();
  const names = new Set([...givenSpellings(author.given)].map((g) => clean(`${g} ${author.surname}`)));
  names.delete(clean(`${author.given} ${author.surname}`.trim()));
  return names;
}

/**
 * Full names, matched in any case: "Ann Smith", "Smith Ann", "Smith, Ann". And initials forms,
 * matched as written: Vancouver style "Smith AB" / "Smith A.B." / "Smith, A.B.", initials first
 * "AB Smith" / "A.B. Smith", and hyphenated given names as "Kim J-H" or "J.-H. Kim".
 */
function nameVariants(author: StatementAuthor): [Set<string>, Set<string>] {
  const { surname, given } = author;
  if (!surname) return [new Set(), new Set()];
  const name = `${given} ${surname}`.trim();
  const names = given
    ? [name, `${surname} ${given}`, `${surname}, ${given}`]
    : [surname, ...(author.group && author.alias ? [author.alias] : [])];
  const initials = nameParts(author)[0].map(first).join("");
  const hyphened = given
    .split(/\s+/u)
    .filter(Boolean)
    .map((word) => word.split("-").filter(Boolean).map(first).join("-"));
  const dotted = hyphened.map((h) => `${h.replaceAll("-", ".-")}.`).join("");
  const forms = [initials, `${[...initials].join(".")}.`, hyphened.join(""), dotted];
  const short = forms
    .filter((f) => /[^.]/.test(f))
    .flatMap((f) => [`${surname} ${f}`, `${surname}, ${f}`, `${f} ${surname}`]);
  return [new Set(names.map(clean)), new Set(short.map(clean))];
}

const AFTER_INITIAL_RE = new RegExp(`(?<!${W})${U}(?:\\.|\\.? - )$`, "gu");
const CAPITAL_RE = new RegExp(U, "u");
const COLON_RE = /\s*:/y;

/**
 * Whether a clause opens with a name the parser did not recognise: "Dunn, C: writing". Same as
 * testing `${U}[^:;]*:\s*$`, without the regex's quadratic backtracking on a long lead-in.
 */
function opensWithName(leadIn: string): boolean {
  const colon = leadIn.trimEnd().length - 1;
  if (leadIn[colon] !== ":") return false;
  const start = Math.max(leadIn.lastIndexOf(":", colon - 1), leadIn.lastIndexOf(";", colon - 1)) + 1;
  return CAPITAL_RE.test(leadIn.slice(start, colon));
}

/**
 * No word character on either side of text[start:end], nor an initial and a dot or dash before it:
 * "M. Li" is not inside "X.M. Li" or "X. - M. Li".
 */
function bounded(text: string, start: number, end: number): boolean {
  if (start && isAlnum(text[start - 1])) return false;
  if (end !== text.length && isAlnum(text[end])) return false;
  // The match is at most 6 units long and ends at `start`. Two more units before it let the
  // lookbehind see the character it needs, without copying all the text before the hit.
  const from = Math.max(0, start - 8);
  AFTER_INITIAL_RE.lastIndex = Math.max(0, start - 6) - from;
  return AFTER_INITIAL_RE.exec(text.slice(from, start)) === null;
}

/** Start of each occurrence of `needle` in `hay` bounded in `text`, left to right without overlaps. */
function find(hay: string, needle: string, text: string): number[] {
  if (!needle) return []; // a blank name cleans to "", which matches at every offset
  const found: number[] = [];
  let start = hay.indexOf(needle);
  while (start >= 0) {
    const end = start + needle.length;
    if (bounded(text, start, end)) {
      found.push(start);
      start = hay.indexOf(needle, end);
    } else {
      start = hay.indexOf(needle, start + 1);
    }
  }
  return found;
}

/** Lower case of the same length, so positions stay the same: a letter that lowers to two keeps the first. */
function lower(text: string): string {
  const lowered = text.toLowerCase();
  if (lowered.length === text.length) return lowered;
  return Array.from(text, (ch) => {
    const l = first(ch.toLowerCase());
    return l.length === ch.length ? l : ch;
  }).join("");
}

type Kind = "A" | "R";
type Mention = [start: number, end: number, kind: Kind, value: number | string];

const compareMentions = (a: Mention, b: Mention) =>
  a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0) || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0);

/**
 * Positions where one assignment clause ends: a semicolon; a full stop after a lower-case word
 * ("draft. NZ:"); and a full stop after an author ("Nam KC. Data curation", "A.B. Methodology",
 * "EF. AB is the guarantor"), but not "C.D.: writing", where the colon ties the author to the roles
 * after it. Ends that {@link joins} reads as inside a clause are left out.
 */
function clauseEnds(text: string, mentions: readonly Mention[], initialsOnly: RegExp): number[] {
  const semicolons = Array.from(text.matchAll(/;/g), (m) => m.index);
  const ends = [...semicolons];
  for (const m of text.matchAll(/\.(?=\s|$)/gu)) {
    const before = m.index ? (text[m.index - 1] ?? "") : "";
    if (before === "" || isLowerWord(before) || ")]".includes(before)) ends.push(m.index);
  }
  const ordered = mentions;
  for (let i = 1; i < ordered.length; i += 1) {
    const [, end, kind] = ordered[i - 1] as Mention;
    if (kind !== "A") continue;
    const [start, nextEnd, nextKind, nextValue] = ordered[i] as Mention;
    const between = text.slice(end, start);
    if (
      nextKind === "A" &&
      nextValue !== ALL_AUTHORS &&
      nextValue !== OTHER_AUTHORS &&
      VERB_NEXT_RE.test(between) &&
      /\band\s*$/u.test(between) &&
      !AUTHOR_GAP_RE.test(between)
    ) {
      ends.push(start - 1);
      continue;
    }
    const gap = text.slice(end - 1, start);
    if (!gap.includes(".") || gap.includes(":")) continue;
    if (nextKind === "R") {
      // A role after lower-case words ("E.B. contributed to the writing") belongs to the author, not a new
      // clause, unless they name someone else's part ("C.D. ran it under the supervision of E.F.").
      const after = gap.slice(gap.indexOf(".") + 1);
      if (/^[^\p{L}\p{N}]*\p{Lowercase}/u.test(after) && !NEW_CLAUSE_WORD_RE.test(after)) continue;
    } else if (
      // "A.B. Methodology" ends a role-first clause; "EF. AB is the guarantor" starts a new sentence,
      // unless a comma, semicolon or "and" joins the two authors ("C.D. and E.F."). Two initials with only
      // ". " between them were one token before they were split ("M.S.B. D.K.; ..."), unless a verb follows
      // the second ("H.M. R.L. wrote ..." starts a sentence).
      JOINED_RE.test(gap) ||
      (gap === ". " && text[start + 1] === "." && !VERB_NEXT_RE.test(text.slice(nextEnd)))
    ) {
      continue;
    }
    ends.push(end);
  }
  // Mentions and semicolons are looked up by position, so a long statement stays linear.
  const lookup: Lookup = { text, ordered, starts: ordered.map(([s]) => s), semicolons, initialsOnly };
  const kept: number[] = [];
  for (const pos of ends.sort((a, b) => a - b)) {
    if (!joins(lookup, kept.at(-1) ?? 0, pos)) kept.push(pos);
  }
  return kept;
}

interface Lookup {
  text: string;
  /** Mentions by start, and their starts. */
  ordered: readonly Mention[];
  starts: number[];
  semicolons: number[];
  initialsOnly: RegExp;
}

const SEMICOLON_AND_RE = /;\s*and\s+/y;
const LIST_END_RE = /\s*(?:[;.]|$)/y;
const CLAUSE_STOP_RE = /[;.]/;
const SPACE_RE = /\s+/y;
// "Writing, review, and editing" or "writing review editing" without a dash: review and editing, plus the
// original draft unless the statement names someone for it. Stands in for the slug until the end of a parse.
const EITHER = "writing";
const EITHER_RE = new RegExp(dotlessI("writing(?! - | ?:)"), "iuy");
const VERB_NEXT_RE = new RegExp(String.raw`^\s*(?!and(?!${W}))\p{Lowercase}`, "u"); // "and" continues a list; a lower-case word is a verb
const JOINED_RE = new RegExp(`[,;]|(?<!${W})and(?!${W})`, "u");
const AUTHOR_GAP_RE = new RegExp(String.raw`^(?:[\s.,]|(?<!${W})and(?!${W}))*$`, "u");

/**
 * Whether the end at `pos` falls inside one clause after all, given the clause so far from `start`:
 * a semicolon inside a list of authors ("T.A.R.-L., C.O.-P.; J.M.G.-R.: software", "Dunn, C.; all
 * other authors: visualization"), or the full stop between a clause of roles and the initials that
 * close it in a role-first statement ("Investigation, methodology. S.H.;").
 */
function joins(lookup: Lookup, start: number, pos: number): boolean {
  const { text, ordered, starts, semicolons } = lookup;
  if (text[pos] === ";") {
    const following = ordered[bisectLeft(starts, pos + 1)];
    if (following?.[2] !== "A") return false;
    // "methodology, Y.-C.Z.; and Y.D.;": "and" adds one last name to the list. Not "; and Y.D., software" or
    // "; and Y.D. wrote", which open a clause.
    SEMICOLON_AND_RE.lastIndex = pos;
    if (SEMICOLON_AND_RE.test(text) && SEMICOLON_AND_RE.lastIndex === following[0]) {
      const end = following[1];
      LIST_END_RE.lastIndex = end;
      if (LIST_END_RE.test(text)) return true;
      // In a role-first statement, a dotted name also ends it before a new clause ("; and N.Z. Methodology,
      // K.I."), but not before more names or "; and W.Z. Visualization.", which reads author first.
      // Spaces, not a colon, which takes the roles as the name's own; a blanked approval sentence leaves many.
      SPACE_RE.lastIndex = end;
      if (
        (ordered[0] as Mention)[2] === "R" &&
        text[end - 1] === "." &&
        SPACE_RE.test(text) &&
        opensClause(lookup, SPACE_RE.lastIndex)
      ) {
        return true;
      }
    }
    return onlyAuthors(lookup, start ? start + 1 : 0, pos);
  }
  // A dotted author can close a comma list before its shared verb.
  const following = bisectLeft(starts, text[pos] === "." ? pos + 1 : pos);
  if ((text[pos] === "." || text[pos - 1] === ".") && following < ordered.length) {
    const [s, e, kind] = ordered[following] as Mention;
    if (
      kind === "A" &&
      text.slice(s, e).includes(".") &&
      lookup.initialsOnly.test(text.slice(s, e)) &&
      VERB_NEXT_RE.test(text.slice(e)) &&
      AUTHOR_GAP_RE.test(text.slice(text[pos] === "." ? pos + 1 : pos, s)) &&
      onlyAuthors(lookup, start, pos)
    ) {
      const firstMention = bisectLeft(starts, start);
      for (let i = firstMention + 1; i < following; i += 1) {
        if (text.slice((ordered[i - 1] as Mention)[1], (ordered[i] as Mention)[0]).includes(",")) return true;
      }
    }
  }
  // Role-first statements only: in "DP; wrote the original draft. PP; conceived ..." the initials open a clause.
  if (text[pos] !== "." || ordered[0]?.[2] !== "R") return false;
  let i = bisectLeft(starts, start);
  if (i >= ordered.length || (starts[i] as number) >= pos) return false;
  for (; i < ordered.length && (starts[i] as number) < pos; i += 1) if (ordered[i]?.[2] !== "R") return false;
  const stop = semicolons[bisectLeft(semicolons, pos)] ?? text.length;
  if (!onlyAuthors(lookup, pos + 1, stop)) return false;
  // Only resolved initials close it: "editing. Sarah Macek;" or "MD;" opens the next clause.
  for (let k = bisectLeft(starts, pos + 1); k < ordered.length && (starts[k] as number) < stop; k += 1) {
    const [s, e, , value] = ordered[k] as Mention;
    if ((value as number) < 0 || !lookup.initialsOnly.test(text.slice(s, e))) return false;
  }
  return true;
}

/**
 * Whether a clause of a role-first statement opens at `pos`: roles before their names ("Methodology, K.I.",
 * "Supervision: F.D.", "Methodology, Software, K.I.") or a sentence about all authors. Roles with no name
 * before the next semicolon or full stop ("Methodology, Software.") are the last author's own.
 */
function opensClause({ text, ordered, starts }: Lookup, pos: number): boolean {
  if (text.startsWith("All ", pos)) return true;
  const at = bisectLeft(starts, pos);
  if (starts[at] !== pos) return false;
  let i = at;
  while ((ordered[i] as Mention)[2] === "R") {
    const next = ordered[i + 1];
    if (!next || CLAUSE_STOP_RE.test(text.slice((ordered[i] as Mention)[1], next[0]))) return false;
    i += 1;
  }
  // The loop stops at an author, the only other kind of mention.
  return i > at;
}

/**
 * Whether text[start:stop] names authors and holds nothing else but commas, "and", full stops and spaces:
 * "S.A.D. and M.R. conceptualized the project;" or "Funding was acquired by H.-J.L." is a sentence.
 */
function onlyAuthors({ text, ordered, starts }: Lookup, start: number, stop: number): boolean {
  let i = bisectLeft(starts, start);
  if (i >= ordered.length || (starts[i] as number) >= stop) return false;
  let at = start;
  for (; i < ordered.length && (starts[i] as number) < stop; i += 1) {
    const [s, e, kind] = ordered[i] as Mention;
    if (kind !== "A" || !AUTHOR_GAP_RE.test(text.slice(at, s))) return false;
    at = e;
  }
  return AUTHOR_GAP_RE.test(text.slice(at, stop));
}

/** First index whose value is at or after `start`, as Python's bisect_left. */
function bisectLeft(ends: number[], start: number): number {
  let lo = 0;
  let hi = ends.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((ends[mid] ?? 0) < start) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The role assignments in a free-text CRediT statement. Author indices refer to `authors`.
 *
 * This does not judge whether the text is a CRediT statement at all: check {@link namesCredit}
 * first, as an ICMJE list or prose can still name a common role word ("software").
 *
 * @throws RangeError when `statement` is longer than {@link MAX_STATEMENT_LENGTH}.
 */
export function parseStatement(statement: string, authorList: readonly StatementAuthor[]): ParsedStatement {
  if (statement.length > MAX_STATEMENT_LENGTH) {
    throw new RangeError(
      `A statement is read up to ${MAX_STATEMENT_LENGTH} characters; this one has ${statement.length}.`,
    );
  }
  const authors = authorList.map((a) => ({
    ...a,
    given: a.given.normalize("NFC"),
    surname: a.surname.normalize("NFC"),
    ...(a.alias ? { alias: a.alias.normalize("NFC") } : {}),
  }));
  const original = clean(statement.normalize("NFC")).replace(APPROVAL_RE, (m) => " ".repeat(m.length));
  let text = original;
  const unresolved: string[] = [];
  const unmatched: ParsedStatement["unmatched"] = [];
  const slugsOf: Set<string>[] = [];
  const unmatchedAt = new Map<string, number>();
  /** The placeholder for an unresolved token, one per distinct token. */
  const placeholder = (token: string, candidates: number[]) => {
    let k = unmatchedAt.get(token);
    if (k === undefined) {
      k = unmatched.push({ token, candidates, roles: [] }) - 1;
      unmatchedAt.set(token, k);
      slugsOf.push(new Set());
    }
    unresolved.push(token);
    return UNRESOLVED - k;
  };
  let mentions: Mention[] = findRoles(text).map(([s, e, slug]) => {
    EITHER_RE.lastIndex = s;
    return [
      s,
      e,
      "R",
      slug === "writing-review-editing" && e - s > EITHER.length && EITHER_RE.test(text) ? EITHER : slug,
    ];
  });
  const hasEither = mentions.some((m) => m[3] === EITHER);
  // Mask roles so their capitals ("Writing") are not read as initials.
  text = maskRanges(text, mentions);

  // Each spelling maps to every author it fits; one two authors share stays unresolved. Longest first,
  // and "Surname, Given" forms last, so they cannot take a name out of a list: "Ann Lee, Bo Wu".
  const variants = new Map<string, { needle: string; anyCase: boolean; hits: Set<number> }>();
  const add = (needle: string, anyCase: boolean, i: number) => {
    const key = `${anyCase ? 1 : 0}${needle}`;
    const entry = variants.get(key) ?? { needle, anyCase, hits: new Set<number>() };
    entry.hits.add(i);
    variants.set(key, entry);
  };
  authors.forEach((a, i) => {
    const [names, short] = nameVariants(a);
    for (const v of names) {
      if (v.includes(" ")) add(lower(v), true, i);
      else add(v, false, i);
    }
    for (const v of short) add(v, false, i);
  });
  // A shorter spelling is no author's own full name: "Wei Li" stays Wei Li though "Wei Xi Li" shortens to it.
  const own = new Set(variants.keys());
  // Nor may it equal a shortened form of another author's compound surname: "Ana Silva" for "Ana Maria" Silva
  // and "Ana" "Silva Costa" stays unresolved.
  const blocked = new Set(authors.flatMap((a) => oneSurnameWord(a).map(lower)));
  authors.forEach((a, i) => {
    for (const v of shorterNames(a)) {
      if (!own.has(`1${lower(v)}`) && !blocked.has(lower(v))) add(lower(v), true, i);
    }
  });
  const sortKey = (v: { needle: string; anyCase: boolean }) =>
    [v.needle.includes(",") ? 1 : 0, -[...v.needle].length, v.needle, v.anyCase ? 1 : 0] as const;
  const ordered = [...variants.values()].sort((x, y) => {
    const a = sortKey(x);
    const b = sortKey(y);
    for (let k = 0; k < a.length; k += 1) {
      if (a[k] !== b[k]) return (a[k] as number | string) < (b[k] as number | string) ? -1 : 1;
    }
    return 0;
  });
  const bracketNames = new Map<number, Mention>();
  let lowered = lower(text);
  for (const { needle, anyCase, hits } of ordered) {
    const masked: [number, number][] = [];
    // find returns every hit before any is masked, so the ranges can be masked together afterwards.
    for (const start of find(anyCase ? lowered : text, needle, text)) {
      const end = start + needle.length;
      if (hits.size === 1) {
        const mention: Mention = [start, end, "A", [...hits][0] as number];
        if (original.slice(start - 2, start) === " (" && original[end] === ")") bracketNames.set(start, mention);
        mentions.push(mention);
      } else {
        mentions.push([
          start,
          end,
          "A",
          placeholder(
            text.slice(start, end),
            [...hits].sort((a, b) => a - b),
          ),
        ]);
      }
      masked.push([start, end]);
    }
    text = maskRanges(text, masked);
    lowered = maskRanges(lowered, masked);
  }
  const allRanges: [number, number][] = [];
  for (const m of text.matchAll(ALL_RE)) {
    mentions.push([m.index, m.index + m[0].length, "A", m[1] || m[2] || m[3] ? OTHER_AUTHORS : ALL_AUTHORS]);
    allRanges.push([m.index, m.index + m[0].length]);
  }
  text = maskRanges(text, allRanges);
  // Role-first statements repeat each author's initials per role.
  // One compact given name can supply several initials ("Qinming" -> "QM").
  const maximum = authors.reduce(
    (limit, a) => Math.max(limit, [...a.given, ...a.surname].filter((c) => /\p{L}/u.test(c)).length),
    6,
  );
  const initials = initialsRegex(maximum);
  let joinedChoices: Map<string, ParsedStatement["unmatched"]> | undefined;
  const resolved = new Map<string, number[]>();
  const pending: [number, number, boolean][] = Array.from(text.matchAll(initials.scan), (m) => [
    m.index,
    m.index + m[0].length,
    false,
  ]);
  pending.reverse();
  while (pending.length) {
    const next = pending.pop();
    if (!next) break;
    let [tokenStart, tokenEnd] = next;
    const fragment = next[2];
    if (fragment) {
      while (tokenStart < tokenEnd) {
        const character = String.fromCodePoint(text.codePointAt(tokenStart) ?? 0);
        if (isUpper(character)) break;
        tokenStart += character.length;
      }
      while (tokenEnd > tokenStart && /[ -]/u.test(text[tokenEnd - 1] ?? "")) tokenEnd -= 1;
    }
    const token = text.slice(tokenStart, tokenEnd);
    if (!token) continue;
    if (!isUpper(first(token))) continue;
    // "G.M. (Giovanni Messina)" names one person, even when the bare initials fit someone else.
    const start = tokenEnd + 2;
    const bracket = bracketNames.get(start);
    if (bracket && bracketNameOf(token, original.slice(start, bracket[1]))) {
      bracket[0] = tokenStart;
      bracket[1] += 1;
      continue;
    }
    let hits = resolved.get(token);
    if (!hits) {
      hits = initialsCandidates(token, authors);
      resolved.set(token, hits);
    }
    if (hits.length === 0 && token.includes(". ")) {
      // "R.L. H.W." joins two people; "Q. M. L." is one. Split only when every part is a different author.
      const parts: [number, string][] = [];
      let from = 0;
      for (const cut of [...[...token.matchAll(/\. /g)].map((c) => c.index + 2), token.length]) {
        parts.push([tokenStart + from, token.slice(from, cut).trimEnd()]);
        from = cut;
      }
      const ids = parts.map(([, part]) => initialsCandidates(part, authors));
      if (ids.every((h) => h.length === 1) && new Set(ids.map((h) => h[0])).size === ids.length) {
        for (const [k, [at, part]] of parts.entries())
          mentions.push([at, at + part.length, "A", ids[k]?.[0] as number]);
        continue;
      }
      if (ids.some((h) => h.length > 1) && parts.every(([, part]) => [...part].filter(isUpper).length >= 2)) {
        const choices = parts.flatMap(([, part], i) => {
          const candidates = ids[i] as number[];
          return candidates.length === 1 ? [] : [{ token: part, candidates, roles: [] }];
        });
        if (joinedChoices === undefined) joinedChoices = new Map();
        joinedChoices.set(token, choices);
      }
    }
    // Wide tokens can join a known author to unknown initials; retry complete smaller tokens.
    if (hits.length === 0 && !fragment && chunksOf(token).length > 6) {
      const fragments: [number, number, boolean][] = [];
      let at = tokenStart;
      for (const part of token.matchAll(initialsRegex(6).scan)) {
        const begin = tokenStart + part.index;
        if ([...text.slice(at, begin)].some(isUpper)) fragments.push([at, begin, true]);
        fragments.push([begin, begin + part[0].length, true]);
        at = begin + part[0].length;
      }
      if ([...text.slice(at, tokenEnd)].some(isUpper)) fragments.push([at, tokenEnd, true]);
      if (fragments.some(([a, b]) => a !== tokenStart || b !== tokenEnd)) {
        for (const part of fragments.reverse()) pending.push(part);
        continue;
      }
    }
    if (hits.length === 1) {
      mentions.push([tokenStart, tokenEnd, "A", hits[0] as number]);
    } else if (fragment || [...token].filter(isUpper).length >= 2) {
      mentions.push([tokenStart, tokenEnd, "A", placeholder(token, hits)]);
    }
  }

  // "The remaining authors (C.D., E.F.)": names right after it say who it means, so it adds no one. Only
  // when the first is an author ("(UCL)", "PhD students" are not) and not an exception ("A.B. excepted").
  // Skipped when there is nothing to drop: the extra sort cost "by author" and "by role" 16% in CodSpeed.
  if (mentions.some((m) => m[3] === OTHER_AUTHORS)) {
    const sorted = [...mentions].sort(compareMentions);
    const excepted = (at: number) => {
      EXCEPTED_RE.lastIndex = at;
      return EXCEPTED_RE.test(original);
    };
    mentions = sorted.filter((m, i) => {
      const after = sorted[i + 1];
      return !(
        m[3] === OTHER_AUTHORS &&
        after?.[2] === "A" &&
        (after[3] as number) >= 0 &&
        APPOSITION_RE.test(original.slice(m[1], after[0])) &&
        !excepted(after[1])
      );
    });
  }

  // "under the supervision of C.D." and "supervised by C.D.": the role is C.D.'s, not the subject's. The
  // names after it leave the clause so they do not pair with its other roles; a name that is no author
  // leaves no one with it. Clause ends are found with them still in, as a full stop after the last name
  // ends the clause.
  mentions.sort(compareMentions);
  // "All other authors:" means everyone named before it, supervisors included, so that is read first.
  // Start of each "all other authors:" -> the authors named before it.
  const listed = new Map<number, Set<number | string>>();
  const named = new Set<number | string>();
  for (const [start, end, kind, value] of mentions) {
    COLON_RE.lastIndex = end;
    if (value === OTHER_AUTHORS && COLON_RE.test(original)) listed.set(start, new Set(named));
    if (kind === "A" && ((value as number) >= 0 || value === ALL_AUTHORS)) named.add(value);
  }
  const ends = clauseEnds(original, mentions, initials.whole);
  const assignments = new Set<string>();
  const supervisedBy = new Set<number>(); // where the names after "supervised by" start
  for (const m of original.matchAll(SUPERVISED_BY_RE)) supervisedBy.add(m.index + m[0].length);
  if (supervisedBy.size > 0 || mentions.some((m) => m[2] === "R" && m[3] === "supervision")) {
    const keptMentions: Mention[] = [];
    for (let n = 0; n < mentions.length; n += 1) {
      const mention = mentions[n] as Mention;
      const [start, end, kind, value] = mention;
      OF_RE.lastIndex = end;
      let open: number;
      if (
        value === "supervision" &&
        kind === "R" &&
        OF_RE.test(original) &&
        UNDER_RE.test(original.slice(Math.max(0, start - 40), start))
      ) {
        open = OF_RE.lastIndex;
      } else if (kind === "A" && supervisedBy.has(start)) {
        open = start;
        n -= 1; // the first name is in the list
      } else {
        keptMentions.push(mention);
        continue;
      }
      let at = open;
      for (
        let next = mentions[n + 1];
        next?.[2] === "A" &&
        (LIST_JOIN_RE.test(original.slice(at, next[0])) || (at === open && next[0] === open)) &&
        // A later name with a verb after it is the next clause's subject: "of A.B. and G.H. wrote ...".
        (at === open || !VERB_NEXT_RE.test(original.slice(next[1])));
        next = mentions[n + 1]
      ) {
        at = next[1];
        if ((next[3] as number) >= 0) assignments.add(`${next[3]} supervision`);
        n += 1;
      }
    }
    mentions = keptMentions;
  }

  const clauses = new Map<number, [number, Kind, number | string][]>();
  for (const [start, , kind, value] of mentions) {
    const k = bisectLeft(ends, start);
    const clause = clauses.get(k);
    if (clause) clause.push([start, kind, value]);
    else clauses.set(k, [[start, kind, value]]);
  }

  let drafted = false;
  let previousPeople: (number | string)[] = [];
  let previousPaired: (number | string)[] = []; // previousPeople, if their clause gave them roles
  // Whom previousPeople's "all other authors" left out, so the clause after it can leave out the same.
  let previousLeftOut: Set<number | string> | undefined;
  for (const [k, clause] of [...clauses].sort((a, b) => a[0] - b[0])) {
    const runs: [Kind, (number | string)[]][] = [];
    const starts: number[] = [];
    const leftOut: (Set<number | string> | undefined)[] = [];
    for (const [start, kind, value] of clause) {
      const last = runs.at(-1);
      if (last && last[0] === kind) last[1].push(value);
      else {
        runs.push([kind, [value]]);
        starts.push(start);
      }
    }
    // "A.B.: conceptualization; methodology": a clause of roles alone goes to the people before it,
    // unless it opens with a name the parser did not recognise.
    const leadIn = text.slice(k ? ends[k - 1] : 0, clause[0]?.[0]); // names found are masked
    if (runs.length === 1 && runs[0]?.[0] === "R" && previousPeople.length > 0 && !opensWithName(leadIn)) {
      runs.unshift(["A", previousPeople]);
      starts.unshift(-1);
    }
    // A trailing run with no partner (authors named after the last roles) is dropped.
    for (let r = 0; r + 1 < runs.length; r += 2) {
      type Run = [Kind, (number | string)[]];
      const [lead, follow] = [runs[r], runs[r + 1]] as [Run, Run];
      const [people, slugs] = lead[0] === "A" ? [lead[1], follow[1]] : [follow[1], lead[1]];
      let indices = people.filter((i) => (i as number) >= 0).map(Number);
      if (people.includes(ALL_AUTHORS) || (people.includes(OTHER_AUTHORS) && indices.length > 0)) {
        indices = authors.map((_, i) => i);
      } else if (people.includes(OTHER_AUTHORS)) {
        const at = lead[0] === "A" ? r : r + 1;
        // After another "all other authors", it leaves out the same authors.
        const before =
          listed.get(starts[at] as number) ??
          (at >= 2 ? (leftOut[at - 2] ?? new Set(runs[at - 2]?.[1])) : (previousLeftOut ?? new Set(previousPaired)));
        leftOut[at] = before;
        // After "all authors", everyone is named already.
        indices = before.has(ALL_AUTHORS) ? [] : authors.map((_, i) => i).filter((i) => !before.has(i));
      }
      if (
        slugs.includes("writing-original-draft") &&
        (indices.length > 0 || people.some((i) => (i as number) <= UNRESOLVED))
      ) {
        drafted = true;
      }
      for (const i of indices) for (const slug of slugs) assignments.add(`${i} ${slug}`);
      for (const i of people) {
        if ((i as number) <= UNRESOLVED)
          for (const slug of slugs) slugsOf[UNRESOLVED - (i as number)]?.add(String(slug));
      }
    }
    const lastPeople = runs.findLastIndex(([kind]) => kind === "A");
    if (lastPeople >= 0) {
      previousPeople = (runs[lastPeople] as [Kind, (number | string)[]])[1];
      previousPaired = lastPeople < runs.length - (runs.length % 2) ? previousPeople : [];
      previousLeftOut = leftOut[lastPeople];
    }
  }

  let writing = ["writing-review-editing"];
  if (hasEither) {
    const pairs = [...assignments];
    if (!drafted) writing = [...writing, "writing-original-draft"];
    for (const pair of pairs) {
      if (!pair.endsWith(` ${EITHER}`)) continue;
      assignments.delete(pair);
      for (const slug of writing) assignments.add(pair.replace(EITHER, slug));
    }
  }
  const roleOrder = (role: CreditRoleName) => CREDIT_ROLES.findIndex((r) => r.name === role);
  unmatched.forEach((u, k) => {
    u.roles = [...new Set([...(slugsOf[k] ?? [])].flatMap((slug) => (slug === EITHER ? writing : [slug])))]
      .map((slug) => ROLE_BY_SLUG.get(slug) as CreditRoleName)
      .sort((a, b) => roleOrder(a) - roleOrder(b));
  });
  // Keep the joined token's deterministic reading and surface its separate initials for review.
  const choicesByToken = joinedChoices;
  const reviewUnmatched =
    choicesByToken === undefined
      ? unmatched
      : unmatched.flatMap((entry) => {
          const choices = choicesByToken.get(entry.token);
          if (!choices) return [entry];
          const review = entry.roles.length > 0 ? [entry] : [];
          for (const choice of choices) {
            if (unmatchedAt.has(choice.token)) continue;
            unmatchedAt.set(choice.token, unmatchedAt.size);
            review.push(choice);
          }
          return review;
        });
  return {
    assignments: [...assignments]
      .map((pair) => {
        const [i, slug] = pair.split(" ");
        return { author: Number(i), role: ROLE_BY_SLUG.get(slug ?? "") as CreditRoleName };
      })
      .sort((a, b) => a.author - b.author || roleOrder(a.role) - roleOrder(b.role)),
    unresolved,
    unmatched: reviewUnmatched,
  };
}
