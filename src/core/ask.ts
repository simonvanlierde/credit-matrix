import * as z from "zod/mini";
import type { Contribution, ContributionLevel, Contributor, Person } from "./author";
import { ContributionSchema, ContributorSchema, isPerson, orcidOf, scoreToLevel } from "./author";
import type { CreditRoleName } from "./credit-roles";
import { CREDIT_ROLES } from "./credit-roles";
import { type OrcidKey, type OrcidProof, OrcidProofSchema, verifyOrcidToken } from "./orcid-proof";
import { buildInitials, createAuthor, createGroup, deduplicateAuthorInitials, groupInitials } from "./parse-authors";
import { fromSharePayload } from "./share-payload";

/** What a reply answers: each role, and the two markers outside CRediT. */
export type Target = CreditRoleName | "equalContribution" | "corresponding";
export type Choice = "theirs" | "mine";
/** A role's level, or whether a marker is set. Differences compare these, never raw scores. */
export type Level = ContributionLevel | boolean;

const MARKERS = ["equalContribution", "corresponding"] as const;
type Marker = (typeof MARKERS)[number];
/** Roles in CREDIT_ROLES order, then the two markers: the order `review().open` lists them in. */
export const ASK_TARGETS: readonly Target[] = [...CREDIT_ROLES.map((role) => role.name), ...MARKERS];

export const isMarker = (target: Target): target is Marker => (MARKERS as readonly string[]).includes(target);
const isTarget = (key: string): key is Target => (ASK_TARGETS as readonly string[]).includes(key);

const DecisionSchema = /* @__PURE__ */ (() =>
  z.object({
    choice: z.enum(["theirs", "mine"]),
    /** The row's level when the decision was made; a later edit to the row reopens it. */
    rowLevel: z.union([z.enum(["none", "supporting", "equal", "lead"]), z.boolean()]),
    /** When it was made, in epoch milliseconds. Absent on decisions from before it was kept. */
    at: z.optional(z.number()),
    /** On "theirs": the row's exact score, or marker, before their answer replaced it. Clearing the decision puts it back. */
    before: z.optional(z.union([z.number(), z.boolean()])),
  }))();
export type Decision = z.infer<typeof DecisionSchema>;

// Loose: keys a later release adds (a reply's provenance) survive a round trip through this one.
const ReplySchema = /* @__PURE__ */ (() =>
  z.looseObject({
    contributions: z.array(ContributionSchema),
    equalContribution: z.boolean(),
    corresponding: z.boolean(),
    /** When the co-author sent it (the link's `w`), or when it was opened for links without one. */
    sentAt: z.number(),
    receivedAt: z.number(),
    /** How the reply was sent. A malformed one is dropped, never the reply. */
    provenance: z.catch(
      z.optional(
        z.looseObject({
          orcid: z.optional(OrcidProofSchema),
          /** The row's ORCID iD before a reply to this ask changed it: the iD the ask went to. */
          replacedOrcid: z.optional(z.string()),
          /** A sign-in ORCID could not be reached to check on import; `orcid` only ever holds a checked one. */
          uncheckedOrcid: z.optional(OrcidProofSchema),
          /** Set on import when `orcid` was given for a row with another id, name or iD. */
          signedElsewhere: z.optional(z.literal(true)),
        }),
      ),
      undefined,
    ),
    // Loose too: a target a later release adds keeps its decision here, and the logic skips it.
    decisions: z.looseObject(
      Object.fromEntries(ASK_TARGETS.map((target) => [target, z.optional(DecisionSchema)])) as Record<
        Target,
        z.ZodMiniOptional<typeof DecisionSchema>
      >,
    ),
  }))();
export type Reply = z.infer<typeof ReplySchema>;

/** One contributor's ask and their latest answer. Validates stored and imported asks. */
export const AskSchema = /* @__PURE__ */ (() =>
  z.looseObject({
    /** When the ask link was copied, in epoch milliseconds. */
    sentAt: z.number(),
    /** Whether the link included the asker's guess, or an empty row. */
    prefilled: z.boolean(),
    reply: z.optional(ReplySchema),
  }))();
export type Ask = z.infer<typeof AskSchema>;

export interface AskState {
  authors: readonly Contributor[];
  asks: Readonly<Record<string, Ask>>;
}

/**
 * Changes to apply. A row entry holds only the fields that change, merged onto
 * the row as it is when the patch is applied, so undoing a reply restores the
 * identity fields and leaves scores edited since then alone. `null` deletes an ask.
 */
export interface Patch {
  rows: Record<string, Partial<Person>>;
  asks: Record<string, Ask | null>;
}

export type AskEvent =
  | { kind: "sent"; contributorId: string; prefilled: boolean; at: number }
  /** `orcid` is a sign-in the caller has already verified. */
  | { kind: "reply"; contributorId: string; row: unknown; sentAt: number | null; at: number; orcid?: OrcidProof }
  /** A `null` choice clears that target's decision, and a "theirs" one puts the row's value back. */
  | { kind: "settle"; contributorId: string; choices: Choice | Partial<Record<Target, Choice | null>>; at?: number };

export type Outcome =
  | { kind: "recorded" }
  | { kind: "received"; open: number; duplicate: boolean }
  | { kind: "settled"; open: number }
  | { kind: "unmatched" }
  | { kind: "broken" }
  | { kind: "stale" }
  | { kind: "noReply" };

export interface Difference {
  target: Target;
  /** "added": they claim what you left empty; "dropped": the reverse; "level": both set, levels differ. */
  kind: "added" | "dropped" | "level";
  mine: Level;
  theirs: Level;
}

export interface Review {
  status:
    | { kind: "none" }
    | { kind: "asked"; prefilled: boolean }
    | { kind: "differs"; count: number }
    | { kind: "settled" };
  /** Every target where the levels differ, decided or not. */
  byTarget: Partial<Record<Target, Difference>>;
  /** The differences still waiting for a decision, in `ASK_TARGETS` order. */
  open: Difference[];
}

/** A group row has no markers, so it answers with its roles only. */
type Answer = Pick<Person, "contributions"> & Partial<Pick<Person, "equalContribution" | "corresponding">>;

// The name parts are derived from the name, so they only follow it (see applyPatch).
const PERSON_IDENTITY = ["name", "orcid", "contributorType"] as const;
const GROUP_IDENTITY = ["name", "contributorType"] as const;
/** The markers a row carries: a group has none. */
const markersOf = (row: Contributor) =>
  isPerson(row) ? { equalContribution: row.equalContribution, corresponding: row.corresponding } : {};

const emptyPatch = (): Patch => ({ rows: {}, asks: {} });
const nothing = (kind: "unmatched" | "broken" | "stale" | "noReply") => ({
  outcome: { kind } as Outcome,
  patch: emptyPatch(),
  undo: emptyPatch(),
});

function scoreOf(answer: Answer, role: CreditRoleName): number {
  // An imported row may repeat a role; the highest score is the one that counts (see ContributorSchema).
  let score = 0;
  for (const contribution of answer.contributions)
    if (contribution.role === role) score = Math.max(score, contribution.score);
  return score;
}

/** A role's level, or whether a marker is set, as a row or a reply holds it. */
export function levelOf(answer: Answer, target: Target): Level {
  return isMarker(target) ? answer[target] === true : scoreToLevel(scoreOf(answer, target));
}

const isUnset = (level: Level) => level === "none" || level === false;

function sameAnswer(a: Answer, b: Answer): boolean {
  return ASK_TARGETS.every((target) =>
    isMarker(target) ? (a[target] === true) === (b[target] === true) : scoreOf(a, target) === scoreOf(b, target),
  );
}

const reviews = new WeakMap<Contributor, WeakMap<object, Review>>();
const NO_ASK = {};

/**
 * Everything a row, cell, review list or notice shows about one contributor's
 * ask. Cached per (author, ask) object pair, so state must be replaced, never
 * mutated in place.
 */
export function review(author: Contributor, ask?: Ask): Review {
  let byAsk = reviews.get(author);
  if (!byAsk) {
    byAsk = new WeakMap();
    reviews.set(author, byAsk);
  }
  const cached = byAsk.get(ask ?? NO_ASK);
  if (cached) return cached;
  const result = computeReview(author, ask);
  byAsk.set(ask ?? NO_ASK, result);
  return result;
}

function computeReview(author: Contributor, ask?: Ask): Review {
  if (!ask) return { status: { kind: "none" }, byTarget: {}, open: [] };
  const reply = ask.reply;
  if (!reply) return { status: { kind: "asked", prefilled: ask.prefilled }, byTarget: {}, open: [] };

  const byTarget: Partial<Record<Target, Difference>> = {};
  const open: Difference[] = [];
  for (const target of ASK_TARGETS) {
    const mine = levelOf(author, target);
    const theirs = levelOf(reply, target);
    if (mine === theirs) continue;
    const kind = isUnset(mine) ? "added" : isUnset(theirs) ? "dropped" : "level";
    const difference: Difference = { target, kind, mine, theirs };
    byTarget[target] = difference;
    // A decision holds only while the row still has the level it was made against.
    const decision = reply.decisions[target];
    if (!decision || decision.rowLevel !== mine) open.push(difference);
  }
  // Asked again since this answer arrived: the row waits for the next one.
  const status: Review["status"] =
    ask.sentAt > reply.receivedAt
      ? { kind: "asked", prefilled: ask.prefilled }
      : open.length > 0
        ? { kind: "differs", count: open.length }
        : { kind: "settled" };
  return { status, byTarget, open };
}

/**
 * Every change to asks and replies. Pure: time comes in on the event. Never
 * throws on outside input; a `reply` event's row is untrusted.
 */
export function askStep(state: AskState, event: AskEvent): { outcome: Outcome; patch: Patch; undo: Patch } {
  const id = event.contributorId;
  const held = state.asks[id];
  const author = state.authors.find((candidate) => candidate.id === id);

  switch (event.kind) {
    case "sent": {
      if (!author) return nothing("unmatched");
      // A re-ask keeps the last answer: it stays the record until a newer one replaces it.
      const ask: Ask = { ...held, sentAt: event.at, prefilled: event.prefilled };
      return {
        outcome: { kind: "recorded" },
        patch: { rows: {}, asks: { [id]: ask } },
        undo: { rows: {}, asks: { [id]: held ?? null } },
      };
    }

    case "reply": {
      const parsed = ContributorSchema.safeParse(event.row);
      if (!parsed.success || parsed.data.id !== id) return nothing("broken");
      if (!author) return nothing("unmatched");
      const row = parsed.data;
      // A reply to a group answers as that group; a person's row cannot stand in for it.
      if (row.kind !== (author.kind === undefined ? "person" : author.kind)) return nothing("broken");
      // A link from before send times were recorded counts as sent when opened.
      // A link cannot have been sent after it arrived; a hand-edited future `w`
      // would otherwise make every later reply to this ask look stale.
      const sentAt = Math.min(event.sentAt ?? event.at, event.at);
      const answer: Answer = { contributions: row.contributions, ...markersOf(row) };
      const identity: Partial<Person> = {};
      const previous: Partial<Person> = {};
      for (const field of isPerson(author) ? PERSON_IDENTITY : GROUP_IDENTITY) {
        const [now, was] = [row, author].map((x) => (x as unknown as Record<string, unknown>)[field]);
        if (now === was) continue;
        Object.assign(identity, { [field]: now });
        Object.assign(previous, { [field]: was });
      }
      // Undoing a rename puts back the parts too: re-parsing cannot recover a structured surname.
      if (identity.name !== undefined && isPerson(author)) {
        Object.assign(previous, {
          firstName: author.firstName,
          middleName: author.middleName,
          surname: author.surname,
        });
      }
      const changed = Object.keys(identity).length > 0;

      const same = held?.reply !== undefined && sameAnswer(held.reply, answer);
      if (held?.reply) {
        if (sentAt < held.reply.sentAt) return nothing("stale");
        const sameLink = event.sentAt === null || sentAt === held.reply.sentAt;
        // The same answer again is a duplicate, unless it renames the row or answers an ask sent since.
        const reAsked = held.sentAt > held.reply.receivedAt;
        // A sign-in the held answer lacks is news too.
        const newlySigned = event.orcid !== undefined && held.reply.provenance?.orcid === undefined;
        if (same && !changed && (sameLink || !reAsked) && !newlySigned) {
          return {
            outcome: { kind: "received", open: review(author, held).open.length, duplicate: true },
            patch: emptyPatch(),
            undo: emptyPatch(),
          };
        }
      }
      // The iD the ask went to stays flagged across later replies, signed or not, until the reply is undone.
      const replacedOrcid = previous.orcid ?? held?.reply?.provenance?.replacedOrcid;
      const provenance = {
        ...(event.orcid ? { orcid: event.orcid } : {}),
        ...(replacedOrcid ? { replacedOrcid } : {}),
      };
      // A changed answer starts with no decisions, so a renewed objection shows again.
      const reply: Reply = {
        ...answer,
        equalContribution: answer.equalContribution === true,
        corresponding: answer.corresponding === true,
        sentAt,
        receivedAt: event.at,
        ...(Object.keys(provenance).length > 0 ? { provenance } : {}),
        decisions: same && held?.reply ? held.reply.decisions : {},
      };
      // A reply with no recorded ask (asked before asks were kept, or the ask was undone): every such ask was pre-filled.
      const ask: Ask = { ...(held ?? { sentAt: 0, prefilled: true }), reply };
      return {
        outcome: {
          kind: "received",
          open: review({ ...author, ...identity } as Contributor, ask).open.length,
          duplicate: false,
        },
        patch: { rows: changed ? { [id]: identity } : {}, asks: { [id]: ask } },
        undo: { rows: changed ? { [id]: previous } : {}, asks: { [id]: held ?? null } },
      };
    }

    case "settle": {
      if (!author) return nothing("unmatched");
      const reply = held?.reply;
      if (!(held && reply)) return nothing("noReply");
      const current = review(author, held);
      const picks: [Target, Choice | null][] =
        typeof event.choices === "string"
          ? current.open.map((difference) => [difference.target, event.choices as Choice])
          : (Object.entries(event.choices) as [Target, Choice | null][]).filter(
              ([target, choice]) =>
                isTarget(target) &&
                (choice === null
                  ? Object.hasOwn(reply.decisions, target)
                  : Object.hasOwn(current.byTarget, target) && (choice === "theirs" || choice === "mine")),
            );
      // Nothing valid to decide: no write, so the ask stays the same object and review stays cached.
      if (picks.length === 0) {
        return { outcome: { kind: "settled", open: current.open.length }, patch: emptyPatch(), undo: emptyPatch() };
      }

      const next: Answer = {
        contributions: author.contributions.map((contribution) => ({ ...contribution })),
        ...markersOf(author),
      };
      const decisions = { ...reply.decisions };
      for (const [target, choice] of picks) {
        if (choice === null) {
          const decision = decisions[target];
          delete decisions[target];
          // Only a row still as the decision left it goes back: a later edit is the lead's own.
          if (decision?.before !== undefined && levelOf(next, target) === decision.rowLevel) {
            setValue(next, target, decision.before);
          }
          continue;
        }
        const before = exactValue(next, target);
        if (choice === "theirs") setValue(next, target, exactValue(reply, target));
        decisions[target] = {
          choice,
          rowLevel: levelOf(next, target),
          ...(event.at === undefined ? {} : { at: event.at }),
          ...(choice === "theirs" ? { before } : {}),
        };
      }
      const ask: Ask = { ...held, reply: { ...reply, decisions } };
      const rowChanged = !sameAnswer(author, next);
      return {
        outcome: { kind: "settled", open: review({ ...author, ...next } as Contributor, ask).open.length },
        patch: { rows: rowChanged ? { [id]: next } : {}, asks: { [id]: ask } },
        undo: {
          rows: rowChanged
            ? {
                [id]: { contributions: author.contributions, ...markersOf(author) },
              }
            : {},
          asks: { [id]: held },
        },
      };
    }
  }
}

/**
 * Check every reply's ORCID sign-in again, as an imported file needs. A
 * sign-in stays only when its token verifies (see `orcid-proof.ts`), it signed
 * a reply to this contributor, and its row there holds the same answer as the
 * stored reply; the draft id is not compared, because an export does not keep
 * it. `importAnswers` later compares the row's name and iD with the row the
 * answer lands on. A failing sign-in is dropped, the answer stays. `keys` is called only
 * when some reply has a sign-in; null from it moves every sign-in to
 * `provenance.uncheckedOrcid`, so a later check can still verify it.
 */
export async function recheckSignIns(
  asks: Readonly<Record<string, Ask>>,
  keys: () => Promise<readonly OrcidKey[] | null>,
): Promise<Record<string, Ask>> {
  const checked = { ...asks };
  const signed = Object.entries(asks).filter(
    ([, ask]) => ask.reply?.provenance?.orcid ?? ask.reply?.provenance?.uncheckedOrcid,
  );
  if (signed.length === 0) return checked;
  const fetched = await keys();
  for (const [id, ask] of signed) {
    const reply = ask.reply as Reply;
    const { provenance: _, ...unsigned } = reply;
    const { orcid, uncheckedOrcid, ...rest } = reply.provenance ?? {};
    const stored = (orcid ?? uncheckedOrcid) as OrcidProof;
    if (!fetched) {
      checked[id] = { ...ask, reply: { ...unsigned, provenance: { ...rest, uncheckedOrcid: stored } } };
      continue;
    }
    const proof = await signedFor(id, reply, stored, fetched);
    // The checked proof replaces the stored one, so its iD, name and time are the token's.
    const kept = proof ? { ...rest, orcid: proof } : rest;
    checked[id] = { ...ask, reply: Object.keys(kept).length > 0 ? { ...unsigned, provenance: kept } : unsigned };
  }
  return checked;
}

async function signedFor(
  id: string,
  reply: Reply,
  proof: OrcidProof,
  keys: readonly OrcidKey[],
): Promise<OrcidProof | null> {
  const verified = await verifyOrcidToken(proof.token, { payload: proof.payload, keys });
  if (!verified) return null;
  try {
    const shared = fromSharePayload(verified.payload);
    const row = shared.authors.find((author) => author.id === id);
    return shared.reply && shared.claimId === id && row && sameAnswer(row, reply) ? verified : null;
  } catch {
    return null;
  }
}

/** When the answer was settled: its last decision, or its arrival when nothing needed one. */
export function settledAt(reply: Reply): number {
  let at = reply.receivedAt;
  for (const target of ASK_TARGETS) {
    const decided = reply.decisions[target]?.at;
    if (decided && decided > at) at = decided;
  }
  return at;
}

/** The exact score, or the marker, a row holds for a target. */
function exactValue(answer: Answer, target: Target): number | boolean {
  return isMarker(target) ? answer[target] === true : scoreOf(answer, target);
}

/** Write an exact score or marker into the row. */
function setValue(row: Answer, target: Target, value: number | boolean): void {
  if (isMarker(target)) {
    row[target] = value === true;
    return;
  }
  const score = Number(value);
  const existing = row.contributions.filter((contribution) => contribution.role === target);
  if (existing.length === 0) row.contributions.push({ role: target, score } satisfies Contribution);
  for (const contribution of existing) contribution.score = score;
}

/**
 * Apply a patch to plain values. Rows a patch names but the roster no longer
 * holds are skipped, and so are its asks for them: a late undo never brings
 * back an ask for a removed row. A rename re-derives the name parts (unless
 * the patch has them) and the initials; untouched rows stay the same objects.
 */
export function applyPatch(state: AskState, patch: Patch): AskState {
  let renamed = false;
  const authors =
    Object.keys(patch.rows).length === 0
      ? state.authors
      : state.authors.map((author) => {
          const fields = patch.rows[author.id];
          if (!fields) return author;
          const merged = { ...author, ...fields } as Contributor;
          if (fields.name === undefined || fields.name === author.name) return merged;
          renamed = true;
          if (!isPerson(merged)) return createGroup(merged.name, merged);
          const { firstName, middleName, surname } = fields;
          return createAuthor(merged.name, { ...merged, firstName, middleName, surname });
        });
  const ids = new Set(authors.map((author) => author.id));
  const asks = { ...state.asks };
  for (const [id, ask] of Object.entries(patch.asks)) {
    if (ask === null) delete asks[id];
    else if (ids.has(id)) asks[id] = ask;
  }
  return { authors: renamed ? rederiveInitials(authors) : authors, asks };
}

/** Initials from scratch across the roster, as normalizing does, keeping each row whose initials hold. */
function rederiveInitials(authors: readonly Contributor[]): Contributor[] {
  const fresh = deduplicateAuthorInitials(
    authors.map((author) => ({
      ...author,
      initials: isPerson(author)
        ? buildInitials(author.name, author.firstName, author.middleName, author.surname)
        : groupInitials(author.name, author.alias),
    })),
  );
  return fresh.map((author, index) => {
    const before = authors[index] as Contributor;
    return author.initials === before.initials ? before : author;
  });
}

/**
 * The answers and `selfId` an imported file brings, keyed by the ids the
 * imported roster takes (`mapped` is `keepKnownIds(current, incoming)`, index
 * for index). Importing into a draft that has contributors, a file's answer
 * replaces the held one for the row it matched, and answers for rows that
 * matched nobody are dropped. Held answers for matched rows the file has none
 * for are kept. `selfId` follows the same rule. `asks` is undefined when the
 * file has none, and `selfId` when it does not survive. A filed answer's
 * checked sign-in gets `provenance.signedElsewhere` when it was given for
 * another row id than the file row's, or another name or iD than the row it
 * lands on.
 */
export function importAnswers(
  current: readonly Contributor[],
  incoming: readonly Contributor[],
  mapped: readonly Contributor[],
  held: Readonly<Record<string, Ask>>,
  fromFile: { asks?: Readonly<Record<string, Ask>>; selfId?: string },
): { asks: Record<string, Ask> | undefined; selfId: string | undefined } {
  const known = new Set(current.map((author) => author.id));
  const matched = (id: string) => known.size === 0 || known.has(id);
  const fileAsks = fromFile.asks;
  let asks: Record<string, Ask> | undefined;
  if (fileAsks) {
    const found: Record<string, Ask> = {};
    const seen = new Set<string>();
    incoming.forEach((author, index) => {
      const landing = mapped[index];
      // normalizeRoster gives a repeated id to its first row only, so that row decides.
      if (!landing || seen.has(landing.id)) return;
      const id = landing.id;
      seen.add(id);
      const filed = Object.hasOwn(fileAsks, author.id) ? fileAsks[author.id] : undefined;
      const kept = Object.hasOwn(held, id) ? held[id] : undefined;
      const ask = filed && matched(id) ? flagSignIn(filed, author, landing) : kept;
      if (ask) found[id] = ask;
    });
    asks = found;
  }
  const selfId = mapped[incoming.findIndex((author) => author.id === fromFile.selfId)]?.id;
  return { asks, selfId: selfId && matched(selfId) ? selfId : undefined };
}

/** The filed ask with `signedElsewhere` worked out again for the file row and the row it lands on. */
function flagSignIn(ask: Ask, fileRow: Contributor, landing: Contributor): Ask {
  const provenance = ask.reply?.provenance;
  if (!(ask.reply && provenance)) return ask;
  const { signedElsewhere: _, ...rest } = provenance;
  const elsewhere = rest.orcid !== undefined && !signedHere(rest.orcid, fileRow, landing);
  return { ...ask, reply: { ...ask.reply, provenance: elsewhere ? { ...rest, signedElsewhere: true } : rest } };
}

/**
 * Whether a sign-in was given for the file row's id, with the landing row's name
 * and iD. The id is the file's, because `keepKnownIds` may give the landing row
 * another one. The draft id is not compared: an honest export restored
 * elsewhere opens a new draft.
 */
function signedHere(proof: OrcidProof, fileRow: Contributor, landing: Contributor): boolean {
  try {
    const shared = fromSharePayload(proof.payload);
    const row = shared.authors.find((author) => author.id === shared.claimId);
    return row !== undefined && row.id === fileRow.id && row.name === landing.name && orcidOf(row) === orcidOf(landing);
  } catch {
    return false;
  }
}

/**
 * The paper title a sign-in was given for, when it differs from `draftTitle`
 * after trimming and squashing whitespace. Null when the payload cannot be
 * read or has no title. Exports have no draft id, so this is how Review
 * shows a true sign-in copied in from another draft.
 */
export function signedForTitle(proof: OrcidProof, draftTitle: string): string | null {
  const squash = (text: string) => text.trim().replace(/\s+/g, " ");
  let signed: string;
  try {
    signed = squash(fromSharePayload(proof.payload).title);
  } catch {
    return null;
  }
  return signed && signed !== squash(draftTitle) ? signed : null;
}
