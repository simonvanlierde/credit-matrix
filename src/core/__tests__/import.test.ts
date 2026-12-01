import { describe, expect, it, vi } from "vitest";
import { MAX_AUTHORS } from "../author";
import { toCsv } from "../export/csv";
import { toMyst, toQuarto } from "../export/frontmatter";
import { toJson, UNKNOWN_TOOLCHAIN_WARNING } from "../export/json";
import { toRoCrateFragment } from "../export/ro-crate";
import { toTenzing } from "../export/tenzing";
import { toJats4rXml } from "../export/xml";
import { detectFormat, ExportOnlyError, importAny } from "../import";
import { createAuthor, normalizeRoster } from "../parse-authors";
import { encodeShareHash } from "../share-link";
import { fromSharePayload } from "../share-payload";

const roster = () => [
  createAuthor("Grace Hopper", { contributions: [{ role: "Software", score: 100 }] }),
  createAuthor("Charles Darwin", { contributions: [{ role: "Investigation", score: 66 }] }),
];

describe("export-only formats", () => {
  const exports = {
    quarto: () => toQuarto(roster()),
    myst: () => toMyst(roster()),
    "ro-crate fragment": () => JSON.stringify(toRoCrateFragment(roster()).metadata, null, 2),
  };

  it.each(Object.entries(exports))(
    "refuses the app's own %s output instead of importing its lines",
    async (_, make) => {
      await expect(importAny(make())).rejects.toBeInstanceOf(ExportOnlyError);
      await expect(importAny(make())).rejects.toThrow(/export-only/);
    },
  );

  it.each([
    ["author:"],
    ["authors:  []"],
    ["# Quarto\n# more\nauthor: []\n"],
    ['{"@context":"https://w3id.org/ro/crate/1.1/context","@graph":[]}'],
    ['{"@context" : "https://w3id.org/ro/crate/1.1/context"}'],
  ])("refuses export-only text however it is spaced: %j", async (text) => {
    await expect(importAny(text)).rejects.toBeInstanceOf(ExportOnlyError);
  });

  it("names the format, and the error class, in the refusal", async () => {
    const yaml = await importAny("author:").catch((e) => e);
    expect(yaml.name).toBe("ExportOnlyError");
    expect(yaml.message).toBe("Quarto and MyST author YAML is export-only. Import the JSON export instead.");
    const crate = await importAny('{"@context": "https://w3id.org/ro/crate/1.1/context"}').catch((e) => e);
    expect(crate.message).toBe("An RO-Crate fragment is export-only. Import the JSON export instead.");
  });

  it("does not refuse an RO-Crate context that is not the start of a JSON object", async () => {
    const text = 'see "@context": "https://w3id.org/ro/crate/1.1/context"';
    expect(await importAny(text).catch((e) => e)).not.toBeInstanceOf(ExportOnlyError);
  });

  it.each([["cff-version: 1.2.0"], ["cff-version : 1.2.0"]])(
    "reads a CITATION.cff that lists its authors before %j as CFF",
    async (version) => {
      const text = `# c\nauthors:\n  - family-names: Hopper\n    given-names: Grace\n${version}\ntitle: T\n`;
      const convertCitation = vi.fn(async () => JSON.stringify({ "@type": "SoftwareSourceCode", author: [] }));
      await importAny(text, { convertCitation }).catch(() => undefined);
      expect(convertCitation).toHaveBeenCalledWith(text.trim(), "cff");
    },
  );

  it("still refuses author YAML whose comment mentions cff-version", async () => {
    const text = "# not cff-version: 1.2.0\nauthors:\n  - name: Grace Hopper\n";
    await expect(importAny(text)).rejects.toBeInstanceOf(ExportOnlyError);
  });

  it("reads a name list whose first word only ends in authors:", async () => {
    expect((await importAny("coauthors:\nGrace Hopper")).authors.map((a) => a.name)).toContain("Grace Hopper");
  });

  it("still reads a name list that mentions an author key", async () => {
    expect((await importAny("Author: Grace Hopper")).authors).toHaveLength(1);
  });
});

describe("detectFormat", () => {
  it("treats a cut-off JSON export as JSON, so importing it fails instead of reading lines as names", async () => {
    const broken = '{"version": 1,\n "authors": [ {"name": "Ada Lovelace",\n "contributions": [ }';
    for (const text of [broken, '[{"name": "Ada Lovelace",\n{"name": "Alan Turing"']) {
      expect(detectFormat(text)).toBe("json");
      await expect(importAny(text)).rejects.toThrow();
    }
  });

  it("reads a comma list of names containing 'name' as names, not CSV", () => {
    expect(detectFormat("Anne Namer, Charles Darwin")).toBe("names");
  });

  it("reads text with CRediT's own wording as a statement, and importAny refuses it", async () => {
    const text = "MG: Writing, conceptualization. EM and FG: software.";
    expect(detectFormat(text)).toBe("statement");
    // "Software" alone also turns up in name lists and ICMJE prose.
    expect(detectFormat("Software Hopper, Grace Doe")).toBe("names");
    await expect(importAny(text)).rejects.toThrow(/parseStatement/);
  });

  it.each([
    "Conceptualization, A.B. and C.D.; Methodology, A.B.",
    "Conceptualization: Grace Hopper, Ada Lovelace",
    "A.B. - conceptualization\nC.D. - writing - original draft",
    "A.B. did the conceptualization and wrote the original draft.",
  ])("reads an assignment of CRediT roles as a statement: %s", (text) => {
    expect(detectFormat(text)).toBe("statement");
  });

  it.each([
    "Grace Hopper (Visualization Lab), Ada Lovelace",
    "Grace Hopper, Data Curation Unit\nAda Lovelace",
    "Prof. Grace Hopper, Prof. Ada Lovelace",
    "A. L. Lovelace, C. D. Darwin",
    "Jan van der Berg, Ana da Silva",
  ])("keeps a name list that merely mentions a role word as names: %s", (text) => {
    expect(detectFormat(text)).toBe("names");
  });

  it.each([
    "A.B. conceived the study. C.D. wrote the paper and analysed the data.",
    "A.L. wrote the analysis code.",
    "A. L. designed the experiments.",
    "All authors contributed to the study design.",
    "The authors wrote the manuscript together",
  ])("sends prose about what authors did to the statement path: %s", (text) => {
    expect(detectFormat(text)).toBe("statement");
  });

  it("reads text with a Name header cell as CSV", () => {
    expect(detectFormat("Name,ORCID\nGrace Hopper,")).toBe("csv");
    expect(detectFormat('"name" , Conceptualization\nGrace Hopper,100')).toBe("csv");
    expect(detectFormat("\uFEFFName,Conceptualization\nGrace Hopper,100")).toBe("csv");
  });

  it("reads a tenzing header as tenzing, whatever the separator", () => {
    expect(detectFormat("Author/Acknowledgee,Firstname,Surname\nAuthor,Grace,Hopper")).toBe("tenzing");
    expect(detectFormat("Author/Acknowledgee;Firstname;Surname\nAuthor;Grace;Hopper")).toBe("tenzing");
  });

  it("reads a tab- or semicolon-separated sheet with a Name header as CSV", () => {
    expect(detectFormat("Name\tSoftware\nGrace Hopper\t100")).toBe("csv");
    expect(detectFormat("Name;Software\nGrace Hopper;100")).toBe("csv");
  });

  it("tells JSON, XML, links and nothing apart", () => {
    expect(detectFormat('{"version":1}')).toBe("json");
    expect(detectFormat("[not json, Name")).toBe("csv");
    expect(detectFormat("  <article/>")).toBe("xml");
    expect(detectFormat("https://credit.duinlab.nl/#s=abc")).toBe("link");
    expect(detectFormat(" #s=jc67_-Ab \n")).toBe("link");
    expect(detectFormat(" \n ")).toBe("unknown");
  });

  it("reads CITATION.cff only from a line of its own", () => {
    expect(detectFormat("cff-version : 1.2.0\ntitle: x")).toBe("cff");
    expect(detectFormat("title: x\ncff-version: 1.2.0")).toBe("cff");
    expect(detectFormat("my-cff-version: 1.2.0")).not.toBe("cff");
  });

  it("reads a cut-off JSON array, however it is spaced, as JSON", () => {
    expect(detectFormat('[\n  {"name": "Ada"')).toBe("json");
    expect(detectFormat('[ "Ada", ')).toBe("json");
    expect(detectFormat("[not json, {x")).not.toBe("json");
  });

  it("reads a link only when the text is the link, over http too", () => {
    expect(detectFormat("http://localhost:3000/#s=abc")).toBe("link");
    expect(detectFormat("Grace Hopper, see https://example.org/#s=abc")).toBe("names");
    expect(detectFormat("Grace Hopper #s=abc")).toBe("names");
    expect(detectFormat("#s=abc and Charles Darwin")).toBe("names");
  });

  it("reads JSON only when it is an object or an array", () => {
    expect(detectFormat("2024")).toBe("names");
    expect(detectFormat('"Grace Hopper"')).toBe("names");
    expect(detectFormat("[]")).toBe("json");
  });
});

describe("importAny", () => {
  const names = (authors: { name: string }[]) => authors.map((a) => a.name);

  it("hands the Crossref reader the XML parser", async () => {
    const xml =
      '<contributors><person_name contributor_role="author" sequence="first"><given_name>Ana</given_name><surname>Lima</surname></person_name></contributors>';
    const parseFromString = vi.fn((text: string, type: "application/xml") =>
      new DOMParser().parseFromString(text, type),
    );
    const imported = await importAny(xml, { parser: { parseFromString } });
    expect(imported.format).toBe("crossref");
    expect(parseFromString).toHaveBeenCalled();
    expect(names(imported.authors)).toEqual(["Ana Lima"]);
  });

  it.each([
    ["json", toJson(roster())],
    ["csv", toCsv(roster())],
    ["xml", toJats4rXml(roster())],
    ["names", "Grace Hopper\nCharles Darwin"],
    ["tenzing", "Author/Acknowledgee,Firstname,Surname\nAuthor,Grace,Hopper\nAuthor,Charles,Darwin"],
  ])("reads %s", async (format, text) => {
    const imported = await importAny(text);
    expect(imported.format).toBe(format);
    expect(names(imported.authors)).toEqual(["Grace Hopper", "Charles Darwin"]);
  });

  it("hands the XML parser the text without the blank lines before it", async () => {
    // A browser's DOMParser refuses anything before an XML declaration.
    const xml = toJats4rXml(roster());
    const seen: string[] = [];
    const parser = {
      parseFromString(text: string, type: "application/xml") {
        seen.push(text);
        return new DOMParser().parseFromString(text, type);
      },
    };
    const imported = await importAny(`\n  ${xml}\n`, { parser });
    expect(seen).toEqual([xml]);
    expect(names(imported.authors)).toEqual(["Grace Hopper", "Charles Darwin"]);
  });

  it("reads a bare share hash", async () => {
    const imported = await importAny(await encodeShareHash({ authors: roster() }));
    expect(imported.format).toBe("link");
    expect(names(imported.authors)).toEqual(["Grace Hopper", "Charles Darwin"]);
  });

  it("reads a semicolon CSV", async () => {
    const imported = await importAny("Name;Software\nGrace Hopper;100\nCharles Darwin;66");
    expect(imported.format).toBe("csv");
    expect(imported.authors[1]?.contributions.find((c) => c.role === "Software")?.score).toBe(66);
  });

  it("gives the same contributor for decomposed and precomposed names", async () => {
    const nfd = await importAny("José Gálvez");
    const nfc = await importAny("José Gálvez");
    const strip = ({ id: _, ...rest }: { id: string }) => rest;
    expect(nfd.authors.map(strip)).toEqual(nfc.authors.map(strip));
    expect(nfd.authors[0]?.name).toBe("José Gálvez");
  });

  it("reads a share link with its title", async () => {
    const link = await encodeShareHash({ authors: roster(), title: "Eel cognition" }, "https://example.org/");
    const imported = await importAny(link);
    expect(imported).toMatchObject({ format: "link", title: "Eel cognition" });
    expect(names(imported.authors)).toEqual(["Grace Hopper", "Charles Darwin"]);
  });

  it("warns about a link's unknown writing tool, as JSON does", async () => {
    const link = await encodeShareHash({ authors: roster(), toolchain: "foo" as never }, "https://example.org/");
    const imported = await importAny(link);
    expect(imported.warnings).toEqual([UNKNOWN_TOOLCHAIN_WARNING]);
    expect(imported).not.toHaveProperty("toolchain");
    expect(names(imported.authors)).toEqual(["Grace Hopper", "Charles Darwin"]);
  });

  it("throws on a broken link and on empty text", async () => {
    await expect(importAny("https://example.org/#s=nope")).rejects.toThrow(/share link/);
    await expect(importAny("  ")).rejects.toThrow(/Nothing to import/);
  });
});

describe("normalizeRoster", () => {
  it("gives duplicate and unshareable ids fresh ones and keeps the rest", () => {
    const [grace, charles] = roster();
    if (!(grace && charles)) throw new Error("expected two authors");
    const result = normalizeRoster([grace, { ...charles, id: grace.id }, { ...charles, id: "has spaces" }]);
    expect(result[0]?.id).toBe(grace.id);
    expect(new Set(result.map((a) => a.id)).size).toBe(3);
    expect(result.every((a) => /^[\w-]{1,64}$/.test(a.id))).toBe(true);
  });

  it.each(["constructor", "toString", "__proto__"])("replaces the id %s, which plain objects already hold", (id) => {
    const [grace] = roster();
    if (!grace) throw new Error("expected an author");
    expect(normalizeRoster([{ ...grace, id }])[0]?.id).not.toBe(id);
    expect(() => fromSharePayload(JSON.stringify({ v: 2, a: [{ i: id, n: "Grace Hopper", s: [] }] }))).toThrow();
  });

  it("deduplicates initials and keeps a structured particle surname", () => {
    const anne = createAuthor("Anne van der Berg", { firstName: "Anne", middleName: "", surname: "van der Berg" });
    const result = normalizeRoster([anne, createAuthor("Anna Vogel")]);
    expect(result[0]?.surname).toBe("van der Berg");
    expect(new Set(result.map((a) => a.initials)).size).toBe(2);
  });

  it.each([
    ["empty", { firstName: "", middleName: "", surname: "" }],
    ["stale", { firstName: "Jan", middleName: "", surname: "Smit" }],
    ["partial-word", { firstName: "Ja", middleName: "", surname: "th" }],
  ])("re-parses %s name parts instead of keeping them", (_, parts) => {
    const [grace] = roster();
    if (!grace) throw new Error("expected an author");
    expect(normalizeRoster([{ ...grace, ...parts }])[0]).toMatchObject({
      firstName: "Grace",
      surname: "Hopper",
      initials: "GH",
    });
  });

  it("returns an unchanged row as the same object", () => {
    const [grace, charles] = normalizeRoster(roster());
    if (!(grace && charles)) throw new Error("expected two authors");
    const [sameGrace, renamedCharles] = normalizeRoster([grace, { ...charles, name: "Dorothy Hodgkin" }]);
    expect(sameGrace).toBe(grace);
    expect(renamedCharles).toMatchObject({ name: "Dorothy Hodgkin", surname: "Hodgkin" });
  });

  it("refuses more than MAX_AUTHORS rows, and takes exactly that many", () => {
    const many = Array.from({ length: MAX_AUTHORS + 1 }, (_, i) => createAuthor(`Person ${i} Name`));
    expect(() => normalizeRoster(many)).toThrow(/at most/);
    expect(normalizeRoster(many.slice(1))).toHaveLength(MAX_AUTHORS);
  });

  it("keeps a structured double surname the name alone would split", () => {
    const maria = createAuthor("María García López", { firstName: "María", middleName: "", surname: "García López" });
    const [kept] = normalizeRoster([maria]);
    expect(kept).toBe(maria);
    expect(kept).toMatchObject({ middleName: "", surname: "García López" });
  });

  it.each([
    ["a first name the name does not open with", { name: "Ana García López" }, "López"],
    ["a middle name that is not next", { name: "María Luisa García López", middleName: "Elena" }, "López"],
    ["more parts than the name has", { name: "García López" }, "López"],
    ["no surname and a word left over", { name: "María García", surname: "" }, "García"],
  ])("drops stored parts with %s", (_, change, surname) => {
    const maria = createAuthor("María García López", { firstName: "María", middleName: "", surname: "García López" });
    expect(normalizeRoster([{ ...maria, ...change }])[0]?.surname).toBe(surname);
  });

  it("keeps stored parts without a surname when they are the whole name", () => {
    const madonna = createAuthor("Madonna Louise", { firstName: "Madonna", middleName: "Louise", surname: "" });
    expect(normalizeRoster([madonna])[0]).toMatchObject({ firstName: "Madonna", middleName: "Louise", surname: "" });
  });

  it("rebuilds a row whose contributions are out of order or that has a stray field", () => {
    const [grace] = normalizeRoster(roster());
    if (!grace) throw new Error("expected an author");
    const [first, second, ...rest] = grace.contributions;
    if (!(first && second)) throw new Error("expected contributions");
    const swapped = { ...grace, contributions: [second, first, ...rest] };
    const [rebuilt] = normalizeRoster([swapped]);
    expect(rebuilt).not.toBe(swapped);
    expect(rebuilt?.contributions.map((c) => c.role)).toEqual(grace.contributions.map((c) => c.role));

    const stray = { ...grace, legacy: true } as unknown as typeof grace;
    expect(normalizeRoster([stray])[0]).not.toHaveProperty("legacy");
  });
});

it("reads only one name past the cap from a long list, which every caller then refuses", async () => {
  const names = Array.from({ length: 50_000 }, (_, i) => `Ada Lovelace ${i}`).join("\n");
  const { format, authors } = await importAny(names);
  expect(format).toBe("names");
  expect(authors).toHaveLength(MAX_AUTHORS + 1);
  expect(authors.at(-1)?.name).toBe(`Ada Lovelace ${MAX_AUTHORS}`);
});

it("reads a CSV, tenzing sheet or CodeMeta file only one person past the cap", async () => {
  const people = Array.from({ length: 1_000 }, (_, i) => createAuthor(`Ada Lovelace ${i}`));
  const codemeta = (field: string, extra = {}) =>
    JSON.stringify({ "@type": "SoftwareSourceCode", [field]: people.map((p) => ({ name: p.name })), ...extra });
  for (const text of [toCsv(people), toTenzing(people), codemeta("author"), codemeta("contributor")]) {
    const { authors } = await importAny(text);
    expect(authors).toHaveLength(MAX_AUTHORS + 1);
  }
  // Contributors already listed as authors do not count toward the contributors' cap.
  const { authors } = await importAny(codemeta("contributor", { author: [{ name: people[0]?.name }] }));
  expect(authors).toHaveLength(MAX_AUTHORS + 2);
});

it("keeps the initials of a short name list unique", async () => {
  const { authors } = await importAny("Ada Lovelace\nAntoine Lavoisier");
  expect(authors.map((a) => a.initials)).toEqual(["AL", "ALa"]);
});
