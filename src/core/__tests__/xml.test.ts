import { describe, expect, it, vi } from "vitest";
import { MAX_AUTHORS, MAX_GROUP_MEMBERS, MAX_IMPORT_BYTES, type Person } from "../author";
import { fromCrossrefContributors, toCrossrefContributors } from "../export/crossref";
import { escapeXml } from "../export/escape-xml";
import { fromJson, toJson } from "../export/json";
import { givenNamesOf, suffixOf, toJats4rXml } from "../export/xml";
import { fromJats4rXml, readPerson, XmlParseError } from "../export/xml-import";
import { createAuthor, normalizeRoster, parseAuthorText } from "../parse-authors";

// `fromJats4rXml` defaults to the global DOMParser, native in the browser and
// linkedom's here (see setup.ts), so this exercises the same entry point the
// web app calls.
describe("fromJats4rXml (DOMParser entry point)", () => {
  it.each(["Josiah Jr. ", " Josiah Jr. ", "Josiah Jr.\t", "Josiah  Jr."])(
    "exports a separate suffix after a whitespace edit to %j",
    (name) => {
      const author = { ...createAuthor("Josiah Jr.", { firstName: "Josiah", middleName: "", surname: "" }), name };
      expect(givenNamesOf(author)).toBe("Josiah");
      expect(suffixOf(author)).toBe("Jr.");
      const xml = toJats4rXml([author]);
      expect(xml).toContain("<given-names>Josiah</given-names>");
      expect(xml).toContain("<suffix>Jr.</suffix>");
    },
  );
  it("removes a comma suffix without consuming a final word that also fits the stored surname", () => {
    const author = normalizeRoster([
      createAuthor("Carberry Jr., Carberry Carberry", {
        firstName: "Carberry",
        middleName: "Jr",
        surname: "Carberry",
      }),
    ])[0];
    if (author?.kind !== "person") throw new Error("expected person");
    expect(suffixOf(author)).toBe("Jr.");
    expect(givenNamesOf(author)).not.toContain("Jr");
  });
  it.each([
    { given: "Josiah Quincy", expected: "Josiah Quincy" },
    { given: "Josiah Quincy Albert", expected: "Josiah Quincy Albert" },
    { given: "Josiah  Quincy Albert", expected: "Josiah Quincy Albert" },
  ])("exports every pasted inverted given name in $given", ({ given, expected }) => {
    const author = normalizeRoster([createAuthor(`Carberry Jr., ${given}`)])[0];
    if (author?.kind !== "person") throw new Error("expected person");
    expect(suffixOf(author)).toBe("Jr.");
    expect(givenNamesOf(author)).toBe(expected);
    expect(toJats4rXml([author])).toContain(`<given-names>${expected}</given-names>`);
  });
  it("keeps word boundaries when the supplied surname differs from an inverted display", () => {
    expect(
      givenNamesOf(
        createAuthor("Car berry, Josiah Quincy", {
          firstName: "Josiah",
          middleName: "",
          surname: "Carberry",
        }),
      ),
    ).toBe("Josiah");
  });
  it.each(
    [
      { given: "Josiah, Quincy", middleName: "Quincy", surname: "" },
      { given: "Josiah, Quincy", middleName: "Quincy", surname: "Carberry Lane" },
      { given: "Josiah Jr., Quincy", middleName: "Jr Quincy", surname: "" },
      { given: "Josiah Jr., Quincy", middleName: "Jr Quincy", surname: "Carberry Lane" },
      { given: "Josiah Quincy", middleName: "Quincy", surname: "Carberry Jr., Lane" },
    ].flatMap((parts) => ["", "Jr."].map((suffix) => ({ ...parts, suffix }))),
  )(
    "keeps commas inside publisher-supplied parts $given / $surname / $suffix",
    ({ given, middleName, surname, suffix }) => {
      const source = `<article><front><article-meta><contrib-group><contrib><name><given-names>${given}</given-names><surname>${surname}</surname><suffix>${suffix}</suffix></name></contrib></contrib-group></article-meta></front></article>`;
      const roster = normalizeRoster(fromJats4rXml(source));
      expect(roster[0]).toMatchObject({ firstName: "Josiah", middleName, surname });
      expect(suffixOf(roster[0] as Person)).toBe(suffix);
      expect(normalizeRoster(fromJats4rXml(toJats4rXml(roster)))[0]).toMatchObject({
        firstName: "Josiah",
        middleName,
        surname,
      });
    },
  );

  it.each([
    { name: "Carberry Josiah Jr.", firstName: "Josiah", middleName: "", surname: "Carberry", suffix: "Jr." },
    { name: "CarberryJosiah Jr.", firstName: "Josiah", middleName: "", surname: "Carberry", suffix: "Jr." },
    {
      name: "Carberry Lane Josiah Quincy Albert III",
      firstName: "Josiah",
      middleName: "Quincy Albert",
      surname: "Carberry Lane",
      suffix: "III",
    },
    { name: "Jr Josiah Jr.", firstName: "Josiah", middleName: "", surname: "Jr", suffix: "Jr." },
    { name: "Carberry Jr Josiah Jr.", firstName: "Josiah", middleName: "", surname: "Carberry Jr", suffix: "Jr." },
    { name: "Carberry Jr Jr.", firstName: "", middleName: "", surname: "Carberry Jr", suffix: "Jr." },
    { name: "Josiah Jr Jr.", firstName: "Josiah", middleName: "Jr", surname: "", suffix: "Jr." },
    { name: "Josiah Jr Jr.", firstName: "Josiah Jr", middleName: "", surname: "", suffix: "Jr." },
    { name: "Carberry Josiah Jr Jr.", firstName: "Josiah Jr", middleName: "", surname: "Carberry", suffix: "Jr." },
    {
      name: "Carberry Josiah Quincy Jr Jr.",
      firstName: "Josiah",
      middleName: "Quincy Jr",
      surname: "Carberry",
      suffix: "Jr.",
    },
    { name: "Carberry, Josiah Jr.", firstName: "Josiah", middleName: "", surname: "Carberry", suffix: "Jr." },
    { name: "Carberry Jr. Jr., Josiah", firstName: "Josiah", middleName: "", surname: "Carberry Jr.", suffix: "Jr." },
    {
      name: "Carberry Jr., Josiah Quincy III",
      firstName: "Josiah",
      middleName: "Quincy",
      surname: "Carberry Jr.",
      suffix: "III",
    },
    { name: "Carberry Jr., Josiah III", firstName: "Josiah", middleName: "", surname: "Carberry Jr.", suffix: "III" },
    {
      name: "Carberry Jr., Josiah Quincy Jr.",
      firstName: "Josiah",
      middleName: "Quincy",
      surname: "Carberry Jr.",
      suffix: "Jr.",
    },
    {
      name: "Carberry Jr., Josiah Quincy Jr.",
      firstName: "Josiah Quincy",
      middleName: "",
      surname: "Carberry Jr.",
      suffix: "Jr.",
    },
    {
      name: "Carberry Jr., Josiah Quincy III",
      firstName: "Josiah Quincy",
      middleName: "",
      surname: "Carberry Jr.",
      suffix: "III",
    },
    {
      name: "Carberry Jr., Josiah Jr. Jr.",
      firstName: "Josiah Jr.",
      middleName: "",
      surname: "Carberry Jr.",
      suffix: "Jr.",
    },
    {
      name: "Carberry Jr., Josiah Jr. III",
      firstName: "Josiah Jr.",
      middleName: "",
      surname: "Carberry Jr.",
      suffix: "III",
    },
    {
      name: "Carberry Lane Jr., Josiah Quincy Albert",
      firstName: "Josiah",
      middleName: "Quincy Albert",
      surname: "Carberry Lane",
      suffix: "Jr.",
    },
  ])("keeps supplied parts and a separate suffix in $name", ({ name, suffix, ...parts }) => {
    const roster = normalizeRoster(fromJson(toJson([createAuthor(name, parts)])).authors);
    expect(roster[0]).toMatchObject(parts);
    const xml = toJats4rXml(roster);
    expect(xml).toContain(`<suffix>${suffix}</suffix>`);
    const [rebuilt] = normalizeRoster(fromJats4rXml(xml));
    if (rebuilt?.kind !== "person") throw new Error("expected person");
    expect(rebuilt.surname).toBe(parts.surname);
    expect(givenNamesOf(rebuilt)).toBe([parts.firstName, parts.middleName].filter(Boolean).join(" "));
    expect(suffixOf(rebuilt)).toBe(suffix);
    const crossref = toCrossrefContributors(roster);
    expect(fromCrossrefContributors(crossref)[0]?.name).toBe(
      [parts.firstName, parts.middleName, parts.surname, suffix].filter(Boolean).join(" "),
    );
  });

  it.each([
    { name: ", Josiah, Jr.", firstName: "Josiah Jr", middleName: "", surname: "", given: ", Josiah, Jr." },
    { name: "Josiah Jr", firstName: "Josiah Jr", middleName: "", surname: "", given: "Josiah Jr" },
    {
      name: "Josiah Quincy Jr.",
      firstName: "Josiah",
      middleName: "Quincy Jr",
      surname: "",
      given: "Josiah Quincy Jr.",
    },
    { name: "Josiah Carberry Jr.", firstName: "Josiah", middleName: "", surname: "Carberry Jr.", given: "Josiah" },
    { name: "Carberry Josiah Jr", firstName: "Josiah Jr", middleName: "", surname: "Carberry", given: "Josiah Jr" },
    {
      name: "Carberry Lane Josiah Quincy Jr",
      firstName: "Josiah",
      middleName: "Quincy Jr",
      surname: "Carberry Lane",
      given: "Josiah Quincy Jr",
    },
    { name: "Carberry Jr. Josiah", firstName: "Josiah", middleName: "", surname: "Carberry Jr.", given: "Josiah" },
    { name: "Carberry Jr., Josiah", firstName: "Josiah", middleName: "", surname: "Carberry Jr.", given: "Josiah" },
    { name: "Carberry, Josiah Jr", firstName: "Josiah Jr", middleName: "", surname: "Carberry", given: "Josiah Jr" },
    { name: "Carberry, Josiah, Jr.", firstName: "Josiah Jr", middleName: "", surname: "Carberry", given: "Josiah Jr" },
    { name: "Carberry, Josiah, Jr.", firstName: "Josiah", middleName: "Jr", surname: "Carberry", given: "Josiah Jr" },
    { name: "Jr, Josiah, Jr.", firstName: "Jr", middleName: "Josiah", surname: "Jr", given: "Jr, Josiah," },
    {
      name: "Carberry Lane, Josiah Quincy Jr",
      firstName: "Josiah",
      middleName: "Quincy Jr",
      surname: "Carberry Lane",
      given: "Josiah Quincy Jr",
    },
  ])("keeps a suffix word inside its supplied part in $name", ({ name, given, ...parts }) => {
    const roster = normalizeRoster(fromJson(toJson([createAuthor(name, parts)])).authors);
    expect(roster[0]).toMatchObject(parts);
    const author = roster[0];
    if (author?.kind !== "person") throw new Error("expected person");
    expect(suffixOf(author)).toBe("");
    const xml = toJats4rXml(roster);
    expect(xml).not.toContain("<suffix>");
    expect(xml).toContain(`<given-names>${given}</given-names>`);
    const [rebuilt] = normalizeRoster(fromJats4rXml(xml));
    if (rebuilt?.kind !== "person") throw new Error("expected person");
    expect(rebuilt.surname).toBe(parts.surname);
    expect(givenNamesOf(rebuilt)).toBe(given);
    expect(suffixOf(rebuilt)).toBe("");
    const crossref = toCrossrefContributors(roster);
    expect(crossref).not.toContain("<suffix>");
    expect(fromCrossrefContributors(crossref)[0]?.name).toBe([given, parts.surname].filter(Boolean).join(" "));
  });

  it("round-trips through the browser-facing parser", () => {
    const authors = parseAuthorText("Grace Hopper");
    const [grace] = authors;
    if (!grace) throw new Error("expected author");
    const conc = grace.contributions[0];
    if (!conc) throw new Error("expected contribution");
    conc.score = 100;
    grace.orcid = "0000-0002-1825-0097";

    const xml = toJats4rXml(authors);
    // JATS4R Authors and Affiliations v2.0 asks for the full ORCID URL.
    expect(xml).toContain('<contrib-id contrib-id-type="orcid">https://orcid.org/0000-0002-1825-0097</contrib-id>');
    const parsed = fromJats4rXml(xml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.surname).toBe("Hopper");
    expect(parsed[0]?.orcid).toBe("0000-0002-1825-0097");
    expect(parsed[0]?.contributions.find((c) => c.role === "Conceptualization")?.score).toBe(100);
  });

  it("writes a generational suffix as <suffix>, not as the surname", () => {
    const [king] = parseAuthorText("Martin Luther King Jr.");
    if (!king) throw new Error("expected contributor");
    const xml = toJats4rXml([king]);
    expect(xml).toContain("<given-names>Martin Luther</given-names>");
    expect(xml).toContain("<surname>King</surname>");
    expect(xml).toContain("<suffix>Jr.</suffix>");
    expect(fromJats4rXml(xml)[0]).toMatchObject({ name: "Martin Luther King Jr.", surname: "King" });
  });

  it.each([
    ["Anna Maria Lena Smith Jr.", "Anna Maria Lena", "Smith"],
    ["Anna Maria Lena van der Berg", "Anna Maria Lena", "van der Berg"],
    ["King, Martin Luther Jr.", "Martin Luther", "King"],
    ["Curie, Marie Anne", "Marie Anne", "Curie"],
    ["King Jr., Martin", "Martin", "King"],
    ["King, Martin Luther, Jr.", "Martin Luther", "King"],
  ])("keeps every given name of %s, and a suffix out of them", (name, given, surname) => {
    const xml = toJats4rXml([createAuthor(name)]);
    expect(xml).toContain(`<given-names>${given}</given-names>`);
    expect(xml).toContain(`<surname>${surname}</surname>`);
    expect(xml.match(/<suffix>Jr\.<\/suffix>/g)?.length ?? 0).toBe(name.includes("Jr.") ? 1 : 0);
  });

  it("keeps the given names of an inverted name whose stored surname holds the suffix", () => {
    const king = createAuthor("King Jr., Martin Luther", { firstName: "Martin", middleName: "", surname: "King Jr." });
    const xml = toJats4rXml([king]);
    expect(xml).toContain("<given-names>Martin Luther</given-names>");
    expect(xml).not.toContain("<suffix>");
  });

  it("writes the given names with single spaces", () => {
    expect(toJats4rXml([createAuthor("Martin  Luther King Jr.")])).toContain(
      "<given-names>Martin Luther</given-names>",
    );
  });

  const jats = (name: string) =>
    `<article><front><article-meta><contrib-group><contrib contrib-type="author"><string-name>${name}</string-name></contrib></contrib-group></article-meta></front></article>`;

  it.each([
    ["", "Carberry Lane", "Jr.", "C"],
    ["", "Carberry", "Jr.", "C"],
    ["Josiah", "", "Jr.", "J"],
    ["Josiah", "", "Jr", "J"],
    ["", "Carberry Lane Jr.", "", "C"],
  ])(
    "round-trips partial JATS name parts %s / %s / %s through a roster rebuild",
    (given, surname, suffix, initials) => {
      const source = jats(
        [
          given && `<given-names>${given}</given-names>`,
          surname && `<surname>${surname}</surname>`,
          suffix && `<suffix>${suffix}</suffix>`,
        ]
          .filter(Boolean)
          .join(""),
      );
      const parts = { firstName: given, surname, initials };
      const roster = normalizeRoster(fromJats4rXml(source));
      expect(roster[0]).toMatchObject(parts);
      const roundTrip = toJats4rXml(roster);
      if (suffix) expect(roundTrip).toContain(`<suffix>${suffix}</suffix>`);
      expect(normalizeRoster(fromJats4rXml(roundTrip))[0]).toMatchObject(parts);
    },
  );

  it("keeps a compound JATS surname when a suffix follows it", () => {
    const [maria] = normalizeRoster(
      fromJats4rXml(jats("<given-names>Maria</given-names><surname>Garcia Lopez</surname><suffix>Jr.</suffix>")),
    );
    expect(maria?.surname).toBe("Garcia Lopez");
  });

  it("keeps all run-together JATS initials and the supplied compound surname", () => {
    const [author] = normalizeRoster(
      fromJats4rXml(jats("<given-names>J.R.R.</given-names><surname>Carberry Lane</surname><suffix>Júnior</suffix>")),
    );
    expect(author).toMatchObject({ firstName: "J", middleName: "R R", surname: "Carberry Lane" });
  });

  it.each([
    "<given-names>Martin Luther</given-names><surname>King Jr.</surname>",
    "<given-names>Maria</given-names><surname>Garcia Lopez Jr.</surname>",
  ])("writes a suffix once when the imported surname already ends in it: %s", (name) => {
    const [king] = fromJats4rXml(jats(name));
    if (!king) throw new Error("expected contributor");
    expect(toJats4rXml([king]).match(/Jr\./g)).toHaveLength(1);
  });

  it.each([
    "Anne van der Berg",
    // spell-checker: ignore Carmen García López
    "Maria del Carmen García López",
    "Grace B. Hopper",
    "Madonna",
    // A row still named by its ORCID iD after a failed lookup.
    "0000-0002-1825-0097",
  ])("round-trips the full name %s", (name) => {
    const parsed = fromJats4rXml(toJats4rXml(parseAuthorText(name)));
    expect(parsed.map((a) => a.name)).toEqual([name]);
  });

  it("round-trips a name imported with a multi-word surname", () => {
    const [anne] = fromJats4rXml(
      `<article><contrib contrib-type="author"><name><surname>van der Berg</surname><given-names>Anne</given-names></name></contrib></article>`,
    );
    if (!anne) throw new Error("expected author");
    const [again] = fromJats4rXml(toJats4rXml([anne]));
    expect(again?.name).toBe("Anne van der Berg");
    expect(again?.surname).toBe("van der Berg");
  });

  it("returns an empty array when there are no contrib elements", () => {
    expect(fromJats4rXml("<article><front/></article>")).toEqual([]);
  });

  it("throws on the <parsererror> document browsers return instead of raising", () => {
    // Browsers never throw from DOMParser: they return a document with a
    // <parsererror> element inside it, here after a valid <contrib> so the
    // guard, not an empty result, is what must stop the import.
    const doc = new DOMParser().parseFromString("<root/>", "application/xml");
    doc.documentElement.innerHTML = "<contrib/><parsererror>error on line 1 at column 9</parsererror>";
    const parser = { parseFromString: () => doc };
    expect(() => fromJats4rXml("<article><contrib>", { parser })).toThrow(
      "XML parse error: error on line 1 at column 9",
    );
    // Named, so a caller logging `error.name` can tell it from any other Error.
    expect(() => fromJats4rXml("<article><contrib>", { parser })).toThrow(
      expect.objectContaining({ name: "XmlParseError" }),
    );
    expect(new XmlParseError("x")).toBeInstanceOf(Error);
  });

  it("reports a custom parser's empty error element and skips a role with no text", () => {
    type El = import("../export/xml-import").XmlElement;
    const el = (text: string | null, attrs: Record<string, string> = {}, kids: Record<string, El[]> = {}): El => ({
      textContent: text,
      getAttribute: (name) => attrs[name] ?? null,
      querySelector: (selector) => kids[selector]?.[0] ?? null,
      querySelectorAll: (selector) => kids[selector] ?? [],
    });
    const failing = { parseFromString: () => el(null, {}, { parsererror: [el(null)] }) };
    expect(() => fromJats4rXml("<x/>", { parser: failing })).toThrow("XML parse error: invalid XML");

    const contrib = el(null, {}, { "given-names": [el("Grace")], surname: [el("Hopper")], role: [el(null)] });
    const ok = { parseFromString: () => el(null, {}, { contrib: [contrib] }) };
    const [grace] = fromJats4rXml("<x/>", { parser: ok });
    expect(grace?.name).toBe("Grace Hopper");
    expect(grace?.contributions.every((c) => c.score === 0)).toBe(true);
  });

  it("says what to pass where there is no global DOMParser", () => {
    vi.stubGlobal("DOMParser", undefined);
    try {
      expect(() => fromJats4rXml("<article/>")).toThrow(/^fromJats4rXml needs a DOMParser: pass \{ parser \}/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Browsers expand internal entities and linkedom leaves them as text, so the same file would
  // import different names in the app and the CLI. A large expansion also freezes the tab.
  const contrib = '<contrib contrib-type="author"><name><surname>&x;</surname></name></contrib>';
  it.each([
    ["an internal entity", `<!DOCTYPE article [<!ENTITY x "Hopper">]><article>${contrib}</article>`],
    ["a SYSTEM entity", `<!DOCTYPE article [<!ENTITY x SYSTEM "file:///etc/passwd">]><article>${contrib}</article>`],
    [
      "a billion-laughs expansion",
      `<!DOCTYPE article [<!ENTITY a "lol"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">` +
        `<!ENTITY x "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]><article>${contrib}</article>`,
    ],
    ["a lower-case declaration", `<!DOCTYPE article [<!entity x "Hopper">]><article>${contrib}</article>`],
    [
      "an attribute-list declaration",
      `<!DOCTYPE article [<!ATTLIST contrib x CDATA "y">]><article>${contrib}</article>`,
    ],
  ])("refuses %s", (_, xml) => {
    expect(() => fromJats4rXml(xml)).toThrow(
      /^XML parse error: entity and attribute-list declarations are not supported/,
    );
  });
});

describe("toJats4rXml", () => {
  it("escapes XML special characters in role names", () => {
    const authors = parseAuthorText("Grace Hopper");
    const [grace] = authors;
    if (!grace) throw new Error("expected author");
    // "Writing – review & editing" is the last role (index 13).
    const reviewEditing = grace.contributions[13];
    if (!reviewEditing) throw new Error("expected contribution");
    reviewEditing.score = 100;

    const xml = toJats4rXml(authors);
    expect(xml).toContain("Writing – review &amp; editing");
    expect(xml).not.toMatch(/review & editing/);
  });

  it("writes equal-contrib only when two or more authors share first authorship", () => {
    const [grace, charles, katherine] = parseAuthorText("Grace Hopper, Charles Darwin, Katherine Johnson");
    if (!grace || !charles || !katherine) throw new Error("expected authors");
    const count = (xml: string) => xml.match(/equal-contrib="yes"/g)?.length ?? 0;

    expect(count(toJats4rXml([{ ...grace, equalContribution: true }, charles]))).toBe(0);
    expect(
      count(toJats4rXml([{ ...grace, equalContribution: true }, { ...charles, equalContribution: true }, katherine])),
    ).toBe(2);
    // A non-author contributor does not make a lone author's flag shared.
    const acknowledged = { ...charles, equalContribution: true, contributorType: "non-author" as const };
    expect(count(toJats4rXml([{ ...grace, equalContribution: true }, acknowledged]))).toBe(0);
    // Nor does a flagged non-author get the attribute when two authors do share it.
    const shared = toJats4rXml([
      { ...grace, equalContribution: true },
      { ...katherine, equalContribution: true },
      acknowledged,
    ]);
    expect(count(shared)).toBe(2);
    expect(shared).toContain('<contrib contrib-type="contributor">');
  });

  it("writes every given name of a surname-first name", () => {
    const [curie] = parseAuthorText("Curie, Marie Salomea Skłodowska");
    if (!curie) throw new Error("expected contributor");
    const xml = toJats4rXml([curie]);
    expect(xml).toContain("<given-names>Marie Salomea Skłodowska</given-names>");
    expect(xml).toContain("<surname>Curie</surname>");
  });

  it("falls back to the stored given names when the name no longer holds the surname", () => {
    const [grace] = parseAuthorText("Grace Q Hopper");
    if (!grace) throw new Error("expected author");
    const xml = toJats4rXml([{ ...grace, name: "G. Q. H." }]);
    expect(xml).toContain("<given-names>Grace Q</given-names>");
  });

  it("writes the ORCID iD as a full orcid.org URI", () => {
    const [grace] = parseAuthorText("Grace Hopper");
    if (!grace) throw new Error("expected author");
    grace.orcid = "0000-0002-1825-0097";

    const xml = toJats4rXml([grace]);
    expect(xml).toContain('<contrib-id contrib-id-type="orcid">https://orcid.org/0000-0002-1825-0097</contrib-id>');
    expect(xml).not.toContain("authenticated");
  });

  it("does not double the prefix of an iD stored as a URL", () => {
    const [grace] = parseAuthorText("Grace Hopper");
    if (!grace) throw new Error("expected author");
    grace.orcid = "https://orcid.org/0000-0002-1825-0097";

    expect(toJats4rXml([grace])).toContain(">https://orcid.org/0000-0002-1825-0097</contrib-id>");
  });

  it.each(["https://orcid.org/0000-0002-1825-0097", "http://orcid.org/0000-0002-1825-0097", "0000-0002-1825-0097"])(
    "imports the ORCID iD written as %s",
    (id) => {
      const xml = `<article><contrib contrib-type="author"><contrib-id contrib-id-type="orcid">${id}</contrib-id><name><surname>Hopper</surname><given-names>Grace</given-names></name></contrib></article>`;
      expect(fromJats4rXml(xml)[0]?.orcid).toBe("0000-0002-1825-0097");
    },
  );

  it("only emits role elements for active contributions", () => {
    const authors = parseAuthorText("Grace Hopper");
    const [grace] = authors;
    if (!grace) throw new Error("expected author");
    const conc = grace.contributions[0];
    if (!conc) throw new Error("expected contribution");
    conc.score = 80;

    const xml = toJats4rXml(authors);
    const roleCount = (xml.match(/<role /g) ?? []).length;
    expect(roleCount).toBe(1);
    expect(xml).toContain('vocab-term="Conceptualization"');
  });

  it('tags non-author contributors with contrib-type="contributor"', () => {
    const [grace, charles] = parseAuthorText("Grace Hopper\nCharles Darwin");
    if (!(grace && charles)) throw new Error("expected 2 authors");
    charles.contributorType = "non-author";

    const xml = toJats4rXml([grace, charles]);
    expect(xml).toContain('<contrib contrib-type="author">');
    expect(xml).toContain('<contrib contrib-type="contributor">');
  });

  it("skips a nameless contrib (e.g. an empty <collab>) instead of aborting the import", () => {
    const xml = `<article><contrib-group>
      <contrib contrib-type="author"><name><surname>Hopper</surname><given-names>Grace</given-names></name></contrib>
      <contrib contrib-type="author"><collab>  </collab></contrib>
    </contrib-group></article>`;

    const parsed = fromJats4rXml(xml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.name).toBe("Grace Hopper");
  });

  it("skips a contrib whose name is rejected instead of aborting the import", () => {
    const xml = `<article><contrib-group>
      <contrib contrib-type="author"><name><surname>123</surname><given-names>!!!</given-names></name></contrib>
      <contrib contrib-type="author"><name><surname>Hopper</surname><given-names>Grace</given-names></name></contrib>
    </contrib-group></article>`;

    expect(fromJats4rXml(xml).map((a) => a.name)).toEqual(["Grace Hopper"]);
  });

  it("imports only authors and contributors, not editors or reviewers", () => {
    const xml = `<article><contrib-group>
      <contrib contrib-type="author"><name><surname>Hopper</surname><given-names>Grace</given-names></name></contrib>
      <contrib contrib-type="editor"><name><surname>Editor</surname><given-names>Ed</given-names></name></contrib>
      <contrib contrib-type="reviewer"><name><surname>Reviewer</surname><given-names>Rev</given-names></name></contrib>
      <contrib contrib-type="contributor"><name><surname>Darwin</surname><given-names>Charles</given-names></name></contrib>
    </contrib-group></article>`;

    expect(fromJats4rXml(xml).map((a) => a.name)).toEqual(["Grace Hopper", "Charles Darwin"]);
  });

  it("imports a collab as one group holding its members, and collapses spaces inside names", () => {
    const xml = `<article><contrib-group>
      <contrib contrib-type="author"><collab>The Lab
        <contrib-group>
          <contrib contrib-type="author"><name><surname>Hopper</surname><given-names>Grace   Ann</given-names></name></contrib>
          <contrib contrib-type="author"><name><surname>Darwin</surname><given-names>Charles</given-names></name></contrib>
        </contrib-group>
      </collab></contrib>
    </contrib-group></article>`;

    const [group, ...rest] = fromJats4rXml(xml);
    expect(rest).toEqual([]);
    expect(group).toMatchObject({
      kind: "group",
      name: "The Lab",
      members: [{ name: "Grace Ann Hopper" }, { name: "Charles Darwin" }],
    });
  });

  it("keeps a double surname as JATS splits it, with single spaces", () => {
    const [ana, dot] = fromJats4rXml(
      `<article>
        <contrib contrib-type="author"><name><surname>García  López</surname><given-names>Ana</given-names></name></contrib>
        <contrib contrib-type="author"><name><surname>Hopper</surname><given-names>.</given-names></name></contrib>
      </article>`,
    );
    expect(ana).toMatchObject({ name: "Ana García López", firstName: "Ana", surname: "García López", initials: "AG" });
    // Given names with no letters leave the first name empty.
    expect(dot).toMatchObject({ firstName: "", middleName: "", surname: "Hopper" });
  });

  it("drops an ORCID iD that is not valid and keeps the contributor", () => {
    const authors = fromJats4rXml(
      `<article><contrib contrib-type="author"><contrib-id contrib-id-type="orcid">0000-0000-0000-0000</contrib-id>
        <name><surname>Hopper</surname><given-names>Grace</given-names></name></contrib></article>`,
    );
    expect(authors.map((a) => [a.name, a.orcid])).toEqual([["Grace Hopper", undefined]]);
  });

  it("reads a role from its identifier alone, over http and without the trailing slash, or from vocab-term alone", () => {
    const [grace] = fromJats4rXml(`<article><contrib contrib-type="author">
      <name><surname>Hopper</surname><given-names>Grace</given-names></name>
      <role vocab-term-identifier="http://credit.niso.org/contributor-roles/software">Code</role>
      <role vocab-term-identifier=" HTTPS://credit.niso.org/contributor-roles/methodology// ">Methods</role>
      <role vocab-term="Validation"/>
    </contrib></article>`);
    const active = grace?.contributions.filter((c) => c.score > 0).map((c) => c.role);
    expect(active).toEqual(["Methodology", "Software", "Validation"]);
  });

  it("matches roles by their CRediT identifier before the term text", () => {
    const xml = `<article><contrib contrib-type="author">
      <name><surname>Hopper</surname><given-names>Grace</given-names></name>
      <role vocab="credit" vocab-term="Writing - original draft" vocab-term-identifier="http://credit.niso.org/contributor-roles/writing-original-draft">Writing - original draft</role>
      <role vocab="credit" vocab-term="Conceptualization">Conceptualization</role>
    </contrib></article>`;

    const [grace] = fromJats4rXml(xml);
    const active = grace?.contributions.filter((c) => c.score > 0).map((c) => c.role);
    expect(active).toEqual(["Conceptualization", "Writing – original draft"]);
  });

  it("matches role names without an identifier whatever their case or dash", () => {
    const xml = `<article><contrib contrib-type="author">
      <name><surname>Hopper</surname><given-names>Grace</given-names></name>
      <role vocab-term="Writing - original draft">Writing - original draft</role>
      <role>conceptualization</role>
      <role vocab-term="nonsense">Software</role>
    </contrib></article>`;

    const [grace] = fromJats4rXml(xml);
    const active = grace?.contributions.filter((c) => c.score > 0).map((c) => c.role);
    expect(active).toEqual(["Conceptualization", "Software", "Writing – original draft"]);
  });

  it("reads degree-contribution, and falls back to lead when it is missing or unknown", () => {
    const xml = `<article><contrib contrib-type="author">
      <name><surname>Hopper</surname><given-names>Grace</given-names></name>
      <role vocab-term="Conceptualization" degree-contribution="supporting">Conceptualization</role>
      <role vocab-term="Methodology">Methodology</role>
      <role vocab-term="Software" degree-contribution="major">Software</role>
      <role vocab-term="Resources" degree-contribution="supporting">Resources</role>
      <role vocab-term="Resources" degree-contribution="equal">Resources</role>
      <role degree-contribution="equal">Visualization</role>
      <role>Not a CRediT role</role>
    </contrib></article>`;

    const [grace] = fromJats4rXml(xml);
    const score = (role: string) => grace?.contributions.find((c) => c.role === role)?.score;
    expect(score("Conceptualization")).toBe(33);
    expect(score("Methodology")).toBe(100);
    expect(score("Software")).toBe(100);
    // A role listed twice keeps its higher level.
    expect(score("Resources")).toBe(66);
    // Only the text content names the role.
    expect(score("Visualization")).toBe(66);
    expect(grace?.contributions.filter((c) => c.score > 0)).toHaveLength(5);
  });

  it("leaves out degree-contribution in yes/no mode and keeps it when a score is graded", () => {
    const yesNo = [
      createAuthor("Grace Hopper", { contributions: [{ role: "Conceptualization", score: 100 }] }),
      createAuthor("Charles Darwin", { contributions: [{ role: "Software", score: 100 }] }),
    ];
    const xml = toJats4rXml(yesNo, { yesNo: true });
    expect(xml).not.toContain("degree-contribution");
    expect(xml).toContain('vocab-term="Software"');
    // Without the level, every role imports as contributed (100), as it was.
    const parsed = fromJats4rXml(xml);
    expect(parsed.map((a) => a.contributions.filter((c) => c.score > 0).map((c) => c.score))).toEqual([[100], [100]]);

    // Levels mode, or yes/no with a graded score left over, keeps the level.
    expect(toJats4rXml(yesNo)).toContain('degree-contribution="lead"');
    const graded = [createAuthor("Grace Hopper", { contributions: [{ role: "Conceptualization", score: 33 }] })];
    expect(toJats4rXml(graded, { yesNo: true })).toContain('degree-contribution="supporting"');
  });
});

describe("toJats4rXml with characters XML cannot hold", () => {
  it("writes none of them, even from a contributor built without createAuthor", () => {
    const [author] = parseAuthorText("Grace Hopper");
    if (!author) throw new Error("expected author");
    const xml = toJats4rXml([{ ...author, firstName: "Gra\u0001ce", surname: "Hop\u000Bper\uFFFE" }]);
    expect(xml).toContain("<given-names>Grace</given-names>");
    expect(xml).toContain("<surname>Hopper</surname>");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters under test.
    expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/);
  });
});

describe("escapeXml", () => {
  it("escapes the five predefined entities and drops what XML cannot hold", () => {
    expect(escapeXml(`<a href="x">'Tom' & Jerry</a>\u0007`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&apos;Tom&apos; &amp; Jerry&lt;/a&gt;",
    );
  });
});

describe("fromJats4rXml reading", () => {
  const contrib = (inner: string, attrs = 'contrib-type="author"') =>
    `<article><contrib ${attrs}>${inner}</contrib></article>`;
  const active = (author: { contributions: { role: string; score: number }[] } | undefined) =>
    author?.contributions.filter((c) => c.score > 0).map((c) => `${c.role}:${c.score}`);

  it("trusts the role identifier over the term, whatever its scheme, case or trailing slash", () => {
    const xml = contrib(`<name><surname>Hopper</surname><given-names>Grace</given-names></name>
      <role vocab-term="Methodology" vocab-term-identifier=" HTTPS://CREDIT.NISO.ORG/contributor-roles/software// ">Methodology</role>
      <role vocab-term="Methodology" vocab-term-identifier="ftp://credit.niso.org/contributor-roles/data-curation/">Methodology</role>`);
    expect(active(fromJats4rXml(xml)[0])).toEqual(["Methodology:100", "Software:100"]);
  });

  it("reads a listed role as lead when its degree is none", () => {
    const xml = contrib(`<name><surname>Hopper</surname><given-names>Grace</given-names></name>
      <role vocab-term="Software" degree-contribution="none">Software</role>`);
    expect(active(fromJats4rXml(xml)[0])).toEqual(["Software:100"]);
  });

  it("collapses line breaks inside the name parts and hands them over as they stand", () => {
    const xml = contrib(`<name><surname>van der
        Berg</surname><given-names>Anne
        Marie</given-names><suffix>
        Jr.
        </suffix></name>`);
    expect(fromJats4rXml(xml)[0]).toMatchObject({
      name: "Anne Marie van der Berg Jr.",
      firstName: "Anne",
      middleName: "Marie",
      surname: "van der Berg",
    });
  });

  it("joins a suffix to given names with no surname by one space", () => {
    const [ann] = fromJats4rXml(contrib("<name><given-names>Ann</given-names><suffix>Jr.</suffix></name>"));
    expect(ann?.name).toBe("Ann Jr.");
  });

  it("keeps a multiword surname when no given name is supplied", () => {
    const [grace] = fromJats4rXml(contrib("<name><surname>Grace Ann Hopper</surname></name>"));
    expect(grace).toMatchObject({
      name: "Grace Ann Hopper",
      firstName: "",
      middleName: "",
      surname: "Grace Ann Hopper",
    });
  });

  it("keeps an ORCID iD padded with spaces and drops one with a bad check digit", () => {
    const orcid = (id: string) =>
      fromJats4rXml(
        contrib(`<contrib-id contrib-id-type="orcid">${id}</contrib-id><name><surname>Hopper</surname></name>`),
      )[0]?.orcid;
    expect(orcid(" https://orcid.org/0000-0002-1825-0097 ")).toBe("0000-0002-1825-0097");
    expect(orcid("0000-0002-1825-0098")).toBeUndefined();
  });

  it("asks the parser for XML and reports its error text trimmed", () => {
    const types: string[] = [];
    const error = {
      textContent: "  line 1: bad  ",
      getAttribute: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const parser = {
      parseFromString(_: string, type: "application/xml") {
        types.push(type);
        return { querySelector: () => error, querySelectorAll: () => [] };
      },
    };
    expect(() => fromJats4rXml("<x/>", { parser })).toThrow(/^XML parse error: line 1: bad$/);
    expect(types).toEqual(["application/xml"]);
  });
});

describe("readPerson", () => {
  it.each([
    { given: undefined, firstName: "", middleName: "" },
    { given: null, firstName: "", middleName: "" },
    { given: "", firstName: "", middleName: "" },
    { given: "!!!", firstName: "", middleName: "" },
    { given: "\t Josiah\nQuincy  Albert\r ", firstName: "Josiah", middleName: "Quincy Albert" },
    { given: "& Josiah & Quincy & Albert &", firstName: "Josiah", middleName: "Quincy Albert" },
  ])("keeps the name parts after cleaning given names: $given", ({ given, firstName, middleName }) => {
    expect(readPerson({ given, surname: "Carberry Lane" }, {})).toMatchObject({
      firstName,
      middleName,
      surname: "Carberry Lane",
    });
  });

  it("returns null, not undefined, for a nameless or unusable person", () => {
    expect(readPerson({}, {})).toBeNull();
    expect(readPerson({ given: " ", surname: null }, {})).toBeNull();
    expect(readPerson({ surname: "--" }, {})).toBeNull();
  });
});

describe("reading stops one past the contributor cap", () => {
  const editors = '<contrib contrib-type="editor"><name><surname>Editor</surname></name></contrib>'.repeat(30);
  const authors = (n: number) =>
    Array.from(
      { length: n },
      (_, i) =>
        `<contrib contrib-type="author"><name><surname>Curie${i}</surname><given-names>Marie</given-names></name></contrib>`,
    ).join("");
  const jats = (n: number) =>
    `<article><front><article-meta><contrib-group>${editors}${authors(n)}</contrib-group></article-meta></front></article>`;

  it("keeps every author behind non-author contribs", () => {
    expect(fromJats4rXml(jats(MAX_AUTHORS))).toHaveLength(MAX_AUTHORS);
  });

  it("reads no more than one author past the cap, which every caller then refuses", () => {
    expect(fromJats4rXml(jats(MAX_AUTHORS + 50))).toHaveLength(MAX_AUTHORS + 1);
  });

  it("reads a file of group contribs that all name one long member list about as fast as people", {
    timeout: 60_000,
  }, () => {
    // Half the byte cap of group contribs, each linked to the other half: one shared member list.
    // Reading the list once per group took 13 s here; a file of people at the cap takes about 60 ms.
    const holder = '<contrib contrib-type="author"><collab>X</collab><xref ref-type="other" rid="g"/></contrib>';
    const member = "<contrib><string-name>A</string-name></contrib>";
    const wrap = (contribs: string, after = "") =>
      `<article><front><article-meta><contrib-group>${contribs}</contrib-group>${after}</article-meta></front></article>`;
    const half = MAX_IMPORT_BYTES / 2;
    const fanOut = wrap(
      holder.repeat(Math.floor(half / holder.length)),
      `<contrib-group id="g">${member.repeat(Math.floor((half - 200) / member.length))}</contrib-group>`,
    );
    const person =
      '<contrib contrib-type="author"><name><surname>Curie</surname><given-names>Marie</given-names></name></contrib>';
    const people = wrap(person.repeat(Math.floor((MAX_IMPORT_BYTES - 200) / person.length)));
    expect(fanOut.length).toBeLessThanOrEqual(MAX_IMPORT_BYTES);
    // Best of 2, and compared with the people file on the same machine: CI under coverage is slow.
    let groups: ReturnType<typeof fromJats4rXml> = [];
    const best = (xml: string) =>
      Math.min(
        ...[0, 1].map(() => {
          const start = performance.now();
          groups = fromJats4rXml(xml);
          return performance.now() - start;
        }),
      );
    const peopleMs = best(people);
    const fanOutMs = best(fanOut);
    expect(fanOutMs < 1000 || fanOutMs < 5 * peopleMs, `${Math.round(fanOutMs)} ms`).toBe(true);
    expect(groups).toHaveLength(MAX_AUTHORS + 1);
    expect(groups[0]).toHaveProperty("members.length", MAX_GROUP_MEMBERS);
  });
});
