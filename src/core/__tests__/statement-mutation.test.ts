import { beforeEach, expect, it, vi } from "vitest";

let parseStatement: typeof import("../statement")["parseStatement"];
let resolveInitials: typeof import("../statement")["resolveInitials"];

beforeEach(async () => {
  // Exercise pattern construction as well as cached lookup in each behavior check.
  vi.resetModules();
  ({ parseStatement, resolveInitials } = await import("../statement"));
});

it("prefers first-given plus a complete compound surname over compressed given initials", () => {
  const authors = [
    { given: "Anna Beth", surname: "Clarke Bell" },
    { given: "Annaclaire", surname: "Bell" },
  ];
  expect(resolveInitials("ACB", authors)).toBe(0);
});

it("preserves first-given priority for a given-only name before a lowercase family-only fallback", () => {
  expect(
    resolveInitials("A", [
      { given: "Anna Beth", surname: "" },
      { given: "", surname: "alpha" },
    ]),
  ).toBe(0);
});

it.each(["AA", "ABA"])("keeps optional middle initials in the particle-only surname fallback (%s)", (token) => {
  expect(resolveInitials(token, [{ given: "Anna Beth", surname: "Al Cole" }])).toBe(0);
});

it("does not assign unmatched initials merely because a surname starts with a particle", () => {
  expect(resolveInitials("ZZ", [{ given: "Anna Beth", surname: "Al Cole" }])).toBeNull();
});

it("keeps an uncased surname in surname-first initials", () => {
  expect(resolveInitials("李A", [{ given: "Anna", surname: "李" }])).toBe(0);
});

it.each(["under the supervision of", "supervised by"])("leaves unknown supervisors unassigned (%s)", (wording) => {
  const parsed = parseStatement(`A.B. wrote software ${wording} X.Y. and C.D.`, [
    { given: "Anna", surname: "Bell" },
    { given: "Carl", surname: "Dunn" },
  ]);
  expect(parsed.assignments).toEqual([
    { author: 0, role: "Software" },
    { author: 1, role: "Supervision" },
  ]);
});

it.each(["x", "_", "7"])("does not find initials inside a word after %s", (prefix) => {
  expect(parseStatement(`${prefix}A.B.: software.`, [{ given: "Anna", surname: "Bell" }]).assignments).toEqual([]);
});

it("keeps every unmatched fragment when a wide token ends in one unknown initial", () => {
  const parsed = parseStatement("Software: ABCDEF - X", [
    { given: "Anna Beth Claire Dana Eva Fran Gia", surname: "Hall" },
  ]);
  expect(parsed.assignments).toEqual([]);
  expect(parsed.unresolved).toEqual(["ABCDEF", "X"]);
});

it("keeps a full name containing an initial separate from the preceding author list", () => {
  const parsed = parseStatement("A.B., C.D. Anna B. Cole wrote software.", [
    { given: "Anna", surname: "Bell" },
    { given: "Carl", surname: "Dunn" },
    { given: "Anna B.", surname: "Cole" },
  ]);
  expect(parsed.assignments).toEqual([{ author: 2, role: "Software" }]);
});

it("uses the complete-initials pattern for comma lists and distinguishes full-name subjects", () => {
  const authors = [
    { given: "Anna", surname: "Bell" },
    { given: "Carl", surname: "Dunn" },
    { given: "Eva", surname: "Fox" },
    { given: "Anna B.", surname: "Cole" },
  ];
  expect(parseStatement("A.B., C.D. E.F. contributed to software.", authors).assignments).toEqual([
    { author: 0, role: "Software" },
    { author: 1, role: "Software" },
    { author: 2, role: "Software" },
  ]);
  expect(parseStatement("A.B., C.D. Anna B. Cole wrote software.", authors).assignments).toEqual([
    { author: 3, role: "Software" },
  ]);
});

it("preserves initials while parser patterns are created, reused and evicted", () => {
  for (let length = 1; length <= 40; length += 1) {
    const authors = [{ given: "A".repeat(length), surname: "Bell" }];
    expect(parseStatement("AB: software.", authors).assignments).toEqual([{ author: 0, role: "Software" }]);
    expect(parseStatement("AB: software.", authors).assignments).toEqual([{ author: 0, role: "Software" }]);
  }
});

it.each([
  ["ABCDEF - G.H.I.J.K.L.M", ["ABCDEF", "G.H.I.J.K.L.M"]],
  ["A.B.C.D.E.F.G - X", ["A.B.C.D.E.F.G", "X"]],
  ["X - A.B.C.D.E.F.G - Y", ["X", "A.B.C.D.E.F.G", "Y"]],
])("keeps unmatched initials and trims the separators around each fragment (%s)", (token, unresolved) => {
  const parsed = parseStatement(`Software: ${token}`, [
    { given: "Anna Beth Claire Dana Eva Fran Gia", surname: "Hall" },
  ]);
  expect(parsed.assignments).toEqual([]);
  expect(parsed.unresolved).toEqual(unresolved);
});

it("does not widen the initials search when an author's name gains punctuation", () => {
  for (const given of ["Al", "Al."]) {
    const parsed = parseStatement("Software: X.Y.Z.U.V.W.Q", [{ given, surname: "Bell" }]);
    expect(parsed.assignments).toEqual([]);
    expect(parsed.unresolved).toEqual([]);
  }
});

it("keeps a given-only author in a whole-name initials ambiguity", () => {
  expect(
    resolveInitials("AB", [
      { given: "Anna Beth", surname: "" },
      { given: "Anna", surname: "Bell" },
    ]),
  ).toBeNull();
});
