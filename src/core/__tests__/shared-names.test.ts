// biome-ignore-all lint/correctness/noNodejsModules: the shared conformance corpus lives on disk.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { suffixOf } from "../export/xml";
import { createAuthor, fromJson, NAME_PARTICLES, NAME_SUFFIXES, normalizeRoster, toJson } from "../index";
import { parseNameParts } from "../parse-authors";

const corpus = JSON.parse(
  readFileSync(new URL("../../../conformance/names/people-v2.json", import.meta.url), "utf8"),
) as {
  version: number;
  orcid_cases: { input: string; normalized: string; checksum_valid: boolean }[];
  cases: {
    id: string;
    display: string;
    matrix: { firstName: string; middleName: string; surname: string; initials: string };
    orcid?: string;
  }[];
  name_parts: { particles: string[]; suffixes: string[] };
  display_splits: { display: string; given: string; family: string; suffix: string }[];
};

const realNames = JSON.parse(
  readFileSync(new URL("../../../conformance/names/real-names-v1.json", import.meta.url), "utf8"),
) as { articles: { license: string; authors: { given: string; family: string }[] }[] };

describe("shared structured-name corpus", () => {
  it("reads the supported corpus version", () => expect(corpus.version).toBe(2));
  it("publishes the particles and suffixes the parser uses", () => {
    expect(corpus.name_parts).toEqual({ particles: [...NAME_PARTICLES], suffixes: [...NAME_SUFFIXES] });
  });
  for (const row of corpus.display_splits) {
    it(`splits ${row.display}`, () => {
      const { firstName, middleName, surname } = parseNameParts(row.display);
      expect([[firstName, middleName].filter(Boolean).join(" "), surname]).toEqual([
        row.given.replace(/\./g, ""),
        row.family,
      ]);
      expect(suffixOf(createAuthor(row.display))).toBe(row.suffix);
    });
  }
  it("misses only the known real family names", () => {
    // Listed by name, so a regression and a fix both show. README.md says why each is missed.
    const missed = realNames.articles
      .flatMap((article) => article.authors)
      .filter(({ given, family }) => parseNameParts(`${given} ${family}`).surname !== family)
      .map(({ given, family }) => `${given} | ${family}`);
    expect(missed).toEqual([
      "Leticia | Scalize de Oliveira",
      "Jacek | Sein Anand",
      "Łukasz | Sein Anand",
      "Niamh | Mc Evoy",
      "Joana | Certo Pereira",
      "Bruno | ML Rocha",
      "Olga | Cvijanović Peloza",
      "Vo Van | Thanh",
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
    for (const parts of [
      { firstName: "", middleName: "", surname: "Marie Curie" },
      { firstName: "MarieCurie", middleName: "", surname: "" },
    ]) {
      const [author] = normalizeRoster([createAuthor("Marie Curie", parts)]);
      expect(author).toMatchObject({ firstName: "Marie", middleName: "", surname: "Curie", initials: "MC" });
    }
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
