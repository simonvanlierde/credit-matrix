import { describe, expect, it } from "vitest";
import type { Contributor } from "../author";
import { MAX_AUTHOR_NAME_LENGTH, MAX_AUTHORS } from "../author";
import {
  buildInitials,
  cleanNamePart,
  createAuthor,
  deduplicateAuthorInitials,
  isSuffix,
  NAME_CREDENTIALS,
  NAME_GIVEN_ENDS,
  NAME_TITLES,
  nameWords,
  normalizeRoster,
  parseAuthorText,
  parseNameParts,
  splitCommaSuffix,
  splitNameList,
} from "../parse-authors";

describe("parseNameParts", () => {
  it("keeps all name tokens when extra commas do not form one inverted name", () => {
    expect(parseNameParts("Carberry, Josiah, Curie")).toEqual({
      firstName: "Carberry",
      middleName: "Josiah",
      surname: "Curie",
    });
  });

  it("parses a three-part name", () => {
    expect(parseNameParts("Grace B Hopper")).toEqual({
      firstName: "Grace",
      middleName: "B",
      surname: "Hopper",
    });
  });

  it("keeps a generational suffix out of the surname", () => {
    expect(parseNameParts("Martin Luther King Jr.")).toEqual({
      firstName: "Martin",
      middleName: "Luther",
      surname: "King",
    });
    expect(parseNameParts("Charles Darwin III")).toEqual({ firstName: "Charles", middleName: "", surname: "Darwin" });
    expect(parseNameParts("Ann Jr")).toEqual({ firstName: "Ann", middleName: "", surname: "Jr" });
    expect(parseNameParts("José da Silva Júnior").surname).toBe("da Silva");
    expect(parseNameParts("Paulo Campos Junior").surname).toBe("Campos");
  });

  it.each([
    ["King Jr., Martin", { firstName: "Martin", middleName: "", surname: "King" }],
    ["Smith Jr., John", { firstName: "John", middleName: "", surname: "Smith" }],
    ["King, Martin Luther, Jr.", { firstName: "Martin", middleName: "Luther", surname: "King" }],
  ])("keeps the suffix of the inverted name %s out of the surname", (name, parts) => {
    expect(parseNameParts(name)).toEqual(parts);
    expect(createAuthor(name)).toMatchObject({ name, ...parts });
  });

  it("reads a name with a comma before its suffix the usual way", () => {
    expect(parseNameParts("Martin Luther King, Jr.")).toEqual({
      firstName: "Martin",
      middleName: "Luther",
      surname: "King",
    });
  });

  it("re-parses an inverted name with a suffix rather than keep parts read front to back", () => {
    const old = createAuthor("King Jr., Martin", { firstName: "King", middleName: "Jr", surname: "Martin" });
    expect(normalizeRoster([old])[0]).toMatchObject({ firstName: "Martin", middleName: "", surname: "King" });
  });

  it("reads a suffix only from a whole word", () => {
    expect(parseNameParts("Priya Raman Srinivasan").surname).toBe("Srinivasan");
    expect(parseNameParts("Hiro Kenta Fujii").surname).toBe("Fujii");
  });

  it("keeps the middle dots, joiners and ZWNJ of a name", () => {
    expect(cleanNamePart("ジョン・スミス")).toBe("ジョン・スミス");
    expect(cleanNamePart("Gal·la")).toBe("Gal·la");
    expect(cleanNamePart("می\u200Cخواهم\u200D")).toBe("می\u200Cخواهم\u200D");
  });

  it("parses a two-part name (no middle)", () => {
    expect(parseNameParts("Charles Darwin")).toEqual({
      firstName: "Charles",
      middleName: "",
      surname: "Darwin",
    });
  });

  it("keeps Unicode letters, apostrophes and hyphens; drops other punctuation", () => {
    // spell-checker: ignore Séan García
    expect(parseNameParts("José García")).toEqual({
      firstName: "José",
      middleName: "",
      surname: "García",
    });
    expect(parseNameParts("Marie Skłodowska‐Curie").surname).toBe("Skłodowska‐Curie");
    expect(parseNameParts("Marie Skłodowska‑Curie").surname).toBe("Skłodowska‑Curie");
    expect(parseNameParts("Mary-Jane Watson")).toEqual({
      firstName: "Mary-Jane",
      middleName: "",
      surname: "Watson",
    });
    // Surname-first notation is normalized, and the apostrophe survives.
    expect(parseNameParts("O'Brien, Séan")).toEqual({ firstName: "Séan", middleName: "", surname: "O'Brien" });
  });

  it("parses surname-first notation into canonical name fields", () => {
    expect(parseNameParts("Curie, Marie")).toEqual({
      firstName: "Marie",
      middleName: "",
      surname: "Curie",
    });
    expect(parseNameParts("van der Berg, Anne")).toEqual({
      firstName: "Anne",
      middleName: "",
      surname: "van der Berg",
    });
  });

  it("keeps particles with the surname, in any case, as the comma form does", () => {
    const parts = { firstName: "Anne", middleName: "", surname: "van der Berg" };
    expect(parseNameParts("Anne van der Berg")).toEqual(parts);
    expect(parseNameParts("van der Berg, Anne")).toEqual(parts);
    expect(parseNameParts("Maria Luisa de la Cruz")).toEqual({
      firstName: "Maria",
      middleName: "Luisa",
      surname: "de la Cruz",
    });
    expect(parseNameParts("Anne Van der Berg").surname).toBe("Van der Berg");
    expect(parseNameParts("Anne DE LA CRUZ").surname).toBe("DE LA CRUZ");
    expect(parseNameParts("Jacobus van’t Hoff").surname).toBe("van’t Hoff");
    expect(parseNameParts("João dos Santos").surname).toBe("dos Santos");
    expect(parseNameParts("Ahmad bin Ali").surname).toBe("bin Ali");
    // The first name is never a particle, and "y" joins two surnames rather than leading one.
    expect(parseNameParts("van Berg").firstName).toBe("van");
    expect(parseNameParts("José Ortega y Gasset").surname).toBe("Gasset");
  });

  it("starts a compound surname at a particle two words before the end", () => {
    expect(parseNameParts("Ana Paula de Sousa Santos")).toEqual({
      firstName: "Ana",
      middleName: "Paula",
      surname: "de Sousa Santos",
    });
    expect(parseNameParts("Lucía de la Cruz Pérez").surname).toBe("de la Cruz Pérez");
    expect(parseNameParts("José da Silva Pires Júnior").surname).toBe("da Silva Pires");
    // A devotional given name ends at its particle's next word, any accent or case.
    expect(parseNameParts("Maria de Fátima Silva")).toEqual({ firstName: "Maria", middleName: "de", surname: "Silva" });
    expect(parseNameParts("Maria das Gracas Cardoso").surname).toBe("Cardoso");
    expect(parseNameParts("María de los Ángeles Pérez").surname).toBe("Pérez");
    // An initial is not a surname word, though one before the particle is fine.
    expect(parseNameParts("Ana de J. Silva").surname).toBe("Silva");
    expect(parseNameParts("Ana M. de Sousa Santos").surname).toBe("de Sousa Santos");
    // The first word never starts a surname.
    expect(parseNameParts("de Sousa Santos").surname).toBe("Santos");
  });

  it.each(NAME_GIVEN_ENDS)("keeps the devotional given name Maria de %s whole", (end) => {
    const name = `Maria de ${end[0]?.toUpperCase()}${end.slice(1)} Silva`;
    expect(parseNameParts(name).surname).toBe("Silva");
  });

  it("keeps devotional given names that start with a particle", () => {
    expect(parseNameParts("Maria da Graça Lima").surname).toBe("Lima");
    expect(parseNameParts("Juan de Dios Romero").surname).toBe("Romero");
  });

  it("pairs inverted names before reading Junior as a suffix", () => {
    expect(splitNameList("Santos, Junior, Silva, Ana")).toEqual(["Santos, Junior", "Silva, Ana"]);
    expect(parseAuthorText("Santos, Junior, Silva, Ana")).toHaveLength(2);
    expect(splitNameList("King, Martin Luther, Jr.")).toEqual(["King, Martin Luther, Jr."]);
    expect(splitNameList("Martin Luther King, Jr.")).toEqual(["Martin Luther King, Jr."]);
    // A suffix chunk with no name before it stays on its own.
    expect(splitNameList("Jr., Ada Lovelace, Grace Hopper")).toEqual(["Jr.", "Ada Lovelace", "Grace Hopper"]);
  });

  it("treats a single-token name as a first name with empty surname", () => {
    expect(parseNameParts("Madonna")).toEqual({
      firstName: "Madonna",
      middleName: "",
      surname: "",
    });
  });
});

describe("titles and credentials", () => {
  const ada = { firstName: "Ada", middleName: "", surname: "Lovelace" };
  it.each([
    ["Ada Lovelace M.D.", ada],
    ["Ada Lovelace M.D.   ", ada],
    ["Ada Lovelace Ph.D.", ada],
    ["Ada Lovelace PhD", ada],
    ["Ada Lovelace, M.D.", ada],
    ["Ada Lovelace, MD", ada],
    ["Ada Lovelace, M.D., Ph.D.", ada],
    ["Ada Lovelace M.Sc.", ada],
    ["Ada Lovelace MSc", ada],
    ["Ada Lovelace, B.A.", ada],
    ["Ada Lovelace, DPhil", ada],
    ["Ada Lovelace MD, PhD", ada],
    ["de Lovelace, MD", { firstName: "MD", middleName: "", surname: "de Lovelace" }],
    ["Lovelace, Ada, M.D.", ada],
    // An inverted name needs a comma before a credential: "M.S." here may be initials.
    ["Lovelace, Ada M.D.", { ...ada, middleName: "M" }],
    ["Curie, Marie M.S.", { firstName: "Marie", middleName: "M", surname: "Curie" }],
    ["Lovelace, A. M.A.", { firstName: "A", middleName: "M", surname: "Lovelace" }],
    ["Dr. Ada Lovelace", ada],
    ["Dr Ada Lovelace", ada],
    ["Prof. Dr. Ada Lovelace, Ph.D.", ada],
    ["Ada B. Lovelace, MPH", { ...ada, middleName: "B" }],
    ["Lovelace, A., Ph.D.", { ...ada, firstName: "A" }],
    ["Martin Luther King, Jr., Ph.D.", { firstName: "Martin", middleName: "Luther", surname: "King" }],
    ["Martin King Jr. M.D.", { firstName: "Martin", middleName: "", surname: "King" }],
    ["King, Martin, Jr., M.D.", { firstName: "Martin", middleName: "", surname: "King" }],
    // Two words stay a name: initials, a surname or a title with one name.
    ["Lovelace, M.D.", { firstName: "M", middleName: "D", surname: "Lovelace" }],
    ["Jun Ma", { firstName: "Jun", middleName: "", surname: "Ma" }],
    ["Lovelace MD", { firstName: "Lovelace", middleName: "", surname: "MD" }],
    ["Dr. Lovelace", { firstName: "Dr", middleName: "", surname: "Lovelace" }],
    ["Dr. de Lovelace", { firstName: "Dr", middleName: "", surname: "de Lovelace" }],
    ["DR Ada Lovelace", { firstName: "DR", middleName: "Ada", surname: "Lovelace" }],
    ["DR. Ada Lovelace", ada],
    // Capitals with no comma may be initials.
    ["Ada Lovelace MD", { firstName: "Ada", middleName: "Lovelace", surname: "MD" }],
  ])("reads %s without its title or credential", (name, parts) => {
    expect(parseNameParts(name)).toEqual(parts);
    expect(splitNameList(`${name}; Grace Hopper`)).toEqual([name.trim(), "Grace Hopper"]);
  });

  it.each([
    ["Li Wei, Ma, Chen Jing", ["Li Wei", "Ma", "Chen Jing"]],
    ["Li Wei, Ba, Chen Jing", ["Li Wei", "Ba", "Chen Jing"]],
    ["Ada Lovelace, Ms, Grace Hopper", ["Ada Lovelace", "Ms", "Grace Hopper"]],
    ["Ada Lovelace, MD, Grace Hopper", ["Ada Lovelace, MD", "Grace Hopper"]],
    ["Ada Lovelace, PhD, Grace Hopper", ["Ada Lovelace, PhD", "Grace Hopper"]],
  ])("reads a capitalised word in %s as a name, not a credential", (list, names) => {
    expect(splitNameList(list)).toEqual(names);
  });

  it("keeps a capitalised word after a comma in one name", () => {
    expect(parseNameParts("Ada Lovelace, Ma")).toEqual({ firstName: "Ada", middleName: "Lovelace", surname: "Ma" });
  });

  it.each(NAME_CREDENTIALS)("drops the credential %s after a comma", (credential) => {
    expect(parseNameParts(`Ada Lovelace, ${credential.toUpperCase()}`)).toEqual(ada);
  });

  it.each(NAME_TITLES)("drops the title %s before a name", (title) => {
    expect(parseNameParts(`${title[0]?.toUpperCase()}${title.slice(1)}. Ada Lovelace`)).toEqual(ada);
  });

  it.each([
    ["PhD", { firstName: "PhD", middleName: "", surname: "" }],
    ["Dr.", { firstName: "Dr", middleName: "", surname: "" }],
    // A name with neither comes back as written.
    ["van  der Maas, Anne", { firstName: "Anne", middleName: "", surname: "van  der Maas" }],
    // The credential pass reads the words, so their spacing goes.
    ["van  der Maas, Anne, M.D.", { firstName: "Anne", middleName: "", surname: "van der Maas" }],
    ["van der Waals, Johannes M.D.", { firstName: "Johannes", middleName: "M", surname: "van der Waals" }],
  ])("reads %s whole", (name, parts) => {
    expect(parseNameParts(name)).toEqual(parts);
  });

  it("keeps a credential after a comma with the name in a list", () => {
    expect(splitNameList("Ada Lovelace, MD, Grace Hopper, Ph.D.")).toEqual(["Ada Lovelace, MD", "Grace Hopper, Ph.D."]);
    expect(splitNameList("King, Martin, Jr., M.D.")).toEqual(["King, Martin, Jr., M.D."]);
    expect(splitNameList("King, Martin, Jr., MD")).toEqual(["King, Martin, Jr., MD"]);
    expect(parseAuthorText("Lovelace, Ada, M.D.\nHopper, Grace").map((a) => a.initials)).toEqual(["AL", "GH"]);
  });
});

describe("parseNameParts particles", () => {
  it.each([
    "van",
    "von",
    "de",
    "del",
    "della",
    "di",
    "da",
    "du",
    "le",
    "la",
    "den",
    "der",
    "ten",
    "ter",
    "dos",
    "das",
    "do",
    "los",
    "las",
    "degli",
    "dei",
    "dalla",
    "dal",
    "zu",
    "zur",
    "af",
    "bin",
    "ibn",
    "el",
    "al",
    "van't",
  ])("keeps %s with the surname", (particle) => {
    expect(parseNameParts(`Anna ${particle} Berg`)).toEqual({
      firstName: "Anna",
      middleName: "",
      surname: `${particle} Berg`,
    });
  });

  it("never pulls the first name into the surname", () => {
    expect(parseNameParts("van Berg")).toEqual({ firstName: "van", middleName: "", surname: "Berg" });
  });
});

describe("createAuthor", () => {
  it("uses the name parts it is given over the ones it would parse", () => {
    expect(
      createAuthor("Anne Marie Curie", { firstName: "Annie", middleName: "", surname: "Marie Curie" }),
    ).toMatchObject({ firstName: "Annie", middleName: "", surname: "Marie Curie" });
  });

  it("takes a name of exactly the maximum length", () => {
    const name = `Grace ${"a".repeat(MAX_AUTHOR_NAME_LENGTH - 6)}`;
    expect(createAuthor(name).name).toHaveLength(MAX_AUTHOR_NAME_LENGTH);
    expect(() => createAuthor(`${name}a`)).toThrow(/characters or fewer/);
  });

  it("writes initials in upper case for a name typed in lower case", () => {
    expect(createAuthor("grace anne hopper").initials).toBe("GAH");
  });

  it.each([
    ["さくら", "さくら"],
    ["サクラ", "サクラ"],
    ["김민준", "김민준"],
    ["王 小明", "王小"],
    ["A王", "A"],
  ])("labels %s as %s", (name, initials) => {
    expect(createAuthor(name).initials).toBe(initials);
  });

  it("throws when the name contains no letters", () => {
    expect(() => createAuthor("123")).toThrow(/at least one letter/);
    expect(() => createAuthor("!!!")).toThrow(/at least one letter/);
  });

  it("rejects a malformed ORCID but accepts bare and URL forms", () => {
    expect(() => createAuthor("Grace Hopper", { orcid: "not-an-orcid" })).toThrow(/ORCID/);
    expect(createAuthor("Grace Hopper", { orcid: "0000-0002-1825-0097" }).orcid).toBe("0000-0002-1825-0097");
    expect(createAuthor("Grace Hopper", { orcid: "https://orcid.org/0000-0002-1825-0097" }).orcid).toBe(
      "0000-0002-1825-0097",
    );
  });

  it("labels an unspaced CJK name by the whole name", () => {
    // Han, kana and Hangul names are written without spaces, so the first
    // character is the family name alone, not an initial.
    expect(createAuthor("王小明").initials).toBe("王小明");
    expect(createAuthor("ヤマダタロー").initials).toBe("ヤマダタロー");
    expect(createAuthor("김민준").initials).toBe("김민준");
    expect(parseAuthorText("王小明\n王大明").map((a) => a.initials)).toEqual(["王小明", "王大明"]);
  });

  it("never builds initials from punctuation", () => {
    // A row still named by its ORCID (lookup failed) keeps the iD as its label.
    expect(createAuthor("0000-0002-1825-0097").initials).toBe("0000-0002-1825-0097");
    expect(createAuthor("0000-0002-1694-233X").initials).toBe("0000-0002-1694-233X");
    expect(createAuthor("https://orcid.org/0000-0002-1825-0097").initials).toBe("0000-0002-1825-0097");
    expect(createAuthor("Grace - Hopper").initials).toBe("GH");
  });

  it("takes the surname initial from its first word that is not a particle", () => {
    expect(createAuthor("Anne van der Berg").initials).toBe("AB");
    expect(createAuthor("van der Berg, Anne").initials).toBe("AB");
    expect(createAuthor("Leonardo da Vinci").initials).toBe("LV");
    expect(createAuthor("Jean-Luc de la Fontaine").initials).toBe("JF");
    expect(
      createAuthor("Anne van der Berg", { firstName: "Anne", middleName: "", surname: "van der Berg" }).initials,
    ).toBe("AB");
    // Telling two apart continues from that word, not from the particle.
    expect(parseAuthorText("Anne Bakker\nAnne van der Berg").map((a) => a.initials)).toEqual(["AB", "ABe"]);
  });

  it("keeps one character per name part when upper case would add one", () => {
    // "ß".toUpperCase() is "SS".
    expect(createAuthor("ßtefan Weiß").initials).toBe("ßW");
  });

  it("stores names in one Unicode form", () => {
    const nfd = createAuthor("Zoë Müller", { firstName: "Zoë" });
    expect(nfd.name).toBe("Zoë Müller");
    expect(nfd.firstName).toBe("Zoë");
    expect(nfd.initials).toBe("ZM");
  });

  it("turns control characters in a name into a space", () => {
    const author = createAuthor("Ann\u0001Lee\t", { surname: "Lee\u0000" });
    expect(author.name).toBe("Ann Lee");
    expect(author.surname).toBe("Lee");
  });

  it("cleans a long run of spaces in linear time, then applies the length cap", () => {
    const started = performance.now();
    expect(() => createAuthor(`a${" ".repeat(1_000_000)}b`)).toThrow(/characters or fewer/);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("deduplicateAuthorInitials", () => {
  it("does not mutate the input authors", () => {
    const original = [createAuthor("Alice Brown"), createAuthor("Amy Burke")];
    const beforeInitials = original.map((a) => a.initials);

    const deduped = deduplicateAuthorInitials(original);

    expect(original.map((a) => a.initials)).toEqual(beforeInitials);
    expect(deduped[0]).not.toBe(original[0]);
    expect(deduped[1]?.initials).not.toBe(deduped[0]?.initials);
  });

  it("takes only letters from the surname to tell initials apart", () => {
    expect(parseAuthorText("Dan O'Brien\nDora O'Brien\nDave O'Brien").map((a) => a.initials)).toEqual([
      "DO",
      "DOb",
      "DOr",
    ]);
    expect(parseAuthorText("Ann Al-Bayati\nAmy Al-Bayati").map((a) => a.initials)).toEqual(["AA", "AAl"]);
  });

  it("still assigns unique initials when the surname runs out of letters", () => {
    // "Jo Li" → JL, then JLi (the surname's 2nd letter), and then the surname is
    // spent, so the disambiguator falls back to a counter suffix.
    const initials = parseAuthorText("Jo Li\nJo Li\nJo Li").map((a) => a.initials);
    expect(new Set(initials).size).toBe(3);
    expect(initials.slice(0, 2)).toEqual(["JL", "JLi"]);
  });

  it("counts on from 2 once the surname has no letters left", () => {
    expect(parseAuthorText("Jo Li\nJo Li\nJo Li\nJo Li").map((a) => a.initials)).toEqual(["JL", "JLi", "JL2", "JL3"]);
  });

  it("deduplicates supplementary-plane initials without corrupting Unicode", () => {
    const initials = parseAuthorText("A 𐐀x\nA 𐐀y").map((author) => author.initials);

    expect(initials).toEqual(["A𐐀", "A𐐀y"]);
    expect(initials.every((value) => value.isWellFormed())).toBe(true);
  });

  it("terminates when the counter suffix collides with an existing label", () => {
    // An imported label can already occupy the counter fallback's next value.
    const authors = [{ ...createAuthor("Josiah Carberry"), initials: "J2" }, createAuthor("J"), createAuthor("J")];

    const initials = deduplicateAuthorInitials(authors).map((a) => a.initials);
    expect(new Set(initials).size).toBe(3);
  });
});

describe("parseAuthorText", () => {
  it("parses newline-separated names", () => {
    const authors = parseAuthorText("Alice Brown\nCharles Darwin\nCarol Ann Davis");
    expect(authors).toHaveLength(3);
    expect(authors[0]?.initials).toBe("AB");
    expect(authors[1]?.initials).toBe("CD");
    expect(authors[2]?.initials).toBe("CAD");
  });

  it("keeps a surname-first name as one contributor", () => {
    const authors = parseAuthorText("Curie, Marie");

    expect(authors).toHaveLength(1);
    expect(authors[0]).toMatchObject({ name: "Curie, Marie", firstName: "Marie", surname: "Curie", initials: "MC" });
  });

  it("deduplicates initials when authors share them", () => {
    const authors = parseAuthorText("Alice Brown\nAmy Burke");
    expect(authors[0]?.initials).toBe("AB");
    // Second author "Amy Burke" also starts as AB, so it should be disambiguated
    expect(authors[1]?.initials).not.toBe("AB");
  });

  it("assigns 14 default zero-score contributions to each author", () => {
    const authors = parseAuthorText("Ada Lovelace");
    expect(authors[0]?.contributions).toHaveLength(14);
    expect(authors[0]?.contributions.every((c) => c.score === 0)).toBe(true);
  });
});

describe("splitNameList", () => {
  it("reads a serial comma's 'and' before the last name as a separator", () => {
    expect(splitNameList("Ada Lovelace, Charles Darwin, and Grace Hopper")).toEqual([
      "Ada Lovelace",
      "Charles Darwin",
      "Grace Hopper",
    ]);
    expect(splitNameList("Ada Lovelace, & Grace Hopper")).toEqual(["Ada Lovelace", "Grace Hopper"]);
    expect(splitNameList("Lovelace, Ada, and Hopper, Grace")).toEqual(["Lovelace, Ada", "Hopper, Grace"]);
    // 'and' and '&' go only from the start of a later chunk: not the first chunk, nor mid-name.
    expect(splitNameList("Ada Lovelace, and Grace Hopper, & Katherine Johnson")).toEqual([
      "Ada Lovelace",
      "Grace Hopper",
      "Katherine Johnson",
    ]);
    expect(splitNameList("And Bell, Mia")).toEqual(["And Bell", "Mia"]);
    expect(splitNameList("Dorothy Hodgkin, Brand New")).toEqual(["Dorothy Hodgkin", "Brand New"]);
  });

  it("splits on newlines, semicolons, and commas", () => {
    expect(splitNameList("Ada Lovelace, Charles Darwin; Katherine Johnson\nDorothy Hodgkin")).toEqual([
      "Ada Lovelace",
      "Charles Darwin",
      "Katherine Johnson",
      "Dorothy Hodgkin",
    ]);
  });

  it("splits on Word's Shift+Enter, form feeds and bare carriage returns", () => {
    expect(splitNameList("Ada Lovelace\vCharles Darwin\fKatherine Johnson\rDorothy Hodgkin\r\nGrace Hopper")).toEqual([
      "Ada Lovelace",
      "Charles Darwin",
      "Katherine Johnson",
      "Dorothy Hodgkin",
      "Grace Hopper",
    ]);
  });

  it("keeps a 'Lastname, Firstname' pair as one contributor", () => {
    expect(splitNameList("Curie, Marie")).toEqual(["Curie, Marie"]);
    expect(splitNameList("Curie, M.")).toEqual(["Curie, M."]);
    expect(splitNameList("Curie, Marie; Hopper, Grace")).toEqual(["Curie, Marie", "Hopper, Grace"]);
  });

  it("keeps multi-token given names and initials attached to their surname", () => {
    expect(splitNameList("Hopper, G. A.")).toEqual(["Hopper, G. A."]);
    expect(splitNameList("Curie, Marie Skłodowska")).toEqual(["Curie, Marie Skłodowska"]);
    expect(splitNameList("van der Berg, Anne")).toEqual(["van der Berg, Anne"]);
  });

  it("reads a comma-only list of inverted names as pairs", () => {
    expect(splitNameList("Curie, Marie, Hopper, G. A.")).toEqual(["Curie, Marie", "Hopper, G. A."]);
  });

  it("treats commas as separators when the chunks don't pair up as surname + given name", () => {
    expect(splitNameList("Ada Lovelace, Charles Darwin")).toEqual(["Ada Lovelace", "Charles Darwin"]);
    expect(splitNameList("Marie Curie, Grace Hopper, Cher, Madonna")).toEqual([
      "Marie Curie",
      "Grace Hopper",
      "Cher",
      "Madonna",
    ]);
  });

  it("reads up to three given names as the second half of an inverted name, not four", () => {
    expect(splitNameList("Hopper, Grace Ann Marie")).toEqual(["Hopper, Grace Ann Marie"]);
    expect(splitNameList("Hopper, Grace Ann Marie Lou")).toEqual(["Hopper", "Grace Ann Marie Lou"]);
  });

  it("does not read a chunk that ends without a letter as a surname", () => {
    expect(splitNameList("Lab 42, Grace")).toEqual(["Lab 42", "Grace"]);
  });

  it("splits a list containing a mononym", () => {
    expect(splitNameList("Marie Curie, Grace Hopper, Cher")).toEqual(["Marie Curie", "Grace Hopper", "Cher"]);
  });

  it("splits a name paired with an ORCID iD rather than reading it as an inverted name", () => {
    expect(splitNameList("Grace Hopper, 0000-0002-1825-0097")).toEqual(["Grace Hopper", "0000-0002-1825-0097"]);
  });

  it("ignores empty entries and surrounding whitespace", () => {
    expect(splitNameList("  Ada Lovelace ,, \n\n ; Charles Darwin ")).toEqual(["Ada Lovelace", "Charles Darwin"]);
  });
});

describe("name parsing edge cases", () => {
  it("reads an inverted name past a stray comma and doubled spaces", () => {
    expect(parseNameParts("Curie, Marie,")).toEqual({ firstName: "Marie", middleName: "", surname: "Curie" });
    expect(parseNameParts("Curie, Marie  Anne")).toEqual({ firstName: "Marie", middleName: "Anne", surname: "Curie" });
    expect(parseNameParts("Grace  Ann Hopper")).toEqual({ firstName: "Grace", middleName: "Ann", surname: "Hopper" });
  });

  it("checks the whole dotted word and keeps combining marks on initials", () => {
    expect(nameWords("St.M.D. M.Smith A\u0332.B\u0332.")).toEqual(["StMD", "MSmith", "A\u0332", "B\u0332"]);
  });

  it("splits dotted initials and keeps other dotted words whole", () => {
    expect(parseNameParts("Curie, M.S.")).toEqual({ firstName: "M", middleName: "S", surname: "Curie" });
    expect(parseNameParts("Curie, M.S")).toEqual({ firstName: "M", middleName: "S", surname: "Curie" });
    expect(parseNameParts("Curie, M.S.K.")).toEqual({ firstName: "M", middleName: "S", surname: "Curie" });
    // An unknown dotted word at the end stays one word.
    expect(parseNameParts("Ada Lovelace F.R.S.").surname).toBe("FRS");
    expect(parseNameParts("Ada Lovelace F.R.S.   ").surname).toBe("FRS");
    expect(parseNameParts("J.R.R. 123")).toEqual({ firstName: "J", middleName: "R", surname: "R" });
    // A trailing hyphen is no initial.
    expect(parseNameParts("Smith, J.-")).toEqual({ firstName: "Smith", middleName: "", surname: "J-" });
    expect(parseNameParts("St.Clair Patterson")).toEqual({
      firstName: "StClair",
      middleName: "",
      surname: "Patterson",
    });
    expect(parseNameParts("Jane St.John Jr.")).toEqual({ firstName: "Jane", middleName: "", surname: "StJohn" });
    expect(parseNameParts("J.R.R. Tolkien")).toEqual({ firstName: "J", middleName: "R", surname: "Tolkien" });
    expect(parseNameParts("Sartre, J.-P.")).toEqual({ firstName: "J-P", middleName: "", surname: "Sartre" });
    expect(splitNameList("Curie, M.S., Hopper, G.B.")).toEqual(["Curie, M.S.", "Hopper, G.B."]);
    const [curie] = normalizeRoster(parseAuthorText("Curie, M.S."));
    expect(curie).toMatchObject({ firstName: "M", middleName: "S", surname: "Curie", initials: "MSC" });
    // Parts saved before initials were split still fit the name, so a saved roster keeps its initials.
    const [tolkien] = normalizeRoster([
      createAuthor("J.R.R. Tolkien", { firstName: "JRR", middleName: "", surname: "Tolkien" }),
    ]);
    expect(tolkien).toMatchObject({ firstName: "JRR", initials: "JT" });
  });

  it("gives no name parts for a name without letters", () => {
    expect(parseNameParts("1234")).toEqual({ firstName: "", middleName: "", surname: "" });
  });

  it("trims what it keeps of a name part", () => {
    expect(cleanNamePart(" O'Brien! ")).toBe("O'Brien");
  });

  it("labels a name with no lettered part by the name itself, trimmed", () => {
    expect(buildInitials(" 0000-0002-1825-009X ", "", "", "")).toBe("0000-0002-1825-009X");
    expect(buildInitials(" #1 ", "", "", "")).toBe("#1");
  });

  it("takes the surname initial from an all-particle surname", () => {
    expect(createAuthor("Anne De La").initials).toBe("AD");
  });

  it("turns a run of pasted line breaks into one space", () => {
    expect(createAuthor("Grace\n\r\nHopper").name).toBe("Grace Hopper");
  });
});

describe("splitNameList comma pairs", () => {
  it("keeps an inverted name whole past a trailing comma", () => {
    expect(splitNameList("Curie, Marie,")).toEqual(["Curie, Marie"]);
  });

  it("keeps a suffix with the name it follows", () => {
    expect(splitNameList("King Jr., Martin; King, Martin Luther, Jr.")).toEqual([
      "King Jr., Martin",
      "King, Martin Luther, Jr.",
    ]);
    expect(splitNameList("Martin Luther King, Jr., Grace Hopper")).toEqual(["Martin Luther King, Jr.", "Grace Hopper"]);
  });

  it("joins a suffix only to a name before it, and reads a lone one as a surname", () => {
    expect(splitNameList("Jr., Ann Lee")).toEqual(["Jr., Ann Lee"]);
    expect(splitNameList("Jr, Ann")).toEqual(["Jr, Ann"]);
    expect(splitNameList("van der Berg Jr., Anne")).toEqual(["van der Berg Jr., Anne"]);
  });

  it("does not read an ORCID iD or a number as a surname", () => {
    expect(splitNameList("0000-0002-1825-009X, Grace")).toEqual(["0000-0002-1825-009X", "Grace"]);
    expect(splitNameList("2, Grace")).toEqual(["2", "Grace"]);
  });

  it("pairs a surname only with given names made of letters", () => {
    for (const given of ["Grace 2", "2Grace", "Grace2"]) {
      expect(splitNameList(`Hopper, ${given}`)).toEqual(["Hopper", given]);
    }
  });
});

describe("normalizeRoster name parts", () => {
  const rebuilt = (author: Contributor) => {
    const [row] = normalizeRoster([author]);
    return row && { firstName: row.firstName, middleName: row.middleName, surname: row.surname };
  };

  it.each(["Josiah Jr. ", " Josiah Jr. ", "Josiah Jr.\t", "Josiah  Jr."])(
    "retains given-only parts after a whitespace edit to %j",
    (name) => {
      const author = createAuthor("Josiah Jr.", { firstName: "Josiah", middleName: "", surname: "" });
      expect(rebuilt({ ...author, name })).toEqual({ firstName: "Josiah", middleName: "", surname: "" });
    },
  );

  it.each([
    { surname: "Josiah  Quincy", expected: { firstName: "Josiah", middleName: "Quincy", surname: "Carberry" } },
    { surname: "Josiah . Quincy", expected: { firstName: "Carberry", middleName: "Jr", surname: "Quincy" } },
  ])("re-parses inverted stale parts when punctuation or spacing separates %s", ({ surname, expected }) => {
    expect(
      rebuilt(
        createAuthor(`Carberry Jr., ${surname}`, {
          firstName: "Carberry",
          middleName: "Jr",
          surname,
        }),
      ),
    ).toEqual(expected);
  });

  it("keeps given-only parts around a comma-form suffix", () => {
    expect(
      rebuilt(
        createAuthor("Josiah Jr., Quincy", {
          firstName: "Josiah",
          middleName: "Quincy",
          surname: "",
        }),
      ),
    ).toEqual({ firstName: "Josiah", middleName: "Quincy", surname: "" });
  });

  it("re-parses empty stored parts for a one-word suffix name", () => {
    expect(rebuilt(createAuthor("Jr", { firstName: "", middleName: "", surname: "" }))).toEqual({
      firstName: "Jr",
      middleName: "",
      surname: "",
    });
  });

  it("keeps a structured multi-word surname with more given names than the middle name holds", () => {
    const ana = createAuthor("Ana María José García López", {
      firstName: "Ana",
      middleName: "María",
      surname: "García López",
    });
    expect(rebuilt(ana)).toEqual({ firstName: "Ana", middleName: "María", surname: "García López" });
  });

  it("looks past a suffix after the stored surname, but not one the surname holds", () => {
    const parts = (name: string, firstName: string, middleName: string, surname: string) =>
      rebuilt(createAuthor(name, { firstName, middleName, surname }));
    expect(parts("Maria Garcia Lopez Jr.", "Maria", "", "Garcia Lopez")).toEqual({
      firstName: "Maria",
      middleName: "",
      surname: "Garcia Lopez",
    });
    expect(parts("Martin Luther King Jr.", "Martin", "Luther", "King Jr.")).toMatchObject({ surname: "King Jr." });
    expect(parts("Ann B Jr", "Ann", "B", "Jr")).toMatchObject({ surname: "Jr" });
    expect(parts("Ann Jr", "Ann", "", "")).toMatchObject({ surname: "" });
    expect(parseNameParts("Ann Jr")).toMatchObject({ surname: "Jr" });
  });

  it("re-parses a renamed row whose surname no longer ends the name", () => {
    const maria = createAuthor("Maria Garcia Lopez", { firstName: "Maria", middleName: "", surname: "Garcia Lopez" });
    expect(rebuilt({ ...maria, name: "Maria Garcia Lopez Smith" })).toEqual({
      firstName: "Maria",
      middleName: "Garcia",
      surname: "Smith",
    });
  });

  it("re-parses parts that leave out the first name or use a word twice", () => {
    const grace = createAuthor("Grace Hopper");
    expect(rebuilt({ ...grace, firstName: "" })).toEqual({ firstName: "Grace", middleName: "", surname: "Hopper" });
    const smith = createAuthor("Hopper");
    expect(rebuilt({ ...smith, firstName: "Hopper", surname: "Hopper" })).toEqual({
      firstName: "Hopper",
      middleName: "",
      surname: "",
    });
  });

  it("re-parses a row whose name parts are missing, as an old export has", () => {
    const old = {
      ...createAuthor("Grace Ann Hopper"),
      firstName: undefined,
      middleName: undefined,
      surname: undefined,
    };
    expect(rebuilt(old as unknown as Contributor)).toEqual({
      firstName: "Grace",
      middleName: "Ann",
      surname: "Hopper",
    });
  });

  it.each([
    { name: "Carberry Lane", expected: { firstName: "Carberry", middleName: "", surname: "Lane" } },
    { name: "Carberry Lane Quincy", expected: { firstName: "Carberry", middleName: "Lane", surname: "Quincy" } },
  ])("re-parses a stale middle name without a first name in $name", ({ name, expected }) => {
    const stored = { ...createAuthor(name), firstName: "", middleName: "Quincy", surname: "Carberry Lane" };
    expect(rebuilt(stored)).toEqual(expected);
  });

  it("fills in the roles a stored row is missing", () => {
    const grace = createAuthor("Grace Hopper");
    const [row] = normalizeRoster([{ ...grace, contributions: grace.contributions.slice(0, 3) }]);
    expect(row?.contributions).toHaveLength(grace.contributions.length);
  });
});

describe("splitCommaSuffix", () => {
  it("takes the suffix out of an inverted name", () => {
    expect(splitCommaSuffix("van der Berg Jr., Anne")).toEqual(["van der Berg, Anne", "Jr."]);
    expect(splitCommaSuffix("King  Jr., Martin")).toEqual(["King, Martin", "Jr."]);
    expect(splitCommaSuffix("King, Martin, III")).toEqual(["King, Martin", "III"]);
  });

  it("leaves any other name whole", () => {
    for (const name of [
      "Martin King Jr.",
      "Jr., Martin",
      "Curie, Marie, Anne",
      "King, Martin, Jr., Ann",
      "King Jr.,",
    ]) {
      expect(splitCommaSuffix(name)).toEqual([name, ""]);
    }
  });
});

describe("deduplicateAuthorInitials at the size limit", () => {
  const same = (n: number) => Array.from({ length: n }, () => createAuthor("Ana Lima"));

  it("gives every author of a full roster its own initials", () => {
    const initials = deduplicateAuthorInitials(same(MAX_AUTHORS)).map((a) => a.initials);
    expect(new Set(initials).size).toBe(MAX_AUTHORS);
  });

  it("returns an oversized list as it is", () => {
    const list = same(MAX_AUTHORS + 1);
    expect(deduplicateAuthorInitials(list)).toBe(list);
  });
});

describe("isSuffix", () => {
  it("takes each generational suffix, with or without a final dot, and nothing else", () => {
    for (const word of ["Jr", "jr.", "Sr", "SR.", "II", "iii", "IV", "Junior", "Júnior"])
      expect(isSuffix(word)).toBe(true);
    // "V" stays out: a lone V is more often an initial than a fifth generation.
    for (const word of ["J.r", "", "V", "Juniors"]) expect(isSuffix(word)).toBe(false);
  });
});
