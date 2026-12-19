// biome-ignore lint/style/noRestrictedImports: the shared name data ships in the census wheel and bundles into this package.
import NAME_PARTS from "../../census/src/census/name-parts.json" with { type: "json" };
import type { Contribution, Contributor, ContributorType, Group, Member, Person } from "./author";
import {
  isGroup,
  isPerson,
  isShareableId,
  isUsableAuthorName,
  isValidOrcid,
  isValidRor,
  MAX_AUTHOR_NAME_LENGTH,
  MAX_AUTHORS,
  MAX_GROUP_MEMBERS,
  normalizeOrcid,
  normalizeRor,
  ORCID_INPUT_REGEX,
} from "./author";
import { CREDIT_ROLES } from "./credit-roles";

/**
 * Parse a single display name string into first / middle / surname parts.
 * Mirrors the logic from the original Python app's `extract_name_parts()`.
 *
 * Rules:
 *  - Strip punctuation/digits, keeping Unicode letters, combining marks,
 *    apostrophes, hyphens and whitespace (so "José", "O'Brien" and
 *    "Mary-Jane" survive intact)
 *  - First token  → firstName
 *  - Last token   → surname  (when >1 token), with any particles just before
 *                   it, in any case ("Anne van der Berg" → "van der Berg",
 *                   "Anne DE LA CRUZ" → "DE LA CRUZ"), as the
 *                   "van der Berg, Anne" form already reads it
 *  - Middle token → middleName (first of any tokens left between the two)
 *  - A lower-case particle two words before the end starts a compound surname
 *    ("Ana de Sousa Santos" → "de Sousa Santos"); a capitalised one only in an
 *    all-capitals name ("Li Da Wei Zhang" → "Zhang"), and none before a
 *    devotional given-name end (`NAME_GIVEN_ENDS`: "Maria de Fátima Silva")
 *  - A trailing suffix (`NAME_SUFFIXES`, any accent: "Jr.", "Júnior") ends the
 *    name, not the surname
 *  - Titles before the name and credentials after it (`withoutTitles`: "Dr.",
 *    "Ada Lovelace, M.D., Ph.D.") are not name parts
 *  - Run-together initials split ("J.R.R." → "J", "R", "R"), but the last word
 *    keeps its dots
 *
 * A single-token name (e.g. "Madonna") yields a firstName with empty
 * middleName and surname. That is intentional, not an error.
 */
export function parseNameParts(name: string): {
  firstName: string;
  middleName: string;
  surname: string;
} {
  name = withoutTitles(name);
  const commaParts = splitCommaSuffix(name)[0]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (commaParts.length === 2 && isSurnamePart(commaParts[0] ?? "") && isGivenNamePart(commaParts[1] ?? "")) {
    const surname = cleanNamePart(commaParts[0] ?? "");
    const givenParts = nameWords(commaParts[1] ?? "");
    return {
      firstName: givenParts[0] ?? "",
      middleName: givenParts.length > 1 ? (givenParts[1] ?? "") : "",
      surname,
    };
  }

  // Keep the straight apostrophe plus the typographic (U+2019) and modifier
  // (U+02BC) variants that iOS/Word autocorrect emit, so "O'Brien" survives.
  // The last word keeps its dots together: an unknown credential is one word, not initials.
  const parts = name.includes(".") ? lastWordWhole(name) : nameWords(name);

  // Where the surname starts: the last token, pulled back over particles,
  // never into the first name.
  // A generational suffix ends the name, not the surname ("King Jr.").
  const end = parts.length > 2 && isSuffix(parts.at(-1) ?? "") ? parts.length - 1 : parts.length;
  let surnameStart = Math.max(end - 1, 1);
  // "Ana de Sousa Santos": a particle two words before the end starts a compound surname, as
  // publishers mark up Iberian names, unless it is part of a given name ("Maria de Fátima Silva").
  const lead = end - 3;
  if (
    lead >= 1 &&
    isParticle(parts[lead] ?? "") &&
    // "Li Da Wei Zhang": a capitalised particle may be a given name, unless the whole name is in capitals.
    (parts[lead] === parts[lead]?.toLowerCase() || parts.join(" ") === parts.join(" ").toUpperCase()) &&
    !isGivenNameEnd(parts[lead + 1] ?? "") &&
    !parts.slice(lead + 1, end).some((part) => /^\p{L}\p{M}*$/u.test(part))
  )
    surnameStart = lead;
  while (surnameStart > 1 && isParticle(parts[surnameStart - 1] ?? "")) surnameStart -= 1;

  const firstName = parts[0] ?? "";
  const surname = parts.slice(surnameStart, end).join(" ");
  const middleName = surnameStart > 1 ? (parts[1] ?? "") : "";

  return { firstName, middleName, surname };
}

/**
 * Degrees and licences written after a name ("Ph.D.", "MD"), lower case without dots. Exported so
 * integrations that cannot run this code (the Typst package) read the same list.
 */
export const NAME_CREDENTIALS: readonly string[] = [
  "ba",
  "bs",
  "bsc",
  "dds",
  "dmd",
  "dphil",
  "dvm",
  "edd",
  "ma",
  "mba",
  "mbbs",
  "mbchb",
  "md",
  "mph",
  "mphil",
  "ms",
  "msc",
  "pharmd",
  "phd",
  "pt",
  "rn",
];
const CREDENTIALS = new Set(NAME_CREDENTIALS);

/** Titles written before a name ("Dr.", "Prof."), lower case without the dot. */
export const NAME_TITLES: readonly string[] = ["dr", "prof"];
const TITLES = new Set(NAME_TITLES);

/**
 * A credential after a name: one with dots ("M.D.") or a capital inside ("PhD", "MSc") anywhere, and one
 * in capitals after a comma ("Ada Lovelace, MD"). Capitals alone stay, as "Lovelace MD" may be initials,
 * and so does a capitalised word, a name in "Jun Ma" and "Li Wei, Ma, Chen Jing".
 */
function isCredential(word: string, afterComma = false): boolean {
  const bare = word.replaceAll(".", "");
  if (!CREDENTIALS.has(bare.toLowerCase())) return false;
  return word.includes(".") || (/\p{Lu}/u.test(bare.slice(1)) && (afterComma || bare !== bare.toUpperCase()));
}

/** A title before a name, unless in capitals without a dot ("DR van Leeuwenhoek" has initials). */
function isTitle(word: string): boolean {
  return TITLES.has(word.replace(/\.$/, "").toLowerCase()) && (word.endsWith(".") || word !== word.toUpperCase());
}

/**
 * The name without the titles before it and the credentials after it ("Dr. Ada Lovelace, M.D., Ph.D." is
 * "Ada Lovelace"), keeping at least two words and more than a bare surname, so "Dr. Lovelace" stays whole and
 * "Lovelace, M.D." and "de Lovelace, MD" keep their initials. In a name already inverted, a credential needs
 * a comma of its own ("Lovelace, Ada, M.D."), as "Curie, Marie M.S." ends in initials. Two words before a
 * comma read as a name, so "Santos Silva, M.A." and "Zhang Wei, M.D." lose what may be initials.
 */
function withoutTitles(name: string): string {
  // Most names have neither: skip the word split for them, as share links parse every name.
  if (
    !(CREDENTIALS.has(lastWord(name).replaceAll(".", "").toLowerCase()) || TITLES.has(firstWord(name).toLowerCase()))
  ) {
    return name;
  }
  const words = name.trim().split(/\s+/);
  // A word before ", PhD" is a credential in any form ("Lovelace MD, PhD").
  let listed = false;
  while (words.length > 2) {
    const last = (words.at(-1) ?? "").replace(/,$/, "");
    const before = (words.at(-2) ?? "").replace(/,$/, "");
    const afterComma = before !== words.at(-2);
    const inverted = !(afterComma || listed) && words.slice(0, -2).some((word) => word.endsWith(","));
    if (
      inverted ||
      !isCredential(last, afterComma || listed) ||
      isSurnamePart(words.slice(0, -2).concat(before).join(" "))
    )
      break;
    listed = afterComma;
    words.pop();
    words[words.length - 1] = before;
  }
  while (words.length > 2 && isTitle(words[0] ?? "") && !isSurnamePart(words.slice(1).join(" "))) words.shift();
  return words.join(" ");
}

const WORD_END_RE = /[\s,]/u;
const SPACE_RE = /\s/u;
const TITLE_END_RE = /[\s.]/u;

/** The last word of a name, without the spaces and commas after it. */
function lastWord(name: string): string {
  let end = name.length;
  while (end > 0 && WORD_END_RE.test(name[end - 1] as string)) end -= 1;
  let start = end;
  while (start > 0 && !WORD_END_RE.test(name[start - 1] as string)) start -= 1;
  return name.slice(start, end);
}

/** The first word of a name, up to a space or dot. */
function firstWord(name: string): string {
  let start = 0;
  while (start < name.length && SPACE_RE.test(name[start] as string)) start += 1;
  let end = start;
  while (end < name.length && !TITLE_END_RE.test(name[end] as string)) end += 1;
  return name.slice(start, end);
}

/** `nameWords` of a name whose last word keeps its dots. */
function lastWordWhole(name: string): string[] {
  const words = name.trim().split(/\s+/);
  const last = words.pop() ?? "";
  return [...nameWords(words.join(" ")), cleanNamePart(last)].filter(Boolean);
}

/** A name part with the punctuation and digits `parseNameParts` drops removed. */
export function cleanNamePart(value: string): string {
  // Keep the middle dots (・ ·) and joiners (ZWNJ, ZWJ) that spell names in ja, ca and fa, and the
  // Unicode hyphens (U+2010, U+2011) publishers put in double-barrelled names ("Culshaw‐Maurer").
  return value.replace(/[^\p{L}\p{M}'’ʼ\-\u2010\u2011\s・·\u200C\u200D]/gu, "").trim();
}

/** A run of scripts written without spaces between family and given name. */
const UNSPACED_NAME_REGEX = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]+$/u;

/**
 * Build initials from name parts (e.g. "Grace B. Hopper" → "GBH").
 * Only uses first letter of each non-empty part. The surname gives the letter
 * of its first word that is not a particle, so "Anne van der Berg" is "AB"
 * however the name was entered or imported. A single-token CJK name
 * ("王小明") has no initials to take, so the whole name is the label, as is a
 * name with no lettered part (a row still named by its ORCID iD).
 */
export function buildInitials(name: string, firstName: string, middleName: string, surname: string): string {
  if (ORCID_INPUT_REGEX.test(name.trim())) return normalizeOrcid(name.trim());
  if (!(middleName || surname) && UNSPACED_NAME_REGEX.test(firstName)) return firstName;
  const parts = [firstName, middleName, surnameCore(surname)].filter((part) => /\p{L}/u.test(part));
  if (parts.length === 0) return name.trim();
  return (
    parts
      // Keep an astral letter whole, skip punctuation, and retain a letter
      // whose upper case is two characters ("ß" → "SS").
      .map((p) => {
        const letter = p.match(/\p{L}/u)?.[0] ?? "";
        const upper = letter.toUpperCase();
        return [...upper].length === 1 ? upper : letter;
      })
      .join("")
  );
}

/**
 * Given a list of raw name strings, parse them and assign unique initials.
 *
 * When two authors would share the same initials, we disambiguate by
 * appending lowercase characters from the surname, matching the original
 * Python app's `generate_unique_initials()` strategy.
 */
export function createAuthor(
  name: string,
  overrides?: {
    id?: string;
    orcid?: string;
    contributorType?: ContributorType;
    contributions?: Contribution[];
    /** Shares first authorship. Outside the CRediT taxonomy; see ContributorSchema. */
    equalContribution?: boolean;
    /** Is a corresponding author. Outside the CRediT taxonomy; see ContributorSchema. */
    corresponding?: boolean;
    /**
     * Pre-split name parts, for callers that already hold structured names
     * (e.g. JATS `<surname>`/`<given-names>`). Re-parsing a joined string
     * cannot recover a multi-word surname: "Ana García López" parses back as
     * surname "López" with "García" as a middle name, which also changes initials.
     */
    firstName?: string;
    middleName?: string;
    surname?: string;
  },
): Person {
  name = cleanText(name);
  const parsed = parseNameParts(name);
  const firstName = overrides?.firstName === undefined ? parsed.firstName : cleanText(overrides.firstName);
  const middleName = overrides?.middleName === undefined ? parsed.middleName : cleanText(overrides.middleName);
  const surname = overrides?.surname === undefined ? parsed.surname : cleanText(overrides.surname);

  // Punctuation-only names ("-- --") survive cleanNamePart, which keeps hyphens
  // and apostrophes. Share one predicate with ContributorSchema.name: a schema that
  // accepts what this throws on turns a bad import into a crash, and the
  // reverse silently admits a nameless contributor.
  if (!isUsableAuthorName(name)) {
    throw new Error("Author name must contain at least one letter.");
  }
  if (name.length > MAX_AUTHOR_NAME_LENGTH) {
    throw new Error(`Author name must be ${MAX_AUTHOR_NAME_LENGTH} characters or fewer.`);
  }

  if (overrides?.orcid && !isValidOrcid(overrides.orcid)) {
    throw new Error(`Invalid ORCID iD: "${overrides.orcid}"`);
  }

  return {
    kind: "person",
    id: overrides?.id ?? globalThis.crypto.randomUUID(),
    name,
    firstName,
    middleName,
    surname,
    initials: buildInitials(name, firstName, middleName, surname),
    ...(overrides?.orcid ? { orcid: normalizeOrcid(overrides.orcid) } : {}),
    contributorType: overrides?.contributorType ?? "author",
    contributions: normalizeContributions(overrides?.contributions),
    equalContribution: overrides?.equalContribution ?? false,
    corresponding: overrides?.corresponding ?? false,
  };
}

/**
 * `createAuthor` for one imported row, as a list for `flatMap`: empty when the
 * row has no usable name, so one bad row is skipped rather than aborting the
 * whole import.
 */
export function tryCreateAuthor(...args: Parameters<typeof createAuthor>): Person[] {
  try {
    return [createAuthor(...args)];
  } catch {
    return [];
  }
}

/** `createGroup` for one imported row, as a list for `flatMap`: empty when it throws. */
export function tryCreateGroup(...args: Parameters<typeof createGroup>): Group[] {
  try {
    return [createGroup(...args)];
  } catch {
    return [];
  }
}

/**
 * Chip text for a group: its alias, else the first letter of each word of the name, skipping a
 * leading "The". A name of one word ("COVIDSurg", an unspaced "新冠协作组") stays whole.
 */
export function groupInitials(name: string, alias?: string): string {
  if (alias?.trim()) return alias.trim();
  const words = name.split(/\s+/).filter((word) => /\p{L}/u.test(word));
  const kept = words.length > 1 && /^the$/i.test(words[0] ?? "") ? words.slice(1) : words;
  if (kept.length === 1) return kept[0] ?? name.trim();
  const letters = kept.map((word) => [...(word.match(/\p{L}/u)?.[0] ?? "")][0]?.toUpperCase() ?? "").join("");
  return letters || name.trim();
}

/** Group members as stored: clean names without ";", no blanks, no repeated person link. */
function cleanMembers(members: readonly Member[] | undefined): Member[] {
  const linked = new Set<string>();
  const out: Member[] = [];
  for (const member of members ?? []) {
    // CSV splits its Members cell on ";", so a name keeps none ("Smith; J" would come back as two).
    const name = cleanText(member.name.replaceAll(";", ",")).slice(0, MAX_AUTHOR_NAME_LENGTH);
    if (!name || out.length >= MAX_GROUP_MEMBERS) continue;
    const personId = member.personId && !linked.has(member.personId) ? member.personId : undefined;
    if (personId) linked.add(personId);
    out.push(personId ? { name, personId } : { name });
  }
  return out;
}

/** A consortium row. Throws on an unusable name or an invalid ROR id, as `createAuthor` does. */
export function createGroup(
  name: string,
  overrides?: {
    id?: string;
    alias?: string;
    ror?: string;
    members?: readonly Member[];
    membersAre?: Group["membersAre"];
    contactId?: string;
    contributorType?: ContributorType;
    contributions?: Contribution[];
  },
): Group {
  name = cleanText(name);
  if (!isUsableAuthorName(name)) throw new Error("Author name must contain at least one letter.");
  if (name.length > MAX_AUTHOR_NAME_LENGTH) {
    throw new Error(`Author name must be ${MAX_AUTHOR_NAME_LENGTH} characters or fewer.`);
  }
  if (overrides?.ror && !isValidRor(overrides.ror)) throw new Error(`Invalid ROR id: "${overrides.ror}"`);
  const alias = overrides?.alias ? cleanText(overrides.alias).slice(0, MAX_AUTHOR_NAME_LENGTH) : "";
  const members = cleanMembers(overrides?.members);
  const contactId = members.some((member) => member.personId === overrides?.contactId)
    ? overrides?.contactId
    : undefined;
  return {
    kind: "group",
    id: overrides?.id ?? globalThis.crypto.randomUUID(),
    name,
    initials: groupInitials(name, alias),
    ...(alias ? { alias } : {}),
    ...(overrides?.ror ? { ror: normalizeRor(overrides.ror) } : {}),
    members,
    membersAre: overrides?.membersAre ?? "collaborators",
    ...(contactId ? { contactId } : {}),
    contributorType: overrides?.contributorType ?? "author",
    contributions: normalizeContributions(overrides?.contributions),
  };
}

/**
 * One Unicode form, so a decomposed "é" (e + accent, as macOS file names give
 * it) and a precomposed one make the same contributor. Control characters (a
 * pasted line break, Word's Shift+Enter) become a space: XML cannot hold most
 * of them, and they would hide where one word ends.
 */
function cleanText(value: string): string {
  // One match per whitespace run: a pattern that backtracks through a long run of spaces is quadratic.
  return value
    .normalize("NFC")
    .replace(/[\s\p{Cc}]+/gu, (run) => (/\p{Cc}/u.test(run) ? " " : run))
    .trim();
}

/**
 * Project an arbitrary contributions list onto the canonical CREDIT_ROLES order
 * and length, keyed by role name. Imported, shared, or older-export data may
 * list contributions in a different order or with roles missing; the matrix and
 * heatmap index contributions positionally, so they must be canonicalized here.
 */
export function normalizeContributions(contributions?: Contribution[]): Contribution[] {
  // Merge duplicate role entries (legal in an imported array) by keeping the
  // highest score, rather than letting a trailing 0 silently erase a real score.
  const scoreByRole = new Map<string, number>();
  for (const c of contributions ?? []) {
    scoreByRole.set(c.role, Math.max(scoreByRole.get(c.role) ?? 0, c.score));
  }
  return CREDIT_ROLES.map((r) => ({ role: r.name, score: scoreByRole.get(r.name) ?? 0 }));
}

/**
 * Assign unique initials across a list of authors without mutating the input.
 * Returns a new array of authors; the originals are left untouched.
 */
export function deduplicateAuthorInitials<T extends Contributor>(authors: T[]): T[] {
  // The loop is quadratic when initials repeat; an oversized list is rejected by the caller anyway.
  if (authors.length > MAX_AUTHORS) return authors;
  const existingInitials = new Set<string>();

  return authors.map((author) => {
    const initials = author.initials;
    // Continue from the letter the initials took, past any particles; a suffix is a letter, never "'" or "-".
    const surnameCodePoints = [...surnameCore(isPerson(author) ? author.surname : "")].filter((c) => /\p{L}/u.test(c));
    let attempt = initials;
    let extraIdx = 1;

    while (existingInitials.has(attempt)) {
      if (extraIdx < surnameCodePoints.length) {
        attempt = initials + (surnameCodePoints[extraIdx]?.toLowerCase() ?? String(extraIdx));
        extraIdx += 1;
      } else {
        // Keep counting: a fixed suffix loops forever when it is already taken.
        attempt = initials + String(extraIdx);
        extraIdx += 1;
      }
    }

    existingInitials.add(attempt);
    return { ...author, initials: attempt };
  });
}

/**
 * Rebuild a roster under the rules every caller shares: at most `MAX_AUTHORS`
 * rows, ids unique and shareable in a link, and initials re-derived and
 * deduplicated. Throws when there are too many rows, or on a row
 * `createAuthor` cannot rebuild. A row that comes out unchanged is returned
 * as the same object, so memoised rows and cached reviews keep it.
 */
export function normalizeRoster(authors: Contributor[]): Contributor[] {
  if (authors.length > MAX_AUTHORS) {
    throw new Error(`A draft can contain at most ${MAX_AUTHORS} contributors.`);
  }
  // Ids key every lookup and must survive a share link: an imported duplicate or unshareable id gets
  // a fresh one, and a group's link to a re-keyed person follows it.
  const seenIds = new Set<string>();
  const renamed = new Map<string, string>();
  const ids = authors.map((author) => {
    const id = isShareableId(author.id) && !seenIds.has(author.id) ? author.id : globalThis.crypto.randomUUID();
    seenIds.add(id);
    if (id !== author.id && isPerson(author) && !renamed.has(author.id)) renamed.set(author.id, id);
    return id;
  });
  const link = personLink(new Set(authors.flatMap((author, i) => (isPerson(author) ? [ids[i] ?? ""] : []))), renamed);
  const rebuilt = deduplicateAuthorInitials(
    authors.map((author, i) => {
      const id = ids[i] ?? globalThis.crypto.randomUUID();
      if (!isPerson(author)) {
        // A link to a row that is gone, or to a group, is dropped and the member's name kept.
        const members = author.members.map(({ name, personId }) => {
          const linked = link(personId);
          return linked ? { name, personId: linked } : { name };
        });
        return createGroup(author.name, { ...author, id, members, contactId: link(author.contactId) });
      }
      return createAuthor(author.name, {
        id,
        orcid: author.orcid,
        contributorType: author.contributorType,
        contributions: author.contributions,
        equalContribution: author.equalContribution,
        corresponding: author.corresponding,
        ...consistentNameParts(author),
      });
    }),
  );
  return rebuilt.map((author, index) => {
    const original = authors[index];
    return original && isSameAuthor(original, author) ? original : author;
  });
}

/**
 * The person a group's link names: `id` while it is a person's id in `personIds`, else the id that
 * person was given (`renamed`, old id to new), else none.
 */
function personLink(personIds: ReadonlySet<string>, renamed: ReadonlyMap<string, string>) {
  return (id: string | undefined): string | undefined => {
    if (id === undefined || personIds.has(id)) return id;
    const to = renamed.get(id);
    return to && personIds.has(to) ? to : undefined;
  };
}

/**
 * Re-point each group's member links and contact after person rows changed id (`renamed`, old id
 * to new). A link to a row `rows` does not hold is dropped and the member's name kept; the contact
 * goes with its link. Rows that need no change come back as the same objects.
 */
export function relinkGroups(rows: Contributor[], renamed: ReadonlyMap<string, string> = new Map()): Contributor[] {
  const link = personLink(new Set(rows.filter(isPerson).map((row) => row.id)), renamed);
  return rows.map((row) => {
    if (!isGroup(row)) return row;
    const linked = new Set<string>();
    const members = row.members.map((member) => {
      const to = link(member.personId);
      const personId = to && !linked.has(to) ? to : undefined;
      if (personId) linked.add(personId);
      if (personId === member.personId) return member;
      return personId ? { name: member.name, personId } : { name: member.name };
    });
    const to = link(row.contactId);
    const contactId = to && linked.has(to) ? to : undefined;
    if (contactId === row.contactId && members.every((member, i) => member === row.members[i])) return row;
    const { contactId: _old, ...rest } = row;
    return { ...rest, members, ...(contactId ? { contactId } : {}) };
  });
}

/** Field-by-field equality, contributions included, for the shape `createAuthor` builds. */
function isSameAuthor(a: Contributor, b: Contributor): boolean {
  const keys = Object.keys(b);
  const same = (key: string) => {
    if (key === "contributions") {
      return (
        a.contributions.length === b.contributions.length &&
        a.contributions.every((c, i) => c.role === b.contributions[i]?.role && c.score === b.contributions[i]?.score)
      );
    }
    const [x, y] = [a, b].map((row) => (row as unknown as Record<string, unknown>)[key]);
    return key === "members" ? JSON.stringify(x) === JSON.stringify(y) : x === y;
  };
  return Object.keys(a).length === keys.length && keys.every(same);
}

/**
 * The stored name parts, while they still describe the name. Re-parsing the
 * name cannot recover a structured import's multi-word surname ("García
 * López"); a rename re-parses, so parts that no longer fit are dropped.
 *
 * Parts fit when, word for word, the name opens with the first name, closes
 * with the surname, and the middle name opens what lies between. Without a
 * surname the first and middle names must be the whole name. Explicit family-first
 * parts also fit when they spell the whole name, with or without spaces.
 * A family-only name fits when the surname spells the whole name.
 * A comma-form suffix follows the supplied family name.
 */
function consistentNameParts(author: Person): Pick<Person, "firstName" | "middleName" | "surname"> | undefined {
  const { name, firstName, middleName, surname } = author;
  if (![firstName, middleName, surname].every((part) => typeof part === "string")) return undefined;
  const parts = { firstName, middleName, surname };
  const [unsuffixed, commaSuffix] = splitCommaSuffix(name);
  const words = name.trim().split(/\s+/);
  const withoutSuffix =
    words.length > 1 && isSuffix(cleanNamePart(words.at(-1) ?? "")) ? words.slice(0, -1).join(" ") : name;
  if (commaSuffix && surname) {
    const compact = (value: string) => cleanNamePart(value).replace(/\s/g, "");
    const familyWords = cleanNamePart(surname).split(/\s+/).length;
    // A comma inside a supplied field does not invert the name.
    if (
      [name, withoutSuffix].some((value) => {
        const named = cleanNamePart(value).split(/\s+/);
        const givenSpan = named.slice(0, named.length - familyWords).join("");
        return compact(value.split(",")[0] ?? "") !== givenSpan && namePartsFit(value, parts);
      })
    )
      return parts;
    const familyFirst = compact([surname, firstName, middleName].join(" "));
    return [name, withoutSuffix, unsuffixed].some((value) => compact(value) === familyFirst) ? parts : undefined;
  }
  if ([name, withoutSuffix].some((value) => namePartsFit(value, parts))) return parts;
  if (commaSuffix) return namePartsFit(unsuffixed, parts) ? parts : undefined;
  return undefined;
}

/** Whether the supplied parts fit this display name without treating a final word as a separate suffix. */
export function namePartsFit(
  name: string,
  { firstName, middleName, surname }: Pick<Person, "firstName" | "middleName" | "surname">,
): boolean {
  const cleanWords = (text: string) => cleanNamePart(text).split(/\s+/).filter(Boolean);
  const opens = (whole: string[], part: string[]) => part.every((word, i) => whole[i] === word);
  // Stored joined initials and newly split initials must both fit a saved display.
  const fitsWords = (words: (text: string) => string[]): boolean => {
    const [named, first, middle, last] = [name, firstName, middleName, surname].map(words) as [
      string[],
      string[],
      string[],
      string[],
    ];
    const between = named.slice(first.length, named.length - last.length);
    const fits =
      first.length > 0 &&
      first.length + last.length <= named.length &&
      opens(named, first) &&
      opens([...named].reverse(), [...last].reverse()) &&
      opens(between, middle) &&
      (last.length > 0 || between.length === middle.length);
    const familyOnly = first.length === 0 && middle.length === 0 && named.join(" ") === last.join(" ");
    const familyFirst =
      first.length > 0 && last.length > 0 && named.join("") === [...last, ...first, ...middle].join("");
    return fits || familyFirst || familyOnly;
  };
  return fitsWords(cleanWords) || fitsWords(nameWords);
}

/**
 * Surname particles that stay attached to the surname ("van der Berg, Anne"),
 * lower case with a straight apostrophe. Not "y", which joins two surnames
 * ("Ortega y Gasset") rather than leading one. Exported so integrations that cannot run this
 * code (the Typst package) read the same list.
 */
export const NAME_PARTICLES: readonly string[] = NAME_PARTS.particles;
const PARTICLES = new Set(NAME_PARTICLES);

/** Generational suffixes that end a name rather than the surname ("Martin Luther King Jr."). */
export const NAME_SUFFIXES: readonly string[] = NAME_PARTS.suffixes;

/** A generational suffix, with or without its dot, in any case and with any accent ("Júnior"). */
export function isSuffix(word: string): boolean {
  return NAME_SUFFIXES.includes(withoutAccents(word).toLowerCase().replace(/\.$/, ""));
}

function withoutAccents(word: string): string {
  return word.normalize("NFD").replace(/\p{M}/gu, "");
}

/**
 * An inverted name without the generational suffix after its surname or given
 * names, and that suffix: "King Jr., Martin" and "King, Martin, Jr." give
 * ["King, Martin", "Jr."]. Any other name comes back whole, with no suffix.
 */
export function splitCommaSuffix(name: string): [string, string] {
  const [surname = "", given = "", after, ...rest] = name.split(",").map((part) => part.trim());
  if (!given || rest.length > 0) return [name, ""];
  if (after !== undefined) return isSuffix(after) ? [`${surname}, ${given}`, after] : [name, ""];
  const words = surname.split(/\s+/);
  const suffix = words.pop() ?? "";
  return words.length > 0 && isSuffix(suffix) ? [`${words.join(" ")}, ${given}`, suffix] : [name, ""];
}

/**
 * The words that end a devotional given name after a particle ("Maria de Fátima", "María del
 * Pilar", "Maria das Graças"), without accents: such a particle starts no compound surname.
 */
export const NAME_GIVEN_ENDS: readonly string[] = [
  "angeles",
  "belen",
  "carmen",
  "carmo",
  "cassia",
  "concepcion",
  "conceicao",
  "deus",
  "dios",
  "dolores",
  "dores",
  "fatima",
  "graca",
  "gracas",
  "guadalupe",
  "lourdes",
  "lurdes",
  "luz",
  "mar",
  "mercedes",
  "montserrat",
  "nazare",
  "penha",
  "pilar",
  "rocio",
  "rosario",
  "socorro",
];
const GIVEN_NAME_ENDS = new Set(NAME_GIVEN_ENDS);

function isGivenNameEnd(word: string): boolean {
  return GIVEN_NAME_ENDS.has(withoutAccents(word).toLowerCase());
}

/** A surname particle, in any case and with any apostrophe ("Van", "van’t"). */
function isParticle(word: string): boolean {
  return PARTICLES.has(word.toLowerCase().replace(/[’ʼ]/gu, "'"));
}

/** The surname from its first word that is not a particle ("van der Berg" → "Berg"), or whole if it has none. */
function surnameCore(surname: string): string {
  const words = surname.split(/\s+/).filter(Boolean);
  const start = words.findIndex((word) => !isParticle(word));
  return start === -1 ? surname : words.slice(start).join(" ");
}

/** A bare surname: one word, or particles followed by one word. Never an ORCID. */
function isSurnamePart(text: string): boolean {
  if (ORCID_INPUT_REGEX.test(text)) return false;
  const words = text.split(/\s+/).filter(Boolean);
  // "King Jr.": a suffix may follow the surname.
  if (words.length > 1 && isSuffix(words.at(-1) ?? "")) words.pop();
  const last = words.pop();
  if (!last || !/\p{L}/u.test(last)) return false;
  return words.every(isParticle);
}

/** A given-name fragment: up to three words, each a name or initials ("J.", "F.R.", "Marie"). */
function isGivenNamePart(text: string): boolean {
  if (ORCID_INPUT_REGEX.test(text)) return false;
  const words = text.split(/\s+/).filter(Boolean);
  return (
    words.length > 0 &&
    words.length <= 3 &&
    words.every((word) => /^(?:\p{L}[\p{L}\p{M}'’ʼ-]*\.?|\p{L}\.(?:-?\p{L}\.?)*)$/u.test(word))
  );
}

/** The words of a name part, cleaned, with run-together initials apart ("F.R." is "F", "R"). */
export function nameWords(text: string): string[] {
  // Most names have no dot; skip the per-word test for them.
  let dotted = text;
  if (text.includes(".")) {
    const dottedInitials = /^(?:\p{L}\p{M}*\.-?)+\p{L}\p{M}*\.?,?$/u;
    dotted = text.replace(/\S+/gu, (word) => (dottedInitials.test(word) ? word.replace(/\.(\p{L})/gu, ". $1") : word));
  }
  return cleanNamePart(dotted).match(/\S+/gu) ?? [];
}

/**
 * Split typed or pasted text into contributor name tokens. Line breaks of any
 * kind (including Word's Shift+Enter, U+000B) and semicolons always separate. A comma is ambiguous on its own: it separates
 * contributors ("Marie Curie, Grace Hopper") or the halves of one inverted name
 * ("Curie, Marie"), so the choice is made per line, over the whole chunk list
 * rather than per comma: a line is read as inverted names only when its chunks
 * pair up cleanly as surname + given name. Anything else is a delimiter list.
 */
export function splitNameList(text: string): string[] {
  return text
    .split(/[\n\r\v\f;]+/)
    .flatMap((line) => splitCommaLine(line))
    .map((part) => part.trim())
    .filter(Boolean);
}

function splitCommaLine(line: string): string[] {
  const chunks = line
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  // "Santos, Junior, Silva, Ana": the chunks pair up as inverted names before "Junior" can be a suffix.
  const pairs = invertedPairs(chunks);
  if (pairs) return pairs;
  // A suffix or credential after a comma stays with the name before it ("Martin Luther King, Jr.", "Ada Lovelace, MD").
  const merged = chunks.reduce<string[]>((kept, chunk) => {
    if (kept.length > 0 && (isSuffix(chunk) || isCredential(chunk, true))) kept.push(`${kept.pop()}, ${chunk}`);
    else kept.push(chunk);
    return kept;
  }, []);
  return invertedPairs(merged) ?? withoutSerialAnd(merged);
}

/** A serial comma: "A, B, and Grace Hopper", or "Lovelace, Ada, and Hopper, Grace". */
function withoutSerialAnd(chunks: string[]): string[] {
  return chunks.map((chunk, i) => (i > 0 ? chunk.replace(/^(?:and|&)\s+/i, "") : chunk));
}

/** The chunks as "Surname, Given" names when every pair reads as one, else undefined. */
function invertedPairs(chunks: string[]): string[] | undefined {
  const parts = withoutSerialAnd(chunks);
  if (parts.length < 2 || parts.length % 2 !== 0) return undefined;
  // NOTE: a comma-only list of mononyms ("Cher, Madonna") reads as one
  // inverted name. Genuinely undecidable without a name database, so use
  // semicolons or newlines to force separation.
  const pairs: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const surname = parts[i] ?? "";
    const given = parts[i + 1] ?? "";
    // "King, Martin, Jr., M.D.": a suffix and a credential are no name.
    if (isSuffix(surname) && isCredential(given, true)) return undefined;
    if (!isSurnamePart(surname) || !isGivenNamePart(given.split(",")[0] ?? "")) return undefined;
    pairs.push(`${surname}, ${given}`);
  }
  return pairs;
}

/**
 * Parse a newline- or comma-separated string of author names into Author objects.
 * Empty lines / entries are ignored.
 */
export function parseAuthorText(text: string): Person[] {
  return deduplicateAuthorInitials(splitNameList(text).map((name) => createAuthor(name)));
}

/**
 * Read people from rows or elements, stopping one past `MAX_AUTHORS`: every caller refuses that many,
 * and a 2 MB file of tiny rows otherwise builds tens of thousands of people first. It counts the
 * people read, not rows, so skipped rows (editors, group wrappers, blank names) are not counted.
 */
export function readUpToCap<T, C extends Contributor = Person>(elements: T[], read: (element: T) => C[]): C[] {
  const people: C[] = [];
  for (const element of elements) {
    if (people.length > MAX_AUTHORS) break;
    people.push(...read(element));
  }
  return people;
}
