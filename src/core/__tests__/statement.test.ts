// biome-ignore lint/correctness/noNodejsModules: tests run in Node; the corpus is a file on disk
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_AUTHORS } from "../author";
import { CREDIT_ROLES, creditSlug } from "../credit-roles";
import { generateStatement } from "../generate-statement";
import { createAuthor, NAME_PARTICLES } from "../parse-authors";
import {
  MAX_STATEMENT_LENGTH,
  namesCredit,
  parseStatement,
  readsAsStatement,
  resolveInitials,
  type StatementAuthor,
  statementAuthor,
} from "../statement";
import { BY_AUTHOR, BY_ROLE } from "./statement-fixtures";

const SLUG = new Map(CREDIT_ROLES.map((role) => [role.name, creditSlug(role.url)]));
const author = (given: string, surname: string): StatementAuthor => ({ given, surname });

/** The parse as the census tests write it: sorted [index, slug] pairs and the unresolved tokens. */
function run(text: string, authors: StatementAuthor[]) {
  const parsed = parseStatement(text, authors);
  const pairs = parsed.assignments.map(({ author: i, role }): [number, string] => [i, SLUG.get(role) ?? ""]);
  pairs.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
  return { pairs, unresolved: parsed.unresolved };
}

const pairsOf = (text: string, authors: StatementAuthor[]) => run(text, authors).pairs;

interface CorpusCase {
  pmcid: string;
  authors: [string, string][];
  statement: string;
  expected: [number, string][];
  expected_unresolved: string[];
}

// The census parser's own regression corpus: real CC BY statements and what the Python parser
// returned for each. The port must return exactly the same.
// CI's changes job runs this on a census-only PR that touches the corpus or the parser.
const CORPUS: CorpusCase[] = readFileSync("census/tests/corpus.jsonl", "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));

describe("parity with the census parser", () => {
  it("exposes shared initials inside a joined token for review without changing the rule reading", () => {
    const authors = [author("Ada", "Lovelace"), author("Avery", "Lane"), author("Charles", "Darwin")];
    const text = "A.L. C.D.: software. Charles Darwin: visualization.";
    expect(parseStatement(text, authors)).toEqual({
      assignments: [{ author: 2, role: "Visualization" }],
      unresolved: ["A.L. C.D."],
      unmatched: [
        { token: "A.L. C.D.", candidates: [], roles: ["Software"] },
        { token: "A.L.", candidates: [0, 1], roles: [] },
      ],
    });
  });
  it("keeps each review token once, including separate explicit roles and unknown initials", () => {
    const authors = [author("Ada", "Lovelace"), author("Avery", "Lane"), author("Charles", "Darwin")];
    const shared = { token: "A.L.", candidates: [0, 1], roles: [] };
    const unknown = (token: string) => ({ token, candidates: [], roles: [] });
    const read = (text: string) => parseStatement(text, authors).unmatched;
    expect(read("A.L. C.D. designed the study.")).toEqual([shared]);
    expect(read("A.L. C.D. designed the study; A.L. E.F. designed the study.")).toEqual([shared, unknown("E.F.")]);
    expect(read("A.L. C.D. designed the study; A.L.: software.")).toEqual([{ ...shared, roles: ["Software"] }]);
    expect(read("A.L. C.D. designed the study; E.F.: software.")).toEqual([
      shared,
      { ...unknown("E.F."), roles: ["Software"] },
    ]);
    for (const token of ["A.L. C.", "C.D. J.P."]) {
      expect(read(`${token} designed the study.`)).toEqual([unknown(token)]);
    }
  });
  it("covers the whole corpus", () => {
    expect(CORPUS).toHaveLength(74);
  });

  it.each(CORPUS.map((c) => [c.pmcid, c] as const))("%s", (_, c) => {
    const got = run(
      c.statement,
      c.authors.map(([given, surname]) => author(given, surname)),
    );
    expect(got).toEqual({ pairs: c.expected, unresolved: c.expected_unresolved });
  });
});

describe("writing rule parity", () => {
  const { authors, cases } = JSON.parse(readFileSync("census/tests/writing-cases.json", "utf8")) as {
    authors: [string, string][];
    cases: Omit<CorpusCase, "pmcid" | "authors">[];
  };

  it.each(cases)("$statement", ({ statement, expected, expected_unresolved }) => {
    expect(
      run(
        statement,
        authors.map(([given, surname]) => author(given, surname)),
      ),
    ).toEqual({
      pairs: expected,
      unresolved: expected_unresolved,
    });
  });
});

const AUTHORS = [
  author("Anna", "Peters"),
  author("Nils", "Zandvoort"),
  author("Li-Jun", "Zhao"),
  author("Qinming", "Li"),
  author("Yibo", "Lu"),
  author("Yang", "Lin"),
];
const THREE = [
  statementAuthor(createAuthor("Ada Lovelace")),
  statementAuthor(createAuthor("Charles Darwin")),
  author("Eva", "Fox"),
];

describe("parseStatement", () => {
  it("reads author-first statements with initials", () => {
    expect(pairsOf("AP: conceptualization, methodology; NZ, L.-J.Z.: writing – original draft.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [0, "methodology"],
      [1, "writing-original-draft"],
      [2, "writing-original-draft"],
    ]);
  });

  it("reads role-first statements and drops the closing approval sentence", () => {
    const text =
      "Conceptualization, A.P. and N.Z.; Methodology, A.P.; Supervision, N.Z. " +
      "All authors have read and agreed to the published version of the manuscript.";
    expect(pairsOf(text, AUTHORS)).toEqual([
      [0, "conceptualization"],
      [0, "methodology"],
      [1, "conceptualization"],
      [1, "supervision"],
    ]);
  });

  it("reads full names and 'All authors'", () => {
    const pairs = pairsOf(
      "Anna Peters: Software. Nils Zandvoort: Validation. All authors: Writing – review & editing.",
      AUTHORS,
    );
    expect(pairs.filter(([i]) => i === 0)).toEqual([
      [0, "software"],
      [0, "writing-review-editing"],
    ]);
    expect(pairs.filter(([i]) => i === 5)).toEqual([[5, "writing-review-editing"]]);
  });

  it("reports ambiguous initials instead of guessing", () => {
    expect(run("YL: software; AP: validation.", AUTHORS)).toEqual({ pairs: [[0, "validation"]], unresolved: ["YL"] });
  });

  it("yields nothing for prose", () => {
    expect(pairsOf("A.P. conceived the study and N.Z. wrote the paper.", AUTHORS)).toEqual([]);
  });

  it("reads writing wordings without a dash", () => {
    // "Writing, review, and editing" includes the original draft, unless someone else drafted.
    expect(pairsOf("AP: writing, review, and editing; NZ: conceptualization.", AUTHORS)).toEqual([
      [0, "writing-original-draft"],
      [0, "writing-review-editing"],
      [1, "conceptualization"],
    ]);
    // With a dash it is review and editing only, whatever other writing the statement names.
    expect(pairsOf("AP: writing - review & editing; NZ: conceptualization, writing of the text.", AUTHORS)).toEqual([
      [0, "writing-review-editing"],
      [1, "conceptualization"],
    ]);
    expect(pairsOf("AP: writing - original draft; NZ: Writing Review Editing.", AUTHORS)).toEqual([
      [0, "writing-original-draft"],
      [1, "writing-review-editing"],
    ]);
    // An unresolved token keeps both roles too.
    const { unmatched } = parseStatement("YL: writing, review, and editing; AP: conceptualization.", AUTHORS);
    expect(unmatched[0]?.roles.map((role) => SLUG.get(role))).toEqual([
      "writing-original-draft",
      "writing-review-editing",
    ]);
  });

  it.each([
    "Writing - original draft, A.P.; writing, N.Z.",
    "A.P.: writing - original draft. N.Z.: conceptualization, writing.",
    "Writing - original draft, X.Y.; writing, N.Z.",
  ])("reads bare 'writing' beside an explicit original draft as review and editing: %s", (text) => {
    expect(pairsOf(text, AUTHORS).filter(([i]) => i === 1)).toEqual(
      text.includes("conceptualization")
        ? [
            [1, "conceptualization"],
            [1, "writing-review-editing"],
          ]
        : [[1, "writing-review-editing"]],
    );
  });

  it("reads bare 'writing' as a role label only beside CRediT wording", () => {
    expect(pairsOf("Conceptualization, A.P.; writing, N.Z.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "writing-original-draft"],
    ]);
    expect(pairsOf("A.P. and N.Z.: study design, data collection, writing.", AUTHORS)).toEqual([]);
    // Beside common role words only, it is dropped and they stay.
    expect(pairsOf("A.P.: software, writing.", AUTHORS)).toEqual([[0, "software"]]);
    expect(pairsOf("Conceptualization, A.P.; N.Z. did the analysis and writing.", AUTHORS)).toEqual([
      [0, "conceptualization"],
    ]);
  });

  it("keeps a name after a stray '; and' in its list", () => {
    expect(pairsOf("Conceptualization, A.P.; and N.Z.; methodology, A.P.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [0, "methodology"],
      [1, "conceptualization"],
    ]);
    expect(pairsOf("Conceptualization, A.P.; and N.Z. wrote the methodology.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "methodology"],
    ]);
    expect(pairsOf("A.P., conceptualization; and N.Z., software.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "software"],
    ]);
    expect(pairsOf("Conceptualization, A.P.; and N.Z., software.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "software"],
    ]);
    expect(pairsOf("Conceptualization, A.P.;and N.Z.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "conceptualization"],
    ]);
    // Only a name right after "and", and only when it ends the list.
    expect(pairsOf("Conceptualization, A.P.; and later N.Z.", AUTHORS)).toEqual([[0, "conceptualization"]]);
    expect(pairsOf("Conceptualization, A.P.; and N.Z.:software.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "software"],
    ]);
    expect(pairsOf("Conceptualization, A.P.; and N.Z.:Methodology, K.I.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "methodology"],
    ]);
    const approved = "Conceptualization, A.P.; and N.Z. All authors have read the manuscript. All authors certify it.";
    expect(pairsOf(approved, AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "conceptualization"],
    ]);
    // In a role-first statement, a dotted name ends the list before a role label or an "All authors" sentence,
    // not before a bare role ("and N.Z. Methodology.") or more names.
    expect(pairsOf("Conceptualization, A.P.; and N.Z. Methodology, A.P.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [0, "methodology"],
      [1, "conceptualization"],
    ]);
    expect(pairsOf("Conceptualization, A.P.; and N.Z. Methodology, K.I.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "conceptualization"],
    ]);
    for (const text of [
      "Conceptualization, A.P.; and N.Z. methodology, L.-J.Z.",
      "Conceptualization, A.P.; and N.Z. All authors",
    ]) {
      expect(pairsOf(text, AUTHORS)).toContainEqual([1, "conceptualization"]);
    }
    expect(pairsOf("Conceptualization, A.P.; and N.Z. Methodology.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "methodology"],
    ]);
    expect(pairsOf("Conceptualization, A.P.; and N.Z. L.-J.Z. and Q.L. gave advice.", AUTHORS)).toEqual([
      [0, "conceptualization"],
    ]);
    // Roles with no name before the full stop are the last author's own, in any statement.
    for (const [text, pairs] of [
      [
        "Conceptualization, A.P.; and N.Z. Methodology, Software.",
        [
          [0, "conceptualization"],
          [1, "methodology"],
          [1, "software"],
        ],
      ],
      [
        "Conceptualization, A.P.; and N.Z. Methodology: Software.",
        [
          [0, "conceptualization"],
          [1, "methodology"],
          [1, "software"],
        ],
      ],
      [
        "Conceptualization, A.P.; and N.Z. Writing – original draft, Writing – review & editing.",
        [
          [0, "conceptualization"],
          [1, "writing-original-draft"],
          [1, "writing-review-editing"],
        ],
      ],
      [
        "Conceptualization, A.P.; Supervision, Q.L.; and N.Z. Methodology, Software.",
        [
          [0, "conceptualization"],
          [1, "methodology"],
          [1, "software"],
          [3, "supervision"],
        ],
      ],
      [
        "Conceptualization, A.P.; and N.Z. Methodology, Software, Q.L.",
        [
          [0, "conceptualization"],
          [1, "conceptualization"],
          [3, "methodology"],
          [3, "software"],
        ],
      ],
    ] as const) {
      expect(pairsOf(text, AUTHORS), text).toEqual(pairs);
    }
    // Only dotted initials end the list there, only at roles that start right after them, and only before a
    // full stop: as in main, these read the old way.
    for (const [text, pairs] of [
      [
        "Conceptualization, A.P.; and N.Z. Methodology, Software. Q.L. wrote it.",
        [
          [0, "conceptualization"],
          [1, "methodology"],
          [1, "software"],
        ],
      ],
      [
        "Conceptualization, A.P.; and N.Z. Lab methodology, Q.L.",
        [
          [0, "conceptualization"],
          [3, "methodology"],
        ],
      ],
      ["A.P. Conceptualization; and N.Z. All authors read it.", [[1, "conceptualization"]]],
      [
        "Conceptualization, A.P.; and NZ Methodology, Q.L.",
        [
          [0, "conceptualization"],
          [1, "methodology"],
        ],
      ],
      [
        "A.P. Conceptualization; and N.Z. Methodology, Q.L.",
        [
          [0, "conceptualization"],
          [3, "methodology"],
        ],
      ],
      [
        "Conceptualization, A.P.; and N.Z. Q.L. Methodology, L.-J.Z.",
        [
          [0, "conceptualization"],
          [2, "methodology"],
        ],
      ],
    ] as const) {
      expect(pairsOf(text, AUTHORS), text).toEqual(pairs);
    }
    // In an author-first statement, it opens the next clause.
    expect(pairsOf("A.P. Conceptualization; and N.Z. Methodology, Software.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "methodology"],
      [1, "software"],
    ]);
    // Without "and", a semicolon still ends a clause of roles.
    expect(pairsOf("Conceptualization, A.P.; N.Z.: software.", AUTHORS)).toEqual([
      [0, "conceptualization"],
      [1, "software"],
    ]);
  });

  it("counts 'All authors contributed to' as an assignment", () => {
    const text =
      "All authors contributed to the investigation and conceptualization. All authors read and approved the manuscript.";
    expect(pairsOf(text, AUTHORS.slice(0, 2))).toEqual([
      [0, "conceptualization"],
      [0, "investigation"],
      [1, "conceptualization"],
      [1, "investigation"],
    ]);
  });

  it.each([
    [
      "A.L. wrote the original draft. C.D. and E.F. reviewed and edited the manuscript.",
      [
        [0, "writing-original-draft"],
        [1, "writing-review-editing"],
        [2, "writing-review-editing"],
      ],
    ],
    [
      "The original draft was written by A.L. and reviewed and edited by C.D.",
      [
        [0, "writing-original-draft"],
        [1, "writing-review-editing"],
      ],
    ],
    [
      "AL: conceptualization. CD: drew the figures. EF: software.",
      [
        [0, "conceptualization"],
        [2, "software"],
      ],
    ],
    [
      "Conceptualization, A.L. Methodology, C.D. and E.F.",
      [
        [0, "conceptualization"],
        [1, "methodology"],
        [2, "methodology"],
      ],
    ],
    [
      "A.L.: conceptualization; methodology. C.D.: software.",
      [
        [0, "conceptualization"],
        [0, "methodology"],
        [1, "software"],
      ],
    ],
    ["Supervision: EF. AL is the guarantor.", [[2, "supervision"]]],
    [
      "A.L.: software; Darwin, C: writing - review and editing",
      [
        [0, "software"],
        [1, "writing-review-editing"],
      ],
    ],
    [
      "Software: Lovelace, Ada, Fox, E.",
      [
        [0, "software"],
        [2, "software"],
      ],
    ],
    ["A.L.: software; Darwine, C: writing - review and editing", [[0, "software"]]],
    ["A.L.: software; Darwine: C: writing - review and editing", [[0, "software"]]],
    ["A.L.: software; Darwine, C:  \n writing - review and editing", [[0, "software"]]],
    [
      "A.L.: software; darwine c: writing - review and editing",
      [
        [0, "software"],
        [0, "writing-review-editing"],
      ],
    ],
    [
      "A.L.: software; Darwine, C: x: writing - review and editing",
      [
        [0, "software"],
        [0, "writing-review-editing"],
      ],
    ],
    ["Software, A.L. All authors read and approved the manuscript.", [[0, "software"]]],
    ["A.L.: software. All authors have read and approved the final manuscript.", [[0, "software"]]],
  ])("splits clauses in %j", (text, expected) => {
    expect(pairsOf(text, THREE)).toEqual(expected);
  });

  it("reads Vancouver style, non-ASCII initials, particles and initials before a surname", () => {
    expect(
      pairsOf("Conceptualization: Nam KC. Data curation: Yim DG.", [
        author("Ki Chang", "Nam"),
        author("Dong Gyun", "Yim"),
      ]),
    ).toEqual([
      [0, "conceptualization"],
      [1, "data-curation"],
    ]);
    expect(pairsOf("Software: H.Š. and F.H.", [author("Hana", "Šigutová"), author("Filip", "Harabiš")])).toEqual([
      [0, "software"],
      [1, "software"],
    ]);
    const particles = [author("Fernanda", "da Silva Nunes"), author("João Antonio", "dos Santos-Silva")];
    expect(pairsOf("Methodology, F.d.S.N. and J.A.d.S.-S.", particles)).toEqual([
      [0, "methodology"],
      [1, "methodology"],
    ]);
    const before = [author("Brendan James", "Houston"), author("Duc", "Merriner")];
    expect(pairsOf("BJ Houston: data curation. D. Merriner: software.", before)).toEqual([
      [0, "data-curation"],
      [1, "software"],
    ]);
  });

  it("does not read a first name inside hyphenated initials", () => {
    expect(
      pairsOf("X.-M. Li: software; M. Li: validation.", [author("Xiao-Ming", "Li"), author("Ming", "Li")]),
    ).toEqual([
      [0, "software"],
      [1, "validation"],
    ]);
    expect(pairsOf("X.M. Li: software; M. Li: validation.", [author("Xiao Ming", "Li"), author("Ming", "Li")])).toEqual(
      [
        [0, "software"],
        [1, "validation"],
      ],
    );
  });

  it.each([
    [[author("Hong", "Wang"), author("Wei", "Zhang"), author("Hao", "Wang")], "H Wang: software", ["H Wang"]],
    [[author("Li", "Wang"), author("Wang", "Li")], "Li Wang: software. Wang Li: validation.", ["Li Wang", "Wang Li"]],
  ])("leaves a name two authors share unresolved", (authors, text, unresolved) => {
    expect(run(text, authors)).toEqual({ pairs: [], unresolved });
  });

  it("does not split a list of names on 'Surname, Given'", () => {
    const authors = [author("Ajaya", "Sharma"), author("Monica", "Sharma")];
    expect(pairsOf("Data curation: Ajaya Sharma, Monica Sharma.", authors)).toEqual([
      [0, "data-curation"],
      [1, "data-curation"],
    ]);
  });

  it("reads hyphenated given names", () => {
    const authors = [author("Jun-Ho", "Kim"), author("Wei-Jie", "Zhang")];
    expect(pairsOf("J.-H. Kim: software. Zhang W.-J.: validation.", authors)).toEqual([
      [0, "software"],
      [1, "validation"],
    ]);
    expect(pairsOf("Software: Kim J-H and W.-J. Zhang.", authors)).toEqual([
      [0, "software"],
      [1, "software"],
    ]);
  });

  it("matches full names in any case", () => {
    const authors = [author("Isik", "Demir"), author("Bo", "Wu")];
    expect(pairsOf("ISIK DEMIR: methodology. bo wu: software.", authors)).toEqual([
      [0, "methodology"],
      [1, "software"],
    ]);
  });

  it("matches a decomposed accent to a composed one", () => {
    expect(pairsOf("Software: H.Š.", [author("Hana", "Šigutová")])).toEqual([[0, "software"]]);
  });

  it("reads every role wording", () => {
    const wordings = [
      "Conceptualisation",
      "Data curation",
      "formal analyses",
      "Funding acquisition",
      "Investigation",
      "Methodology",
      "Project administration",
      "Resources",
      "Software",
      "Supervision",
      "Validation",
      "visualisation",
      "Writing—original draft preparation",
      "Writing − review & editing",
    ];
    const pairs = pairsOf(`AL: ${wordings.join(", ")}.`, THREE);
    expect(pairs.map(([, slug]) => slug).sort()).toEqual([...SLUG.values()].sort());
  });
});

describe("clause ends and initials", () => {
  it("reads two dashes in a row as one", () => {
    expect(pairsOf("L. -- J. Z.: conceptualization", AUTHORS)).toEqual([[2, "conceptualization"]]);
  });

  it("skips a token that starts with a lower-case letter", () => {
    expect(pairsOf("éB: conceptualization", [author("Émile", "Bernard")])).toEqual([]);
  });

  it("ends a clause at a full stop after a closing bracket", () => {
    expect(pairsOf("Conceptualization (lead). AP: Software.", AUTHORS)).toEqual([[0, "software"]]);
    expect(pairsOf("Conceptualization [lead]. AP: Software.", AUTHORS)).toEqual([[0, "software"]]);
  });

  it("lists each writing role once for an unresolved token named twice", () => {
    const { unmatched } = parseStatement(
      "Writing, review, and editing, YY; writing - review & editing, YY; conceptualization, A.P.",
      AUTHORS,
    );
    expect(unmatched.map((u) => u.roles)).toEqual([["Writing – original draft", "Writing – review & editing"]]);
  });

  it("reads a full name in brackets after equal initials as the author", () => {
    const authors = [author("Gabriella", "Marsala"), author("Giovanni", "Messina"), author("Rita", "Pace")];
    const text = "Conceptualization, G.M. (Giovanni Messina) and R.P.; software, G.M. (Gabriella Marsala).";
    const withBare = `${text} Validation, G.M.`;
    expect(pairsOf(withBare, authors)).toEqual([
      [0, "software"],
      [1, "conceptualization"],
      [2, "conceptualization"],
    ]);
    const { unresolved, unmatched } = parseStatement(withBare, authors);
    expect(unresolved).toEqual(["G.M."]);
    expect(unmatched).toEqual([{ token: "G.M.", candidates: [0, 1], roles: ["Validation"] }]);
  });

  it("gives a bracketed name precedence over the initials", () => {
    const authors = [author("Ann", "Clark"), author("Ana B.", "Coles")];
    expect(pairsOf("Software, A.C. (Ana Coles). Validation, A.C.", authors)).toEqual([
      [0, "validation"],
      [1, "software"],
    ]);
    expect(pairsOf("A.C. (Ana Coles): Software; A.C.: Validation", authors)).toEqual([
      [0, "validation"],
      [1, "software"],
    ]);
  });

  it.each(["(Ana Coles", "[Ana Coles)"])("keeps the initials when the bracketed name is incomplete (%s)", (name) => {
    const authors = [author("Ann", "Clark"), author("Ana B.", "Coles")];
    expect(pairsOf(`Software, A.C. ${name}. Validation, A.C.`, authors)).toEqual([
      [0, "software"],
      [0, "validation"],
    ]);
  });

  it("continues a list of supervisors after a bracketed name", () => {
    const authors = [author("Ann", "Clark"), author("Ana B.", "Coles"), author("Ada", "Lovelace")];
    expect(pairsOf("Ann Clark wrote software under the supervision of A.C. (Ana Coles) and A.L.", authors)).toEqual([
      [0, "software"],
      [1, "supervision"],
      [2, "supervision"],
    ]);
  });

  it("does not treat a one-word group name in brackets as an expansion of initials", () => {
    const authors = [author("Sylvia", ""), { given: "", surname: "Sade", group: true }];
    expect(pairsOf("Software, S. (Sade). Validation, S.", authors)).toEqual([
      [0, "software"],
      [0, "validation"],
    ]);
  });

  it("keeps spaced initials together when they identify one author", () => {
    const authors = [author("Rita", "Lopez"), author("René", ""), author("Leo", "")];
    expect(pairsOf("R. L.: Software", authors)).toEqual([[0, "software"]]);
  });

  it("matches the initials of a hyphenated surname to a bracketed name", () => {
    const authors = [author("Ada M.", "Harper-West"), author("Anna Mae", "Hall-Wright")];
    expect(run("Software, A.M.H.-W. (Ada M. Harper-West).", authors)).toEqual({
      pairs: [[0, "software"]],
      unresolved: [],
    });
  });

  it("reads a name with fewer given names or another middle initial spelling as the author", () => {
    const authors = [
      author("Eman M. G.", "Younis"),
      author("Anneloes E", "Bohte"),
      author("Wei", "Li"),
      author("Wei Xi", "Li"),
    ];
    const text = "Eman Younis: supervision. Anneloes E. Bohte: software. Wei Li: validation. Wei Xi Li: methodology.";
    expect(pairsOf(text, authors)).toEqual([
      [0, "supervision"],
      [1, "software"],
      [2, "validation"],
      [3, "methodology"],
    ]);
  });

  it("matches a bare middle initial to a name with trailing dots", () => {
    const authors = [author("Anneloes E.", "Bohte"), author("Mari Q...", "Reed")];
    expect(pairsOf("Anneloes E Bohte: software. Mari Q Reed: validation.", authors)).toEqual([
      [0, "software"],
      [1, "validation"],
    ]);
  });

  it("does not shorten multiple given initials to one", () => {
    const authors = [author("E M", "Chen")];
    expect(pairsOf("E Chen: software. E. Chen: validation.", authors)).toEqual([]);
  });

  it("preserves a period in a given-name abbreviation longer than one letter", () => {
    expect(pairsOf("Mary St John: software", [author("Mary St.", "John")])).toEqual([]);
  });

  it("does not infer a full name for a row without a surname", () => {
    expect(pairsOf("ada: software", [author("Ada M", "")])).toEqual([]);
  });

  it("joins a bracketed name only when its initials follow the equal initials", () => {
    const authors = [author("Anna", "Brown"), author("Dara", "Evans")];
    expect(pairsOf("Software: D.E. (A.B.). Validation: A.B.", authors)).toEqual([
      [0, "validation"],
      [1, "software"],
    ]);
    expect(pairsOf("Software, D.E. (Anna Brown)", authors)).toEqual([[1, "software"]]);
  });

  it("leaves a shorter name that fits a compound surname of another author unresolved", () => {
    expect(pairsOf("Ana Silva: software", [author("Ana Maria", "Silva"), author("Ana", "Silva Costa")])).toEqual([]);
    expect(pairsOf("Liam Reyes: software", [author("Liam Paul", "Reyes"), author("Liam", "Paul Reyes")])).toEqual([]);
    expect(pairsOf("Ana Silva: software", [author("Ana Maria", "Silva"), author("Ana Julia", "Silva Costa")])).toEqual(
      [],
    );
    expect(pairsOf("Ana Silva: software", [author("Ana Maria", "Silva"), author("Ana", "Silva-Costa")])).toEqual([]);
  });

  it("parses long runs of dots and brackets quickly", () => {
    const authors = [author(`Ana ${".".repeat(5000)}x`, "Silva"), author("Dara", "Evans")];
    const start = performance.now();
    parseStatement("A. ".repeat(5000) + ". (".repeat(5000), authors);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("ends a clause after all authors, whatever the case", () => {
    expect(pairsOf("Methodology, ALL AUTHORS. Software", THREE)).toEqual([
      [0, "methodology"],
      [0, "software"],
      [1, "methodology"],
      [1, "software"],
      [2, "methodology"],
      [2, "software"],
    ]);
  });

  it("ends a clause after initials when a comma comes before the next role", () => {
    expect(pairsOf("Methodology, A.L., Software", THREE)).toEqual([
      [0, "methodology"],
      [0, "software"],
    ]);
  });

  it("joins two authors only with a comma or the word and", () => {
    expect(pairsOf("Methodology, EF. Standard AL: software", THREE)).toEqual([
      [0, "software"],
      [2, "methodology"],
    ]);
  });
});

// The census tests' three authors, so these cases read the same as theirs.
const BELL = [author("Ann", "Bell"), author("Carl", "Dunn"), author("Eva", "Fox")];
const holdersOf = (text: string, slug: string) =>
  pairsOf(text, BELL)
    .filter(([, s]) => s === slug)
    .map(([i]) => i);

describe("all other authors", () => {
  it("heading a list item, leaves out everyone named before it", () => {
    expect(pairsOf("A.B.: software. All other authors: validation.", BELL)).toEqual([
      [0, "software"],
      [1, "validation"],
      [2, "validation"],
    ]);
    expect(holdersOf("A.B.: software. C.D.: methodology. All other authors: validation.", "validation")).toEqual([2]);
  });

  it("after roles, leaves out the run of authors given roles just before it", () => {
    const text = "Software: A.B., C.D.; methodology: A.B.; validation: all other authors.";
    expect(pairsOf(text, BELL)).toEqual([
      [0, "methodology"],
      [0, "software"],
      [1, "software"],
      [1, "validation"],
      [2, "validation"],
    ]);
  });

  it("leaves the same authors out of a clause of roles alone after it", () => {
    expect(holdersOf("A.B.: software. All other authors: validation; visualization.", "visualization")).toEqual([1, 2]);
    const text = "A.B., C.D.: software; all other authors: validation; visualization.";
    expect(holdersOf(text, "visualization")).toEqual([2]);
  });

  it("after another all other authors, leaves out the same authors", () => {
    const text = "Software: A.B.; validation: all other authors; writing - original draft: all other authors.";
    expect(holdersOf(text, "writing-original-draft")).toEqual([1, 2]);
    expect(holdersOf("A.B.: software. All other authors: validation. Formal analysis.", "formal-analysis")).toEqual([
      1, 2,
    ]);
  });

  it("heading a list item, also leaves out authors named before it without roles", () => {
    expect(pairsOf("A.B. and C.D. conceived the study. All other authors: validation.", BELL)).toEqual([
      [2, "validation"],
    ]);
  });

  it("after all authors, leaves out everyone", () => {
    expect(holdersOf("All authors: software. All other authors: validation.", "validation")).toEqual([]);
  });

  it("beside named authors, leaves out no one", () => {
    expect(holdersOf("E.F.: software; A.B. and all the other authors: validation.", "validation")).toEqual([0, 1, 2]);
  });

  it("keeps authors named without roles", () => {
    const text = "A.B. was the PI and all other authors wrote the original draft.";
    expect(new Set(pairsOf(text, BELL).map(([i]) => i))).toEqual(new Set([0, 1, 2]));
  });

  it("leaves plain all authors as everyone", () => {
    expect(pairsOf("A.B.: software. All authors: validation.", BELL)).toEqual([
      [0, "software"],
      [0, "validation"],
      [1, "validation"],
      [2, "validation"],
    ]);
  });
});

describe("all other authors after a semicolon", () => {
  it("reads a semicolon between names as part of the list, so the author before it is not left out", () => {
    expect(pairsOf("Dunn, C.; All other authors: visualization.", BELL)).toEqual([
      [0, "visualization"],
      [1, "visualization"],
      [2, "visualization"],
    ]);
    expect(holdersOf("A.B.: software; C.D.; all other authors: visualization.", "visualization")).toEqual([0, 1, 2]);
  });

  it.each([
    "A.B.: software. The remaining authors: validation.",
    "A.B.: software. All remaining authors: validation.",
    "Software: A.B.; validation: all the remaining authors.",
    "A.B.: software. Remaining authors: validation.",
  ])("reads the remaining authors as all other authors: %s", (text) => {
    expect(pairsOf(text, BELL)).toEqual([
      [0, "software"],
      [1, "validation"],
      [2, "validation"],
    ]);
  });

  it("does not read the other authors, which is mostly prose", () => {
    expect(pairsOf("Formal analysis: A.B., with feedback from the other authors.", BELL)).toEqual([
      [0, "formal-analysis"],
    ]);
  });

  it("reads the remaining authors only where it opens or heads a clause", () => {
    expect(pairsOf("Formal analysis: A.B., with input from the remaining authors.", BELL)).toEqual([
      [0, "formal-analysis"],
    ]);
  });

  it.each([
    "A.B.: software. The remaining authors, C.D., contributed to review and editing.",
    "A.B.: software. Remaining authors (C.D.) contributed to review and editing.",
    "A.B.: software; all other authors (C.D.): review and editing.",
  ])("reads names right after all other authors as who it means: %s", (text) => {
    expect(pairsOf(text, BELL)).toEqual([
      [0, "software"],
      [1, "writing-review-editing"],
    ]);
  });

  it.each([
    // Only names that resolve to an author say who it means: not an acronym, a degree or a group.
    ["A.B.: software. All other authors (UCL): validation.", [1, 2]],
    ["A.B.: software. All other authors, MD, PhD: validation.", [1, 2]],
    ["A.B.: software. All other authors, PhD students, contributed to validation.", [1, 2]],
    // The first mention decides: unresolved, so it is beside named authors and means everyone.
    ["A.B.: software. All other authors (XY and C.D.): validation.", [0, 1, 2]],
    ["A.B.: software. All other authors, all authors: validation.", [0, 1, 2]],
    // An exception, not a list of who it means.
    ["All other authors, A.B. excepted, did validation.", [0, 1, 2]],
    ["Software: A.B.; validation: all other authors, C.D. excluded.", [0, 1, 2]],
    // Names after the comma are who it means, also after other names and into a list item.
    ["A.B. and all other authors, C.D.: validation.", [0, 1]],
    ["A.B.: software; all other authors, C.D.: validation; E.F.: visualization.", [1]],
  ])("before other mentions: %s", (text, expected) => {
    expect(holdersOf(text, "validation")).toEqual(expected);
  });

  it.each([
    "A.B.: software. All other authors (i.e. C.D.): validation.",
    "A.B.: software. All other authors (authors 2-2: C.D.): validation.",
    "A.B.: software. All other authors, i.e. C.D., contributed to validation.",
  ])("reads a word before the names as who it means: %s", (text) => {
    expect(holdersOf(text, "validation")).toEqual([1]);
  });

  it.each([
    // Lower-case words between the initials and the role: the same clause.
    [
      "A.B.: software. E.F. contributed to the writing of the original draft.",
      [
        [0, "software"],
        [2, "writing-original-draft"],
      ],
    ],
    // A role right after, or a capital after the dot: a new clause. All other authors do not share the role.
    [
      "A.B. Methodology. E.F. Software.",
      [
        [0, "methodology"],
        [2, "software"],
      ],
    ],
    ["A.B. wrote the original draft and all other authors reviewed it.", [[0, "writing-original-draft"]]],
  ])("keeps initials, lower-case words and a role in one clause: %s", (text, expected) => {
    expect(pairsOf(text, BELL)).toEqual(expected);
  });

  it.each([
    [
      "A.B. did the formal analysis under supervision of C.D.",
      [
        [0, "formal-analysis"],
        [1, "supervision"],
      ],
    ],
    [
      "A.B. did the formal analysis under the direct supervision of C.D. and E.F.",
      [
        [0, "formal-analysis"],
        [1, "supervision"],
        [2, "supervision"],
      ],
    ],
    // The supervisor does not take the next clause's roles, and the subject keeps them.
    [
      "A.B. did the formal analysis under the supervision of C.D., and wrote the original draft.",
      [
        [0, "formal-analysis"],
        [0, "writing-original-draft"],
        [1, "supervision"],
      ],
    ],
    // A name that is no author: no one supervised, and the subject did not.
    ["A.B. did the formal analysis under the supervision of Prof. Zed.", [[0, "formal-analysis"]]],
    // The names end at the sentence: EF is not a supervisor.
    [
      "AB did the formal analysis under the supervision of CD. EF was involved in funding acquisition.",
      [
        [0, "formal-analysis"],
        [1, "supervision"],
        [2, "funding-acquisition"],
      ],
    ],
    // "supervision" with no "under ... of" before it is a role of the subject.
    ["A.B.: supervision.", [[0, "supervision"]]],
  ])("gives the supervision role to the supervisor: %s", (text, expected) => {
    expect(pairsOf(text, BELL)).toEqual(expected);
  });

  it.each([
    [
      "The experiments were supervised by A.B. and C.D.",
      [
        [0, "supervision"],
        [1, "supervision"],
      ],
    ],
    // The subject keeps its own roles and does not get the supervision.
    [
      "E.F. did the formal analysis, supervised by A.B.",
      [
        [0, "supervision"],
        [2, "formal-analysis"],
      ],
    ],
    [
      "E.F. did the formal analysis, supervised by A.B., and wrote the original draft.",
      [
        [0, "supervision"],
        [2, "formal-analysis"],
        [2, "writing-original-draft"],
      ],
    ],
    // A name that is no author: no one supervised, and the subject did not.
    ["E.F. did the formal analysis, supervised by Prof. Zed.", [[2, "formal-analysis"]]],
    // The names end at the sentence: EF is not a supervisor.
    [
      "AB did the formal analysis, supervised by CD. EF was involved in funding acquisition.",
      [
        [0, "formal-analysis"],
        [1, "supervision"],
        [2, "funding-acquisition"],
      ],
    ],
    // The active verb is not read here.
    ["A.B. supervised the project.", []],
  ])("gives the supervision role to who supervised: %s", (text, expected) => {
    expect(pairsOf(text, BELL)).toEqual(expected);
  });

  it.each([
    [
      "A.B.: software. All of the authors contributed to validation.",
      [
        [0, "software"],
        [0, "validation"],
        [1, "validation"],
        [2, "validation"],
      ],
    ],
    [
      "A.B.: software. All of the other authors contributed to validation.",
      [
        [0, "software"],
        [1, "validation"],
        [2, "validation"],
      ],
    ],
    // Approval wording is still dropped.
    ["A.B.: software. All of the authors read and approved the manuscript.", [[0, "software"]]],
  ])("reads all of the authors as all authors: %s", (text, expected) => {
    expect(pairsOf(text, BELL)).toEqual(expected);
  });

  it.each([
    [
      "The work was done under the supervision of A.B. and C.D. E.F. wrote the original draft.",
      [
        [0, "supervision"],
        [1, "supervision"],
        [2, "writing-original-draft"],
      ],
    ],
    [
      "A.B. did the formal analysis under the supervision of C.D. E.F. wrote the original draft.",
      [
        [0, "formal-analysis"],
        [1, "supervision"],
        [2, "writing-original-draft"],
      ],
    ],
    // A list missing its comma stays one clause.
    [
      "Software, A.B. C.D.; validation, E.F.",
      [
        [0, "software"],
        [1, "software"],
        [2, "validation"],
      ],
    ],
    // A verb after the second part starts a sentence: C.D. is not in the list before it.
    [
      "Project administration, A.B. C.D. wrote the original draft.",
      [
        [0, "project-administration"],
        [1, "writing-original-draft"],
      ],
    ],
    // Every part must be a different author: "C.D. Z.Z." stays one unresolved token.
    ["C.D. Z.Z. wrote the original draft.", []],
    ["C.D. C.D. wrote the original draft.", []],
  ])("splits adjacent initials that are no author together: %s", (text, expected) => {
    expect(pairsOf(text, BELL)).toEqual(expected);
  });

  it("does not read ambiguous initials after it as who it means", () => {
    const text = "C.D.: software. All other authors (A.B.): validation.";
    const holders = run(text, [...BELL, author("Amy", "Bloom")]).pairs.filter(([, s]) => s === "validation");
    expect(holders.map(([i]) => i)).toEqual([0, 2, 3]);
  });

  it("still reads all other authors including named authors as everyone", () => {
    const text = "A.B.: software. All other authors, including C.D., contributed to validation.";
    expect(holdersOf(text, "validation")).toEqual([0, 1, 2]);
  });

  it("does not read the remaining authors approving the manuscript as an assignment", () => {
    const text =
      "A.B.: software. C.D.: validation. The remaining authors have read and approved the manuscript, " +
      "including its original draft.";
    expect(pairsOf(text, BELL)).toEqual([
      [0, "software"],
      [1, "validation"],
    ]);
  });
});

describe("clauses that run across a semicolon or a full stop", () => {
  const split = (...names: string[]) =>
    names.map((n) => author(n.slice(0, n.lastIndexOf(" ")), n.slice(n.lastIndexOf(" ") + 1)));

  it("reads a semicolon inside a list of authors as part of the list", () => {
    const authors = [
      author("Tomás Andrés", "Ruiz-López"),
      author("Carlos", "Ortiz-Pérez"),
      author("José María", "García-Ruiz"),
    ];
    expect(pairsOf("T.A.R.-L., C.O.-P.; J.M.G.-R.: software. T.A.R.-L.: validation.", authors)).toEqual([
      [0, "software"],
      [0, "validation"],
      [1, "software"],
      [2, "software"],
    ]);
    // A clause that names a role keeps its semicolon.
    expect(pairsOf("Validation: T.A.R.-L.; C.O.-P.: software.", authors)).toEqual([
      [0, "validation"],
      [1, "software"],
    ]);
    // So does a sentence: its authors do not take the next clause's roles.
    const text = "S.A.D. and M.R. conceptualized the project; M.R. prepared the original draft.";
    expect(pairsOf(text, split("Moritz Reese", "Sameer A. Dhayat"))).toEqual([[0, "writing-original-draft"]]);
  });

  it("closes a role-first clause with the initials after its full stop", () => {
    expect(pairsOf("Software, A.B.; visualization. C.D.; supervision. C.D.;", BELL)).toEqual([
      [0, "software"],
      [1, "supervision"],
      [1, "visualization"],
    ]);
  });

  it("does not close a clause of roles with a full name, unresolved initials or an author-first statement", () => {
    const text =
      "Emmanuel Luciano, MD; conceptualization. Sarah Macek; methodology. Felipe Pacheco, MD; final review and editing.";
    const parsed = pairsOf(text, split("Emmanuel Luciano", "Sarah Macek", "Felipe Pacheco"));
    expect(parsed.filter(([i]) => i === 2)).toEqual([[2, "writing-review-editing"]]);
    const authorFirst = "DP; wrote the original draft. PP; reviewed and edited the manuscript.";
    expect(pairsOf(authorFirst, split("Duc-Vinh Pham", "Pil-Hoon Park"))).toEqual([
      [0, "writing-original-draft"],
      [1, "writing-review-editing"],
    ]);
  });

  it("does not close a clause of roles with initials in a sentence", () => {
    const text = "Funding acquisition, writing - original draft. Funding was acquired by H.-J.L.";
    expect(pairsOf(text, split("Seon-Joo Park", "Hae-Jeung Lee"))).toEqual([]);
  });
});

describe("resolveInitials", () => {
  it("matches initials without diacritics, but as written first", () => {
    const authors = [author("Ngọc Ánh", "Nguyễn"), author("Văn Đức", "Trần"), author("Nam", "Nguyen")];
    expect(pairsOf("N.N.A.: software; TVD: validation; NN: investigation.", authors)).toEqual([
      [0, "software"],
      [1, "validation"],
      [2, "investigation"],
    ]);
    expect(resolveInitials("D.D.", [author("Đức", "Đặng")])).toBe(0);
    expect(resolveInitials("A.A.-A.", [author("Ana", "Hernández-Martín"), author("Ángel", "Arias-Arias")])).toBe(1);
    // Folded, "ŞY" would fit the second author as well.
    expect(resolveInitials("ŞY", [author("Şilan", "Yavuz"), author("Sema", "Yılmaz")])).toBe(0);
    // U+0941, a Devanagari vowel sign, is a nonspacing mark of combining class 0: the census drops it too.
    expect(resolveInitials("सम", [author("", "सुमन")])).toBe(0);
  });

  it.each([
    ["AP", 0],
    ["L.J.Z.", 2],
    ["Q.M.L.", 3],
    ["YiL", 4],
    ["YL", null],
    ["XX", null],
    ["", null],
  ])("resolves %s", (token, expected) => {
    expect(resolveInitials(token, AUTHORS)).toBe(expected);
  });

  it("prefers given name first", () => {
    expect(resolveInitials("L.H.", [author("Hao", "Leng"), author("Liang", "Hong")])).toBe(1);
  });

  it.each([
    ["JvdB", author("Jan", "van der Berg")],
    ["AdS", author("Ana", "da Silva")],
    ["CL", author("Chiara", "De Luca")],
    ["JG", author("José", "García López")],
    ["ZL", author("Li", "Zhao")],
    ["L.Z.", author("Li-Jun", "Zhao")],
  ])("resolves %s through its tier", (token, who) => {
    expect(resolveInitials(token, [statementAuthor(createAuthor("Ada Lovelace")), who])).toBe(1);
  });

  it("lets a stricter tier win over particles", () => {
    expect(resolveInitials("CL", [author("Chiara", "De Luca"), author("Carlo", "Lanza")])).toBe(1);
  });

  it("drops lower-case particles between dots from the initials", () => {
    expect(resolveInitials("F.d.S.N.", [author("Fernanda", "De Silva Nunes")])).toBe(0);
  });

  it("keeps a lower-case letter that follows a dot but no dot follows", () => {
    expect(resolveInitials("A.b", [author("Anna", "")])).toBeNull();
  });

  it("ignores separators at the edges of a name", () => {
    const peters = [author("A. B.", "Peters"), author("Abel", "Peters")];
    expect(resolveInitials("ABP", peters)).toBe(0);
    expect(resolveInitials("AP", [author("Anna", "Peters "), author("Peter", "Adams")])).toBe(0);
  });

  it("keeps a surname written in a script without case", () => {
    expect(resolveInitials("W", [author("Wei", "王")])).toBeNull();
  });
});

describe("namesCredit", () => {
  it.each([
    ["Conceptualization", true],
    ["Data curation", true],
    ["Writing – original draft", true],
    ["review & editing", true],
    ["Software", false],
    ["Supervision", false],
    ["under the supervision of B.J.", false],
    ["Anne Namer, Bob Smith", false],
  ])("%s → %s", (text, expected) => {
    expect(namesCredit(text)).toBe(expected);
  });
});

describe("edge cases", () => {
  it.each([
    ["ınvestigation", "investigation"],
    ["İnvestigation", "investigation"],
    ["ſoftware", "software"],
  ])("matches %s as the census does, reading ı and İ as i and ſ as s", (word, slug) => {
    expect(pairsOf(`A.B.: ${word}.`, BELL)).toEqual([[0, slug]]);
  });

  it.each(["crıtıcally", "crİtİcally"])("does not read approval written %s as an assignment", (word) => {
    expect(pairsOf(`A.B.: software. All authors ${word} reviewed the original draft.`, BELL)).toEqual([
      [0, "software"],
    ]);
  });

  it("keeps İ in initials when it reads role words with İ as i", () => {
    expect(pairsOf("İ.K.: İnvestigation.", [author("İpek", "Kaya")])).toEqual([[0, "investigation"]]);
  });

  it("keeps positions when lower case changes a letter's length", () => {
    // "İ" lowers to two code units; the name after it must still be found.
    expect(pairsOf("İŞ: software. Ada Lovelace: data curation.", THREE)).toEqual([[0, "data-curation"]]);
  });

  it("reads a contributor with one name only, and skips a name inside a longer word", () => {
    const authors = [author("", "Madonna"), statementAuthor(createAuthor("Ada Lovelace"))];
    expect(pairsOf("Madonna: data curation. Lovelacely: software. Ada Lovelace: methodology.", authors)).toEqual([
      [0, "data-curation"],
      [1, "methodology"],
    ]);
  });
});

describe("unmatched", () => {
  it("names each unresolved token once, with its candidates and the roles left out", () => {
    const authors = [author("Mark", "Green"), author("Maria", "Garcia"), author("Eva", "Mills")];
    const { unmatched } = parseStatement(
      "MG: writing - original draft, conceptualization. EM: software. YL: funding acquisition. MG: data curation.",
      authors,
    );
    expect(unmatched).toEqual([
      { token: "MG", candidates: [0, 1], roles: ["Conceptualization", "Data curation", "Writing – original draft"] },
      { token: "YL", candidates: [], roles: ["Funding acquisition"] },
    ]);
  });

  it("reports a full name two authors share, with the roles it was given", () => {
    const { assignments, unmatched } = parseStatement("Ann Lee: Software.", [
      author("Ann", "Lee"),
      author("Ann", "Lee"),
    ]);
    expect(assignments).toEqual([]);
    expect(unmatched).toEqual([{ token: "Ann Lee", candidates: [0, 1], roles: ["Software"] }]);
  });

  it("matches a one-word name in its own case only", () => {
    const wu = [author("", "Wu")];
    expect(pairsOf("Wu: Software.", wu)).toEqual([[0, "software"]]);
    expect(pairsOf("WU: Software.", wu)).toEqual([]);
  });

  it("gives the roles of a role-first clause to the token it names", () => {
    const { unmatched } = parseStatement("Methodology, XY and A.L.", [statementAuthor(createAuthor("Ada Lovelace"))]);
    expect(unmatched).toEqual([{ token: "XY", candidates: [], roles: ["Methodology"] }]);
  });
});

describe("assignment order", () => {
  it("lists assignments by author, then in CRediT order, whatever order the text gives", () => {
    const text = "Eva Fox: software, conceptualization. Ada Lovelace: writing – original draft, methodology.";
    expect(parseStatement(text, THREE).assignments).toEqual([
      { author: 0, role: "Methodology" },
      { author: 0, role: "Writing – original draft" },
      { author: 2, role: "Conceptualization" },
      { author: 2, role: "Software" },
    ]);
  });
});

describe("size", () => {
  it("reads back a full draft's by-author statement with every role", () => {
    // Letters only: the parser reads names without digits, so "Franklin 1" and "Franklin 2" would tie.
    const letters = (i: number) => String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26));
    const authors = Array.from({ length: MAX_AUTHORS }, (_, i) => {
      const person = createAuthor(`Rosalind Elsie Franklin-Lavoisier${letters(i)}`);
      for (const c of person.contributions) c.score = 100;
      return person;
    });
    const text = generateStatement(authors, { format: "by-author" });
    expect(text.length).toBeLessThanOrEqual(MAX_STATEMENT_LENGTH);
    const parsed = parseStatement(text, authors.map(statementAuthor));
    expect(parsed.assignments).toHaveLength(MAX_AUTHORS * CREDIT_ROLES.length);
  });

  it(`refuses a statement longer than ${MAX_STATEMENT_LENGTH} characters`, () => {
    expect(() => parseStatement("a".repeat(MAX_STATEMENT_LENGTH + 1), THREE)).toThrow(
      new RangeError(
        `A statement is read up to ${MAX_STATEMENT_LENGTH} characters; this one has ${MAX_STATEMENT_LENGTH + 1}.`,
      ),
    );
    expect(() => parseStatement("a".repeat(MAX_STATEMENT_LENGTH), THREE)).not.toThrow();
  });

  it.each([
    ["spaces", (n: number) => `AL: conceptualization.${" ".repeat(n)}x`],
    ["line breaks", (n: number) => `AL: conceptualization.${"\n".repeat(n)}x`],
    ["unknown initials", (n: number) => `${"XY, ".repeat(n / 4)}: conceptualization`],
    ["names and roles", (n: number) => "Ada Lovelace: conceptualization; ".repeat(n / 33)],
    ["author-first initials", () => BY_AUTHOR],
    ["role-first initials", () => BY_ROLE],
  ])("reads %s up to the cap in well under a second", (_, make) => {
    const text = make(MAX_STATEMENT_LENGTH - 100);
    const budgetMs = 500;
    // A GC pause or CPU stall can push one measurement over budget on CI.
    let best = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3 && best >= budgetMs; attempt += 1) {
      const start = performance.now();
      namesCredit(text);
      parseStatement(text, THREE);
      best = Math.min(best, performance.now() - start);
    }
    expect(best).toBeLessThan(budgetMs);
  });
});

describe("name hits next to initials", () => {
  const ADA: [number, string][] = [[0, "conceptualization"]];
  const offsets = (prefix: string) =>
    Array.from({ length: 10 }, (_, k) => `${",".repeat(k)}${prefix}Ada Lovelace: conceptualization`);
  // Expected values are what the parser returned before the fast path for hits.
  it.each([
    ["after an initial and a dot, at offsets 0 to 9", offsets("A. "), ADA, []],
    ["after an initial, dot and dash, at offsets 0 to 9", offsets("A.- "), [], ["A. - Ada"]],
    ["after an astral initial", ["𝐀. Ada Lovelace: conceptualization"], ADA, []],
    ["after an astral initial and dash", ["𝐀.- Ada Lovelace: conceptualization"], [], ["𝐀. - Ada"]],
    ["twice in a row", ["Ada Lovelace, Ada Lovelace: conceptualization"], ADA, []],
    [
      "right after a role",
      ["Conceptualization, Ada Lovelace; methodology, Charles Darwin"],
      [
        [0, "conceptualization"],
        [1, "methodology"],
      ],
      [],
    ],
  ])("reads a name hit %s", (_, texts, pairs, unresolved) => {
    for (const text of texts) expect(run(text, THREE)).toEqual({ pairs, unresolved });
  });
});

describe("empty name needles", () => {
  it("skips an author whose surname is blank", () => {
    expect(parseStatement("Ada Lovelace: conceptualization", [author("", " ")])).toEqual(
      parseStatement("Ada Lovelace: conceptualization", []),
    );
  }, 1000);
});

describe("resolveInitials with particles and double surnames", () => {
  it("reads initials over a surname without its particles, when it has two words left", () => {
    expect(resolveInitials("CLR", [author("Chiara", "De Luca Rossi")])).toBe(0);
  });

  it("reads initials inside a one-word given name only in their order", () => {
    const qinming = [author("Qinming", "Li")];
    expect(resolveInitials("Q.M.L.", qinming)).toBe(0);
    expect(resolveInitials("Q.X.L.", qinming)).toBeNull();
    expect(resolveInitials("Q.M.M.L.", qinming)).toBeNull();
  });

  it("leaves out a capitalised particle when reading initials", () => {
    for (const surname of ["Del Rio", "Ten Berge", "Van Dijk"]) {
      const initials = `J${surname.split(" ")[1]?.[0]}`;
      expect(resolveInitials(initials, [author("Juan", surname)])).toBe(0);
    }
  });

  it("reads initials over the first of two surnames, after one or more given names", () => {
    const maria = [author("María José", "García López")];
    expect(resolveInitials("MG", maria)).toBe(0);
    expect(resolveInitials("MJG", maria)).toBe(0);
  });
});

describe("approval wording", () => {
  it("drops the closing approval sentence whole, roles named in it included", () => {
    const authors = [author("Ann", "Lee")];
    expect(
      pairsOf("Ann Lee: Conceptualization. All authors read and approved the manuscript and its methodology.", authors),
    ).toEqual([[0, "conceptualization"]]);
  });
});

describe("name boundaries", () => {
  it("does not find a name inside a longer word", () => {
    const authors = [author("Ann", "Li")];
    expect(pairsOf("Joann Li: Software.", authors)).toEqual([]);
    expect(pairsOf("Ann Lim: Software.", authors)).toEqual([]);
    expect(pairsOf("Ann Li: Software.", authors)).toEqual([[0, "software"]]);
    // The end of the text bounds a name too.
    expect(pairsOf("Software: Ann Li", authors)).toEqual([[0, "software"]]);
  });

  it("does not find initials and a surname after another initial", () => {
    expect(pairsOf("X.M. Li: Software.", [author("Ming", "Li")])).toEqual([]);
    expect(pairsOf("M. Li: Software.", [author("Ming", "Li")])).toEqual([[0, "software"]]);
  });
});

describe("name matching order", () => {
  it("reads a comma between two full names as a list, not as an inverted third name", () => {
    const authors = [author("Bo", "Lee"), author("Ann", "Lee"), author("Bo", "Wu")];
    expect(pairsOf("Ann Lee, Bo Wu: Software. Bo Lee: Validation.", authors)).toEqual([
      [0, "validation"],
      [1, "software"],
      [2, "software"],
    ]);
  });

  it("matches the longer of two names that start alike", () => {
    const authors = [author("Ann", "Lee"), author("Ann", "Lee-Wu")];
    expect(pairsOf("Ann Lee-Wu: Software; Ann Lee: Validation.", authors)).toEqual([
      [0, "validation"],
      [1, "software"],
    ]);
  });
});

describe("statementAuthor", () => {
  it.each([
    [
      { name: "Grace Anne Marie Hopper", firstName: "Grace", middleName: "Anne", surname: "Hopper" },
      "Grace Anne Marie",
      "Hopper",
    ],
    [{ name: "Hopper, Grace A.", firstName: "Grace", middleName: "A", surname: "Hopper" }, "Grace A.", "Hopper"],
    [{ name: "Madonna", firstName: "Madonna", middleName: "", surname: "" }, "Madonna", ""],
    [{ name: "Grace Hopper", firstName: "Grace", middleName: "", surname: "Hopper" }, "Grace", "Hopper"],
    // A name edited since it was parsed no longer holds the surname: the stored parts stand in.
    [{ name: "J. Doe", firstName: "Grace", middleName: "Ann", surname: "Hopper" }, "Grace Ann", "Hopper"],
    // Family name first, as Hungarian writes it: nothing comes before the surname.
    [{ name: "Kovács János", firstName: "János", middleName: "", surname: "Kovács" }, "János", "Kovács"],
    // A comma that does not follow the surname is not the inverted form.
    [{ name: "Grace, Hopper", firstName: "Grace", middleName: "", surname: "Hopper" }, "Grace,", "Hopper"],
  ])("splits %j", (input, given, surname) => {
    expect(statementAuthor(input)).toEqual({ given, surname });
  });
});

describe("readsAsStatement", () => {
  it.each([
    // Two sentences with four plain words between them read as prose.
    ["Grace did all. Bob wrote code.", true],
    ["Conceptualization - JP", true],
    ["J.-P. Martin; conceptualization", false],
    ["JP - conceptualization", true],
    ["Conceptualization, Jo Lee", false],
    // Many plain words, but no sentence and no distinctive role.
    ["Grace Hopper is the one who did it", false],
    // Name particles and "and" are not prose words.
    ["Ann van der Berg and Bob de la Cruz, conceptualization", false],
    ["Anna al Bell, Carl ibn Dunn and Eva dei Fox, conceptualization", false],
    ["Ann Lee and Bob Kim and Cy Moe and Di Wu, conceptualization", false],
    // Each distinctive role is enough with initials beside it.
    ["Formal analysis - JP", true],
    ["Funding acquisition - JP", true],
    ["Project administration - JP", true],
    ["Visualization - JP", true],
    // Three plain words beside a distinctive role read as a statement.
    ["Grace did all the conceptualization", true],
    // Initials beside any one role are enough.
    ["Visualization, conceptualization AB", true],
    // "Author" with a verb is prose about who did what, singular or plural, with words between.
    ["The first author wrote the software.", true],
    ["The authors jointly wrote and revised the text.", true],
    ["The authors analyzed the data.", true],
    ["The authors analysed the data.", true],
    ["A.L. wrote the code.", true],
    ["See A.L. wrote the code.", false],
    ["1.2. wrote the code.", false],
    // Sentences that end in two-letter words count as sentences too.
    ["He did it. She saw us. Then go on.", true],
    // Initials count only right after a role, or right before it with nothing but separators between.
    ["Conceptualization of AB", false],
    ["Conceptualization, J", false],
    ["Conceptualization AB.", true],
    ["AB and the Conceptualization", false],
    ["Hopper AB Conceptualization", true],
    ["McAB, Conceptualization", false],
  ])("reads %j as a statement: %s", (text, expected) => {
    expect(readsAsStatement(text)).toBe(expected);
  });
});

const FOUR = [author("Anna", "Bell"), author("Chen", "Dong"), author("Eva", "Fox"), author("Gus", "Hill")];
const pairsOfFour = (text: string) => pairsOf(text, FOUR);

describe("supervision and other lookups", () => {
  it.each([
    "A.B.: investigation under the supervision of C.D.; E.F.: software. All other authors: writing – original draft.",
    "A.B.: investigation, supervised by C.D.; E.F.: software. All other authors: writing – original draft.",
  ])("all other authors counts supervisors as named: %s", (text) => {
    const pairs = pairsOfFour(text);
    expect(pairs).toContainEqual([3, "writing-original-draft"]);
    expect(pairs).not.toContainEqual([1, "writing-original-draft"]);
  });
});

describe("supervised by", () => {
  it.each(["supervised", "supervısed", "SUPERVİSED"])("reads %s with dotted and dotless i", (word) => {
    expect(pairsOfFour(`A.B. did the formal analysis, ${word} by C.D.`)).toEqual([
      [0, "formal-analysis"],
      [1, "supervision"],
    ]);
  });
});

describe("modifier letters", () => {
  // Lower case as in Python's str.islower(): ª, ᵃ and ʰ are not Ll but are Lowercase.
  it.each([
    [
      "Methodology, G.H. A.B. ª contributed to the investigation.",
      [
        [0, "investigation"],
        [3, "methodology"],
      ],
    ],
    [
      "Investigation: A.B. C.D. ᵃdrafted; software: E.F.",
      [
        [0, "investigation"],
        [2, "software"],
      ],
    ],
  ])("count as lower case: %s", (text, expected) => {
    expect(pairsOfFour(text)).toEqual(expected);
  });
});

describe("apposition", () => {
  it("reads only ASCII digits in an author range", () => {
    const text = "A.B.: investigation. The remaining authors (authors ２-３: C.D., E.F.): software.";
    expect(pairsOfFour(text)).toEqual([
      [0, "investigation"],
      [0, "software"],
      [1, "software"],
      [2, "software"],
      [3, "software"],
    ]);
  });
});

describe("supervisor lists", () => {
  it.each([
    "A.B. conceived the study. C.D. and E.F. did the investigation under the supervision of A.B. and G.H. wrote the original draft.",
    "A.B. conceived the study. C.D. and E.F. did the investigation, supervised by A.B. and G.H. wrote the original draft.",
  ])("stop before the next subject: %s", (text) => {
    expect(pairsOfFour(text)).toEqual([
      [0, "supervision"],
      [1, "investigation"],
      [2, "investigation"],
      [3, "writing-original-draft"],
    ]);
  });
});

describe("initials written without the diacritics of the name", () => {
  // No author's name has a mark, so only the token can need folding.
  const plain = [author("Sema", "Yılmaz"), author("Sevil", "Sahin")];
  // Some names have marks.
  const marked = [author("Quốc đạt", "Nguyễn"), author("Ada", "Lovelace")];
  // Only one word of one part has a mark.
  const partlyMarked = [author("Özge Ay", "Kaya"), author("Ada", "Lovelace")];

  it("falls back to the folded spelling when only some letters of the token lose a mark", () => {
    // Only the first of the two letters has a mark, so the second pass must not be skipped.
    expect(pairsOf("ŞY: software", plain)).toEqual([[0, "software"]]);
  });

  it("falls back to the folded spelling when every letter of the token loses a mark", () => {
    expect(pairsOf("ŞŞ: software", plain)).toEqual([[1, "software"]]);
  });

  it("folds the marks of the author's own name, one word of a part at a time", () => {
    // "Özge Ay": the given name has a mark and a second word has none; the token has none.
    expect(pairsOf("OK: software", partlyMarked)).toEqual([[0, "software"]]);
  });

  it("reads a lower-case đ as d", () => {
    expect(pairsOf("QDN: software", marked)).toEqual([[0, "software"]]);
  });
});

describe("a clause of roles after a clause that ends in a name the parser does not know", () => {
  const authors = [author("Ada", "Lovelace")];

  it("does not give the roles to the people before it when the clause opens with a name", () => {
    expect(pairsOf("AL: software; Dunn, C: visualization", authors)).toEqual([[0, "software"]]);
  });

  it("still gives them to the people before it when the clause opens with a capital but no colon", () => {
    // Only "Name:" marks an unknown person; a pronoun or adverb starts many sentences.
    expect(pairsOf("AL: software; She also did visualization", authors)).toEqual([
      [0, "software"],
      [0, "visualization"],
    ]);
  });
});

describe("clause boundaries and 'all other authors' in odd layouts", () => {
  const crew = [
    author("Ada", "Lovelace"),
    author("Charles", "Darwin"),
    author("Rosalind", "Franklin"),
    author("Grace", "Hopper"),
  ];

  // What each row pins is the way the statement is cut into clauses, so a row is a whole statement.
  it.each<[string, string, [number, string][], string[]]>([
    // Role-first layouts: the full stop between roles and the initials that close their clause.
    [
      "a full stop before an unknown name opens a clause",
      "Software. ZZ; validation, A.L.",
      [[0, "validation"]],
      ["ZZ"],
    ],
    [
      "software before a full stop goes to nobody; C.D. gets validation and ZZ stays unresolved",
      "Software. A.L., ZZ; Validation, C.D.",
      [[1, "validation"]],
      ["ZZ"],
    ],
    [
      "a full stop before initials closes a role clause",
      "Software. A.L.; Validation, C.D.",
      [
        [0, "software"],
        [1, "validation"],
      ],
      [],
    ],
    [
      "a full stop before a full name opens a clause",
      "Software. Ada Lovelace; Validation, C.D.",
      [[1, "validation"]],
      [],
    ],
    [
      "a stray word before the semicolon",
      "h;RF;HG validation",
      [
        [2, "validation"],
        [3, "validation"],
      ],
      [],
    ],
    [
      "a sentence with no name before the closing initials",
      "supervision;r. AL;ZZ.supervision",
      [[0, "supervision"]],
      ["ZZ."],
    ],
    ["names after a semicolon with no role to pair", "Software; AL", [], []],
    ["a statement that names nobody", "Done.", [], []],
    // Two sets of initials one full stop apart.
    ["a second author's initials before a role start a sentence", "C.D. R.F. resources", [[2, "resources"]], []],
    [
      "two authors one full stop apart in a role-first clause",
      "Software, A.L.. C.D.; validation, R.F.",
      [
        [0, "software"],
        [2, "validation"],
      ],
      [],
    ],
    ["initials then a role then a name with a comma", "resources, RF. Dunn, C.", [[2, "resources"]], []],
    ["initials with a full stop, then initials without", "Investigation, CD. RF", [[1, "investigation"]], []],
    ["initials that join only with a second known author", "AL. C.", [], ["AL. C."]],
    ["initials that fit no author keep the token whole", "Rosalind Franklin.funding acquisition ZZ.", [], ["ZZ."]],
    ["a full stop in a lead-in without a space", "Rosalind Franklin wrote.software, ZZ", [], ["ZZ"]],
    // Supervision.
    ["a dash after 'of' names no supervisor", "under supervision of-AL", [], []],
    [
      "the supervisor right after 'of' counts even when a verb follows",
      "A.L.: methodology, under the supervision of C.D. wrote the draft",
      [
        [0, "methodology"],
        [1, "supervision"],
      ],
      [],
    ],
    [
      "'under the ... of' reads as supervision only for the supervision role",
      "A.L.: supervision; C.D.: validation, under the software of R.F.",
      [
        [0, "supervision"],
        [1, "software"],
        [1, "validation"],
      ],
      [],
    ],
    ["'supervised by' before a role names no supervisor", "Software, supervised by software", [], []],
    [
      "a capital And joins supervisors",
      "A.L.: software; C.D.: validation, under the supervision of R.F. And G.H.",
      [
        [0, "software"],
        [1, "validation"],
        [2, "supervision"],
        [3, "supervision"],
      ],
      [],
    ],
    [
      "a role after words that open a new clause (with, by)",
      "A.L. wrote the paper with validation by C.D.",
      [[1, "validation"]],
      [],
    ],
    // "The remaining authors (C.D.)" names who it means, in any of these spellings.
    [
      "an apposition naming one author",
      "Validation: the remaining authors (author 1-2: C.D.)",
      [[1, "validation"]],
      [],
    ],
    [
      "an apposition with a range of two-digit numbers",
      "Validation: the remaining authors (authors 10-12:C.D.)",
      [[1, "validation"]],
      [],
    ],
    [
      "an apposition with a space before the colon",
      "Validation: the remaining authors (authors 1-3 : C.D.)",
      [[1, "validation"]],
      [],
    ],
    [
      "names after 'and' and a comma are not an apposition",
      "Validation: all other authors and, C.D.",
      [
        [0, "validation"],
        [1, "validation"],
        [2, "validation"],
        [3, "validation"],
      ],
      [],
    ],
    [
      "the remaining authors before a colon, in mid-clause",
      "A.L.: software and the remaining authors: validation",
      [
        [0, "software"],
        [1, "validation"],
        [2, "validation"],
        [3, "validation"],
      ],
      [],
    ],
    [
      "an approval-like word in a clause that has roles",
      "A.L.: gave the software and validation; C.D.: methodology",
      [
        [0, "software"],
        [0, "validation"],
        [1, "methodology"],
      ],
      [],
    ],
    [
      "supervision as a plain role",
      "A.L.: supervision of the group; C.D.: validation",
      [
        [0, "supervision"],
        [1, "validation"],
      ],
      [],
    ],
    // "All other authors" and who it leaves out.
    [
      "a name after 'all other authors' and a comma is who it means",
      "all other authors, AL : visualization",
      [[0, "visualization"]],
      [],
    ],
    [
      "all other authors after an unknown name and a colon",
      "Ada Lovelace. XY:remaining authors software",
      [
        [0, "software"],
        [1, "software"],
        [2, "software"],
        [3, "software"],
      ],
      ["XY"],
    ],
    [
      "all other authors after all authors",
      "All authors: software. All other authors: validation",
      [
        [0, "software"],
        [1, "software"],
        [2, "software"],
        [3, "software"],
      ],
      [],
    ],
    [
      "a colon separated from the heading by a space",
      "Ada Lovelace: software. Charles Darwin: methodology. All other authors : validation",
      [
        [0, "software"],
        [1, "methodology"],
        [2, "validation"],
        [3, "validation"],
      ],
      [],
    ],
    [
      "all other authors after the first pair of the clause",
      "Ada Lovelace software, all other authors validation",
      [
        [0, "software"],
        [1, "validation"],
        [2, "validation"],
        [3, "validation"],
      ],
      [],
    ],
    [
      "all other authors twice in one clause",
      "Ada Lovelace: software, all other authors: validation, all other authors methodology",
      [
        [0, "software"],
        [1, "methodology"],
        [1, "validation"],
        [2, "methodology"],
        [2, "validation"],
        [3, "methodology"],
        [3, "validation"],
      ],
      [],
    ],
    [
      "an unknown name before the heading, then the remaining authors",
      "and;the remaining authors;ZZ visualization",
      [
        [0, "visualization"],
        [1, "visualization"],
        [2, "visualization"],
        [3, "visualization"],
      ],
      ["ZZ"],
    ],
  ])("%s", (_, text, pairs, unresolved) => {
    expect(run(text, crew)).toEqual({ pairs, unresolved });
  });

  it("reads a one-letter name that ends right before a semicolon as a name", () => {
    const withMononym = [author("Ada", "Lovelace"), author("", "Z")];
    expect(run("Z; validation, A.L.", withMononym)).toEqual({ pairs: [[0, "validation"]], unresolved: [] });
  });
});

describe("shared surname particles", () => {
  it.each(NAME_PARTICLES)("resolves initials without %s in every case", (particle) => {
    for (const word of [particle, particle.toUpperCase(), particle[0]?.toUpperCase() + particle.slice(1)]) {
      const authors = [author("Anna", `${word} Bell`)];
      expect(resolveInitials("AB", authors)).toBe(0);
      expect(run("AB: software.", authors).pairs).toEqual([[0, "software"]]);
      const token = `A${particle[0]?.toUpperCase()}`;
      expect(resolveInitials(token, authors)).toBe(0);
      expect(run(`${token}: software.`, authors).pairs).toEqual([[0, "software"]]);
      expect(resolveInitials(`${token}B`, [author("Anna", `${word} bell`)])).toBe(0);
    }
  });

  it.each(["'", "’", "ʼ"])("normalizes the particle apostrophe %s", (apostrophe) => {
    expect(resolveInitials("AB", [author("Anna", `Van${apostrophe}t Bell`)])).toBe(0);
  });
});

describe("surname words that are all particles", () => {
  it.each([...NAME_PARTICLES, "bell"])("keeps %s in the initials in every case", (particle) => {
    for (const word of [particle, particle.toUpperCase(), particle[0]?.toUpperCase() + particle.slice(1)]) {
      const authors = [author("Anna", word)];
      expect(resolveInitials("A", authors)).toBeNull();
      expect(pairsOf("A: software.", authors)).toEqual([]);
      expect(resolveInitials(`A${particle[0]?.toUpperCase()}`, authors)).toBe(0);
    }
  });

  it("keeps initials for a given-only name", () => {
    expect(resolveInitials("A", [author("Anna", "")])).toBe(0);
  });
});

it("does not add a loose given-name match for a lowercase surname", () => {
  expect(resolveInitials("MAG", [author("Mira amber collective", "group"), author("Mary", "Álvarez-Gallego")])).toBe(1);
});

it("does not truncate the second of two adjacent dotted names", () => {
  expect(
    run("Formal analysis: Q.P.R. A.B.C.L.", [author("Quinn Peter", "Reed"), author("Anna-Beth C.", "Le")]),
  ).toEqual({
    pairs: [
      [0, "formal-analysis"],
      [1, "formal-analysis"],
    ],
    unresolved: [],
  });
});

it.each(["Anna", "Anna Beth Claire Dana Eva Fran Gia"])(
  "bounds dotted runs with %s in the roster",
  (given) => {
    for (const separator of ["", " "]) {
      const count = separator ? 39_000 : 59_000;
      const parsed = run(`${(`A.${separator}`).repeat(count)}: software.`, [author(given, "Bell")]);
      expect(parsed.pairs).toEqual([]);
      if (!separator) expect(parsed.unresolved).toEqual([]);
    }
  },
  2000,
);

it.each([
  [
    "Writing - original draft: A.B.and C.D.",
    [
      [0, "writing-original-draft"],
      [1, "writing-original-draft"],
    ],
  ],
  ["A.B.contributed to writing - original draft.", [[0, "writing-original-draft"]]],
  ["A.B.Provided software.", [[0, "software"]]],
  ["A.B.PROVIDED software.", [[0, "software"]]],
  [
    "A.B.Software; C.D.Validation.",
    [
      [0, "software"],
      [1, "validation"],
    ],
  ],
])("keeps initials before prose in %s", (text, expected) => {
  expect(pairsOf(text as string, [author("Anna", "Bell"), author("Carl", "Dunn")])).toEqual(expected);
});

it.each(["Anna Beth Claire Dana Eva Fran Gia", "Abcdefg"])("keeps long dotted initials for %s", (given) => {
  const authors = [author(given, "Hall"), author("Quinn", "Reed")];
  expect(pairsOf("Formal analysis, methodology. A.B.C.D.E.F.G.H.; Validation, Q.R.", authors)).toEqual([
    [0, "formal-analysis"],
    [0, "methodology"],
    [1, "validation"],
  ]);
  expect(pairsOf("Software: Q.R. A.B.C.D.E.F.G.H.", authors)).toEqual([
    [0, "software"],
    [1, "software"],
  ]);
});

it.each(["Provided", "PROVIDED", "PROViDED"])("keeps compressed %s with a long roster name", (verb) => {
  expect(
    pairsOf(`Q.R.${verb} software.`, [author("Anna Beth Claire Dana Eva Fran Gia", "Hall"), author("Quinn", "Reed")]),
  ).toEqual([[1, "software"]]);
});

it.each(["Software: CADD - ATT.", "Software: A.T.T. X.X.X.X.X.X.X.", "Software: X.X.X.X.X.X.X. A.T.T."])(
  "keeps complete known fragments in %s",
  (text) => {
    const parsed = run(text, [author("Anna Beth Claire Dana Eva Fran Gia", "Hall"), author("Anna Tess", "Trent")]);
    expect(parsed.pairs).toEqual([[1, "software"]]);
    expect(parsed.unresolved.length).toBeGreaterThan(0);
  },
);

it("does not fall back from ambiguous wide initials to other authors", () => {
  const authors = [
    author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
    author("Anne Bea Clara Dora Eve Fay Gwen", "Holt"),
    author("Anna Beth Claire Dana Eva", "Fran"),
    author("Gia", "Hall"),
  ];
  expect(pairsOf("Software: A. B. C. D. E. F. G. H.", authors)).toEqual([]);
});

it("keeps fallback bracket bindings at the original absolute offset", () => {
  const authors = [
    author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
    author("Anna Tess", "Trent"),
    author("Alice Tara", "Troup"),
  ];
  expect(run("Earlier work. Software: CADD - A.T.T. (Anna Tess Trent).", authors)).toEqual({
    pairs: [[1, "software"]],
    unresolved: ["CADD"],
  });
});

it("keeps each ambiguous fallback fragment once with its candidates", () => {
  const authors = [
    author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
    author("Anna Tess", "Trent"),
    author("Alice Tara", "Troup"),
  ];
  const parsed = parseStatement("Software: CADD - A.T.T.", authors);
  expect(parsed.assignments).toEqual([]);
  expect(parsed.unresolved).toEqual(["CADD", "A.T.T."]);
  expect(parsed.unmatched.map(({ token, candidates }) => ({ token, candidates }))).toEqual([
    { token: "CADD", candidates: [] },
    { token: "A.T.T.", candidates: [1, 2] },
  ]);
});

it("retains astral uppercase initials when rescanning a fragment", () => {
  expect(pairsOf("Software: CADD - 𐐀TT", [author("𐐀 Thomas", "Tate"), author("Tara", "Tate")])).toEqual([
    [0, "software"],
  ]);
});

it("does not cut hyphenated initials or break the following list during fallback", () => {
  const authors = [
    author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
    author("Jamie J.", "Bernard"),
    author("Victoria L.", "Bae-Jump"),
    author("Jose M.", "Teixeira"),
    author("Ronald L.", "Chandler"),
  ];
  expect(run("Writing - review and editing: J.J.B. V.L.B.-J., J.M.T. and R.L.C.", authors)).toEqual({
    pairs: [
      [1, "writing-review-editing"],
      [2, "writing-review-editing"],
      [3, "writing-review-editing"],
      [4, "writing-review-editing"],
    ],
    unresolved: [],
  });
});

it("preserves the compact bound for undotted hyphen tokens", () => {
  const authors = [
    author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
    author("Ella Olive", "Arden"),
    author("Sarah Elsa", "Lane"),
    author("Grace", "Green"),
  ];
  expect(run("EOA-SEL-GG: software.", authors)).toEqual({ pairs: [[3, "software"]], unresolved: ["EOA - SEL"] });
});

describe.each(["authors", "coauthors", "co-authors", "co authors", "co‑authors"])("collective wording: %s", (group) => {
  it.each([
    "All {group}: validation.",
    "Writing - review and editing: all {group}.",
    "A.B.: software. All other {group}: validation.",
    "A.B.: software. All remaining {group}: validation.",
    "A.B.: software. The remaining {group}: validation.",
    "A.B.: software. All other {group} (C.D.): review and editing.",
    "All other {group}, A.B. excepted, did validation.",
    "Software: A.B.; validation: all other {group}, C.D. excluded.",
    "All {group}: software. All other {group}: validation.",
    "Formal analysis: A.B., with feedback from the other {group}.",
    "Formal analysis: A.B., with feedback from the remaining {group}.",
    "A.B.: software. All {group} have read and approved the final manuscript, including its original draft.",
    "A.B.: software. The remaining {group} have read and approved the final manuscript, including its original draft.",
    "A.B.: software. All {group} contributed to the investigation.",
    "All {group}: software. They performed validation.",
    "All {group} did not contribute to validation.",
  ])("%s", (template) => {
    expect(run(template.replaceAll("{group}", group), THREE)).toEqual(
      run(template.replaceAll("{group}", "authors"), THREE),
    );
  });
});

it("separates drafters from an author-first comma list of reviewers", () => {
  const authors = [
    author("Anna Tess", "Ellis"),
    author("Alice Mae", "Cole"),
    author("Sara Yara", "Lane"),
    author("Zoe", "Mae Stone"),
    author("Zara Anne", "May Dale"),
    author("Hana", "Anne Hall"),
  ];
  expect(
    pairsOf(
      "A.T.E., A.M.C. and S.Y.L drafted the manuscript and Z.M.S., Z.A.M.D. H.A.H. contributed to reviewing and editing.",
      authors,
    ),
  ).toEqual([
    [3, "writing-review-editing"],
    [4, "writing-review-editing"],
    [5, "writing-review-editing"],
  ]);
});

it.each([
  {
    text: "Formal analysis, A.B., C.D. E.F. wrote software.",
    expected: [
      [0, "formal-analysis"],
      [1, "formal-analysis"],
      [2, "software"],
    ],
  },
  { text: "Formal analysis, A.B. E.F. is the guarantor.", expected: [[0, "formal-analysis"]] },
  {
    text: "A.B., C.D. and E.F. contributed to software.",
    expected: [
      [0, "software"],
      [1, "software"],
      [2, "software"],
    ],
  },
  {
    text: "A.B. worked with C.D. and E.F. on conceptualization.",
    expected: [
      [1, "conceptualization"],
      [2, "conceptualization"],
    ],
  },
  { text: "Bell, Anna. C.D. wrote software.", expected: [[1, "software"]] },
])("preserves statement layout in $text", ({ text, expected }) => {
  expect(pairsOf(text, [author("Anna", "Bell"), author("Carl", "Dunn"), author("Eva", "Fox")])).toEqual(expected);
});

it("does not guess an ambiguous whole token as a dotted list", () => {
  const authors = [
    author("Anna Belle Clara Dora Emma Fiona Grace", "Hall"),
    author("Anna Belle Clara Dora Emma Fiona Grace", "Hope"),
    author("Anna Belle Clara", "Dora"),
    author("Emma Fiona Grace", "Hall"),
  ];
  const parsed = parseStatement("Software: A.B.C.D. E.F.G.H.", authors);
  expect(parsed.assignments).toEqual([]);
  expect(parsed.unresolved).toEqual(["A.B.C.D. E.F.G.H."]);
  expect(parsed.unmatched.map(({ token, candidates }) => ({ token, candidates }))).toEqual([
    { token: "A.B.C.D. E.F.G.H.", candidates: [0, 1] },
  ]);
});

it("keeps the final initials in a long comma list with their shared verb", () => {
  expect(
    pairsOf(`${"A.B., ".repeat(15_000)}C.D. E.F. contributed to software.`, [
      author("Anna", "Bell"),
      author("Carl", "Dunn"),
      author("Eva", "Fox"),
    ]),
  ).toEqual([
    [0, "software"],
    [1, "software"],
    [2, "software"],
  ]);
}, 2000);

it.each(["all authors", "all other authors", "all remaining authors", "remaining authors", "the remaining authors"])(
  "keeps existing uncredited inline scope for %s",
  (collective) => {
    expect(
      pairsOf(`A.B. worked on it and ${collective}: validation.`, [author("Anna", "Bell"), author("Carl", "Dunn")]),
    ).toEqual([
      [0, "validation"],
      [1, "validation"],
    ]);
  },
);

it.each(["(equal contribution)", "(deceased)", "[equal contribution]", "†", "(corresponding author)"])(
  "does not treat author metadata %s as predicate prose",
  (annotation) => {
    expect(pairsOf(`A.B. ${annotation} and C.D.: software.`, [author("Anna", "Bell"), author("Carl", "Dunn")])).toEqual(
      [
        [0, "software"],
        [1, "software"],
      ],
    );
  },
);

it.each(["Writing - review and editing", "Supervision"])("does not treat a BOM-separated %s list as prose", (role) => {
  expect(
    pairsOf(`${role}: A.B., N.A.-A.\uFEFF and D.E.;`, [
      author("Anna", "Bell"),
      author("Nora", "Al-Ansari"),
      author("Dana", "Evans"),
    ]),
  ).toEqual([
    [0, role === "Supervision" ? "supervision" : "writing-review-editing"],
    [1, role === "Supervision" ? "supervision" : "writing-review-editing"],
    [2, role === "Supervision" ? "supervision" : "writing-review-editing"],
  ]);
});

it.each(["all authors", "all other authors"])("keeps role-first inline collective scope for %s", (collective) => {
  expect(
    pairsOf(`Software: A.B. worked on it and ${collective}: validation.`, [
      author("Anna", "Bell"),
      author("Carl", "Dunn"),
    ]),
  ).toEqual([
    [0, "software"],
    [1, "software"],
  ]);
});

it.each([
  { text: "A.B., C.Yi. D.E. contributed to software.", expected: [0, 4, 5] },
  { text: "A.B., C.Yi. D.E.: software.", expected: [5] },
  { text: "A.B., C.Yi. DE contributed to software.", expected: [5] },
  { text: "A.B. C.Yi. D.E. contributed to software.", expected: [5] },
  { text: "Anna Bell C.Yi. , D.E. contributed to software.", expected: [5] },
  { text: "A.B., C.D. Anna Bell contributed to software.", expected: [0] },
  { text: "Anna Bell Charles Darwin, E.F. G.H. contributed to software.", expected: [0, 1, 2, 3] },
  { text: "Software: A.B., C.D.: validation.", expected: [0, 1] },
])("keeps author-list boundaries in $text", ({ text, expected }) => {
  const authors = [
    author("Anna", "Bell"),
    author("Charles", "Darwin"),
    author("Eva", "Fox"),
    author("Grace", "Hall"),
    author("Carl", "Yi"),
    author("Dana", "Evans"),
  ];
  expect(run(text, authors)).toEqual({ pairs: expected.map((i) => [i, "software"]), unresolved: [] });
});

it("does not split a role mention into a new author clause", () => {
  expect(run("Validation: A.B. worked on it and software.", [author("Anna", "Bell")])).toEqual({
    pairs: [[0, "validation"]],
    unresolved: [],
  });
});

it.each(["Q", "Ω", "𐐀", "."])("keeps group alias %s in an author-first comma list", (alias) => {
  expect(
    run(`B.C., ${alias}. E.F. wrote software.`, [
      author("Bea", "Cole"),
      { given: "", surname: "Example Collective", group: true, alias },
      author("Eva", "Fox"),
    ]),
  ).toEqual({
    pairs: [
      [0, "software"],
      [1, "software"],
      [2, "software"],
    ],
    unresolved: [],
  });
});

it.each(["王", "é"])("does not trim the Unicode prefix %s from an initials token", (prefix) => {
  for (const token of ["AB.", "A.B."]) {
    expect(run(`Software: ${prefix}${token}`, [author("Anna", "Bell")])).toEqual({ pairs: [], unresolved: [] });
  }
});

it.each(["A.D.E.F.王.王. B.C.", "A.王.王.王.王.王. B.C."])("does not resplit uncased initials in %s", (token) => {
  expect(
    run(`Software: ${token}`, [author("Anna Beth Claire Dana Eva Fran Gia", "Hall"), author("Bea", "Cole")]),
  ).toEqual({ pairs: [], unresolved: [token] });
});

it("does not skip a group alias that is a comma", () => {
  expect(
    run("B.C., Long., E.F. wrote software.", [
      author("Bea", "Cole"),
      { given: "", surname: "Long Collective", group: true, alias: "Long." },
      { given: "", surname: "Comma Collective", group: true, alias: "," },
      author("Eva", "Fox"),
    ]),
  ).toEqual({ pairs: [[3, "software"]], unresolved: [] });
});

it("keeps a named group's clause end before a spaced full stop", () => {
  expect(
    run("B.C., Example Collective . E.F. wrote software.", [
      author("Bea", "Cole"),
      { given: "", surname: "Example Collective", group: true },
      author("Eva", "Fox"),
    ]),
  ).toEqual({ pairs: [[2, "software"]], unresolved: [] });
});

it.each([
  ["(", ")"],
  ["[", "]"],
])("keeps a bracketed author's clause separate (%s%s)", (open, close) => {
  expect(
    run(`B.C., D.E.${open}E.F. wrote software.${close}`, [
      author("Bea", "Cole"),
      author("Dana", "Ellis"),
      author("Eva", "Fox"),
    ]),
  ).toEqual({ pairs: [[2, "software"]], unresolved: [] });
});
