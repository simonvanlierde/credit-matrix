import { expect, it } from "vitest";
import { askStep, createAuthor, fromCsv, normalizeRoster, type Person, toCodemeta, toCsv } from "../index";

const person = createAuthor("Ada Example", {
  id: "ada",
  orcid: "0000-0002-1825-0097",
  corresponding: true,
  contributions: [{ role: "Software", score: 100 }],
});
const { kind: _kind, ...preGroupAuthor } = person;
// Plain JavaScript callers can still pass a person row saved before the kind field existed.
const legacy = preGroupAuthor as Person;

it.each([
  ["normalizing", normalizeRoster],
  [
    "writing CSV",
    (rows: Person[]) => fromCsv(toCsv(rows)).map(({ orcid, corresponding }) => ({ orcid, corresponding })),
  ],
  ["writing CodeMeta", toCodemeta],
] as const)("keeps legacy author data when %s", (_operation, run) => {
  expect(run([legacy])).toEqual(run([person]));
});

it("accepts a person reply when the caller's row has no kind", () => {
  const { outcome } = askStep(
    { authors: [legacy], asks: {} },
    { kind: "reply", contributorId: person.id, row: preGroupAuthor, sentAt: null, at: 1 },
  );
  expect(outcome).toMatchObject({ kind: "received", open: 0 });
});
