import { describe, expect, it } from "vitest";
import { lookupDoiWork } from "../doi-lookup";
import { fromCrossrefContributors } from "../export/crossref";
import { fromCsv } from "../export/csv";
import { fromJson, toJson } from "../export/json";
import { fromJats4rXml } from "../export/xml-import";
import { importAny } from "../import";
import { createAuthor, normalizeRoster } from "../parse-authors";

const parts = { firstName: "Josiah", middleName: "Quincy Albert", surname: "Carberry Lane" };
const name = "Josiah Quincy Albert Carberry Lane";
const codemeta = JSON.stringify({
  "@type": "SoftwareSourceCode",
  author: [{ givenName: "Josiah Quincy Albert", familyName: parts.surname }],
});

const readers = {
  jats: () =>
    fromJats4rXml(
      `<article><front><article-meta><contrib-group><contrib><name><given-names>Josiah Quincy Albert</given-names><surname>Carberry Lane</surname></name></contrib></contrib-group></article-meta></front></article>`,
    ),
  crossref: () =>
    fromCrossrefContributors(
      `<contributors><person_name contributor_role="author" sequence="first"><given_name>Josiah Quincy Albert</given_name><surname>Carberry Lane</surname></person_name></contributors>`,
    ),
  csv: () => fromCsv(`Name,First name,Middle name,Surname\n${name},Josiah,Quincy Albert,Carberry Lane`),
  cff: async () =>
    (await importAny("cff-version: 1.2.0\ntitle: Example", { convertCitation: async () => codemeta })).authors,
};

describe("structured imports", () => {
  it("takes a middle initial from its first letter after punctuation", () => {
    expect(
      createAuthor("Josiah ' Ω Carberry", { firstName: "Josiah", middleName: "' Ω", surname: "Carberry" }).initials,
    ).toBe("JΩC");
  });

  it.each([
    "Name,Surname\nJosiah Quincy Carberry Lane,Carberry Lane",
    "Name,First name,Middle name,Surname\nJosiah Carberry,,,",
  ])("uses pasted-name parsing when CSV lacks a complete split: %s", (csv) => {
    expect(fromCsv(csv)[0]).toMatchObject({
      firstName: "Josiah",
      surname: csv.includes("Quincy") ? "Lane" : "Carberry",
    });
  });

  it.each(Object.entries(readers))(
    "preserves all supplied parts through %s and a roster rebuild",
    async (_format, read) => {
      const authors = await read();
      expect(authors[0]).toMatchObject(parts);
      expect(normalizeRoster(fromJson(toJson(authors)).authors)[0]).toMatchObject(parts);
    },
  );
  it.each([
    { given: "Josiah Quincy Albert", surname: "" },
    { given: "", surname: "Carberry Lane" },
  ])("preserves a partial XML name: %j", ({ given, surname }) => {
    const authors = fromJats4rXml(
      `<article><front><article-meta><contrib-group><contrib><name><given-names>${given}</given-names><surname>${surname}</surname></name></contrib></contrib-group></article-meta></front></article>`,
    );
    const expected = given
      ? { firstName: "Josiah", middleName: "Quincy Albert", surname: "" }
      : { firstName: "", middleName: "", surname };
    expect(authors[0]).toMatchObject(expected);
    expect(normalizeRoster(fromJson(toJson(authors)).authors)[0]).toMatchObject(expected);
  });
  it("keeps Crossref's parts through the DOI lookup", async () => {
    const result = await lookupDoiWork("10.5555/example", async () =>
      Response.json({ message: { author: [{ given: "Josiah Quincy Albert", family: parts.surname }] } }),
    );
    expect(result).toMatchObject({ ok: true, authors: [{ name, ...parts }] });
  });
});
