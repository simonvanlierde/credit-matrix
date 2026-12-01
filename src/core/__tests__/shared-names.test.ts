// biome-ignore-all lint/correctness/noNodejsModules: the shared conformance corpus lives on disk.
import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import Ajv from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { suffixOf } from "../export/xml";
import { readPerson } from "../export/xml-import";
import {
  createAuthor,
  fromJson,
  NAME_GIVEN_ENDS,
  NAME_PARTICLES,
  NAME_SUFFIXES,
  normalizeRoster,
  toJson,
} from "../index";
import { parseNameParts } from "../parse-authors";

const corpus = JSON.parse(
  readFileSync(new URL("../../../conformance/names/people-v4.json", import.meta.url), "utf8"),
) as {
  version: number;
  orcid_cases: { input: string; normalized: string; checksum_valid: boolean }[];
  cases: {
    id: string;
    display: string;
    matrix: { firstName: string; middleName: string; surname: string; initials: string };
    orcid?: string;
  }[];
  name_parts: { particles: string[]; suffixes: string[]; given_name_ends: string[] };
  display_splits: { display: string; csl: CslName; ambiguous?: true }[];
};

type CslName = {
  given: string;
  family: string;
  "dropping-particle"?: string;
  "non-dropping-particle"?: string;
  suffix?: string;
};

type RealName = { id: string; sample: string; given: string; family: string };

// The repository holds where each real name is, not the name: fetch_real_names.py rebuilds the names
// into this cache. CI's Check job fetches them and sets REQUIRE_REAL_NAMES; elsewhere the test skips until you do.
const realNamesCache = new URL("../../../conformance/names/.cache/real-names-v2.json", import.meta.url);
const realNames: { names: RealName[] } | undefined = existsSync(realNamesCache)
  ? JSON.parse(readFileSync(realNamesCache, "utf8"))
  : undefined;

const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../conformance/names/${name}`, import.meta.url), "utf8"));

describe("shared structured-name corpus", () => {
  it("reads the supported corpus version", () => expect(corpus.version).toBe(4));
  for (const name of ["people-v3", "people-v4", "real-names-v2"]) {
    it(`matches ${name}.schema.json`, () => {
      const validate = new Ajv({ allErrors: true }).compile(read(`${name}.schema.json`));
      expect(validate(read(`${name}.json`)), JSON.stringify(validate.errors)).toBe(true);
    });
  }
  it("publishes the particles and suffixes the parser uses", () => {
    expect(corpus.name_parts).toEqual({
      particles: [...NAME_PARTICLES],
      suffixes: [...NAME_SUFFIXES],
      given_name_ends: [...NAME_GIVEN_ENDS],
    });
  });
  for (const row of corpus.display_splits.filter((split) => !split.ambiguous)) {
    it(`splits pasted ${row.display}`, () => {
      const { firstName, middleName, surname } = parseNameParts(row.display);
      const { given, family, suffix = "" } = row.csl;
      // The parser keeps both kinds of particle in the surname, drops the dots from given names, and
      // keeps one middle name ("Li Da Wei Zhang" is Li, Da, Zhang).
      const particles = [row.csl["dropping-particle"], row.csl["non-dropping-particle"]].filter(Boolean);
      expect([[firstName, middleName].filter(Boolean).join(" "), surname]).toEqual([
        given.replace(/\./g, "").split(" ").slice(0, 2).join(" "),
        [...particles, family].join(" "),
      ]);
      expect(suffixOf(createAuthor(row.display))).toBe(suffix);
    });
  }
  it("structured JATS score preserves every real family name through import and rebuild", ({ skip }) => {
    if (!(realNames || process.env.REQUIRE_REAL_NAMES)) skip();
    expect(realNames, "run: uv run --script conformance/names/fetch_real_names.py").toBeDefined();
    const missed = (realNames?.names ?? [])
      .filter(({ given, family }) => {
        const author = readPerson({ given, surname: family }, {});
        if (!author) return true;
        const [rebuilt] = normalizeRoster(fromJson(toJson([author])).authors);
        return rebuilt?.surname !== family.normalize("NFC").replace(/\s+/g, " ").trim();
      })
      .map(({ id }) => id);
    expect(missed).toEqual([]);
  });
  it("paste-only score misses only the known real family names", ({ skip }) => {
    if (!(realNames || process.env.REQUIRE_REAL_NAMES)) skip();
    expect(realNames, "run: uv run --script conformance/names/fetch_real_names.py").toBeDefined();
    const places = read("real-names-v2.json").names.map((row: { id: string }) => row.id);
    expect(realNames?.names.map((row) => row.id)).toEqual(places);
    // The random draw, listed by id so a regression and a fix both show. README.md says why names are missed.
    const missed = (realNames?.names ?? [])
      .filter((row) => row.sample === "random" && row.given)
      .filter(({ given, family }) => parseNameParts(`${given} ${family}`).surname !== family)
      .map(({ id }) => id);
    expect(missed).toEqual([
      "PMC10038173/1",
      "PMC10504507/6",
      "PMC11086058/3",
      "PMC11087943/0",
      "PMC11254856/5",
      "PMC11375048/4",
      "PMC11402895/2",
      "PMC11862288/0",
      "PMC12437187/2",
      "PMC12603744/5",
      "PMC12608969/0",
      "PMC13153061/2",
      "PMC13153075/2",
      "PMC13470677/2",
      "PMC13471508/2",
      "PMC13471933/1",
      "PMC13479409/5",
      "PMC2687789/0",
      "PMC3317446/1",
      "PMC3523541/2",
      "PMC3927163/0",
      "PMC4247935/1",
      "PMC5109386/0",
      "PMC7475835/2",
      "PMC8624433/1",
      "PMC8891953/2",
      "PMC8970896/2",
      "PMC9672670/2",
      "PMC9672898/4",
      "PMC9679518/1",
    ]);
  });
  for (const row of corpus.orcid_cases) {
    it(`validates the checksum of ${row.input}`, () => {
      if (row.checksum_valid) {
        expect(createAuthor("Josiah Carberry", { orcid: row.input }).orcid).toBe(row.normalized);
      } else {
        expect(() => createAuthor("Josiah Carberry", { orcid: row.input })).toThrow("Invalid ORCID");
      }
    });
  }
  it("re-parses stale parts that assign the whole display to one field", () => {
    const parts = { firstName: "MarieCurie", middleName: "", surname: "" };
    const [author] = normalizeRoster([createAuthor("Marie Curie", parts)]);
    expect(author).toMatchObject({ firstName: "Marie", middleName: "", surname: "Curie", initials: "MC" });
  });
  for (const row of corpus.cases) {
    it(`preserves ${row.id} through a roster rebuild and JSON export`, () => {
      if (row.id === "nfd") expect(row.display).not.toBe(row.display.normalize("NFC"));
      const author = createAuthor(row.display, { ...row.matrix, id: row.id, orcid: row.orcid });
      const [rebuilt] = normalizeRoster(fromJson(toJson([author])).authors);
      expect(rebuilt).toMatchObject({
        ...Object.fromEntries(Object.entries(row.matrix).map(([key, value]) => [key, value.normalize("NFC")])),
        name: row.display.normalize("NFC"),
      });
    });
  }
});
