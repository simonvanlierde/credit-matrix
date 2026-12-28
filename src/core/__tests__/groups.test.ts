import { describe, expect, it } from "vitest";
import {
  ContributorSchema,
  isGroup,
  isValidRor,
  MAX_AUTHOR_NAME_LENGTH,
  MAX_GROUP_MEMBERS,
  normalizeRor,
  type Person,
} from "../author";
import { toCodemeta } from "../export/codemeta";
import { fromCrossrefContributors, toCrossrefContributors } from "../export/crossref";
import { fromCsv, toCsv } from "../export/csv";
import { toMyst, toQuarto } from "../export/frontmatter";
import { buildHeatmapSvg } from "../export/heatmap-svg";
import { fromJson, toJson } from "../export/json";
import { toRoCrateFragment } from "../export/ro-crate";
import { fromTenzing, toTenzing } from "../export/tenzing";
import { toJats4rXml } from "../export/xml";
import { fromJats4rXml, type XmlElement } from "../export/xml-import";
import { generateStatement } from "../generate-statement";
import { importAny } from "../import";
import { type Author, AuthorSchema, PersonSchema } from "../index";
import { keepKnownIds, newContributors } from "../merge-row";
import {
  createAuthor,
  createGroup,
  groupInitials,
  normalizeRoster,
  relinkGroups,
  tryCreateGroup,
} from "../parse-authors";
import { decodeShareHash, encodeShareHash } from "../share-link";
import { fromSharePayload, toSharePayload } from "../share-payload";
import { parseStatement, resolveInitials, statementAuthor } from "../statement";

// Caltech's ROR id: a real one, so the checksum is tested against a published value.
const ROR = "05dxps055";

const covid = () =>
  createGroup("The COVIDSurg Collaborative", {
    id: "covid",
    alias: "COVIDSurg",
    ror: `https://ror.org/${ROR}`,
    members: [{ name: "Ada Lovelace" }, { name: "Smith, Jones & Lee" }],
    membersAre: "authors",
    contributions: [{ role: "Investigation", score: 100 }],
  });

describe("ROR ids", () => {
  it("checks shape and checksum, not existence", () => {
    expect(isValidRor(ROR)).toBe(true);
    expect(isValidRor(`https://ror.org/${ROR}/`)).toBe(true);
    expect(isValidRor("05dxps056")).toBe(false);
    expect(isValidRor("15dxps055")).toBe(false);
    expect(isValidRor("")).toBe(false);
    expect(normalizeRor(" HTTPS://ROR.ORG/05DXPS055 ")).toBe(ROR);
  });
});

describe("group model", () => {
  it("derives chip initials from the alias, else the name without a leading The", () => {
    expect(groupInitials("The COVIDSurg Collaborative")).toBe("CC");
    expect(groupInitials("COVIDSurg Collaborative")).toBe("CC");
    expect(groupInitials("The COVIDSurg Collaborative", " COVIDSurg ")).toBe("COVIDSurg");
    expect(groupInitials("THE Lab Study", "  ")).toBe("LS");
    expect(groupInitials("The")).toBe("The");
    expect(groupInitials("The 1970")).toBe("The");
    expect(groupInitials("Theatre Study")).toBe("TS");
    expect(groupInitials("Blythe Study")).toBe("BS");
    expect(groupInitials("123 𐐨lpha -- Beta")).toBe("𐐀B");
    expect(groupInitials(" 123 ")).toBe("123");
  });

  it("keeps a one-word or unspaced name whole as chip text", () => {
    expect(groupInitials("COVIDSurg")).toBe("COVIDSurg");
    expect(groupInitials("COVIDSurg 2020")).toBe("COVIDSurg");
    expect(groupInitials("The Lancet")).toBe("Lancet");
    expect(groupInitials("新冠协作组")).toBe("新冠协作组");
  });

  it("keeps the deprecated Author names as aliases of Person", () => {
    const ada: Author = createAuthor("Ada Lovelace");
    const person: Person = ada;
    expect(AuthorSchema).toBe(PersonSchema);
    expect(AuthorSchema.parse(person)).toEqual(ada);
  });

  it("re-points a link to a person whose id is replaced, and drops one to no row", () => {
    const [person, group] = normalizeRoster([
      createAuthor("Ada Lovelace", { id: "a b" }),
      createGroup("Group", {
        members: [
          { name: "Ada", personId: "a b" },
          { name: "Gone", personId: "gone" },
        ],
        contactId: "a b",
      }),
    ]);
    expect(person?.id).not.toBe("a b");
    expect(group).toMatchObject({
      members: [{ name: "Ada", personId: person?.id }, { name: "Gone" }],
      contactId: person?.id,
    });
  });

  it("keeps links with the first person when an invalid id is repeated, and ignores group ids", () => {
    const [, first, second, , group] = normalizeRoster([
      createGroup("Invalid Id Group", { id: "old id" }),
      createAuthor("Ada Lovelace", { id: "old id" }),
      createAuthor("Grace Hopper", { id: "old id" }),
      createGroup("Other Group", { id: "other" }),
      createGroup("Study Group", {
        members: [
          { name: "Ada", personId: "old id" },
          { name: "Other Group", personId: "other" },
        ],
        contactId: "old id",
      }),
    ]);
    expect(first?.id).not.toBe(second?.id);
    expect(group).toMatchObject({
      members: [{ name: "Ada", personId: first?.id }, { name: "Other Group" }],
      contactId: first?.id,
    });
    expect(group).not.toHaveProperty("members.1.personId");
  });

  it("drops repeated links when people are merged and keeps a contact only if the group still lists them", () => {
    const ada = createAuthor("Ada Lovelace", { id: "ada" });
    const group = createGroup("Study Group", {
      members: [
        { name: "Ada", personId: "ada" },
        { name: "Lovelace", personId: "duplicate" },
        { name: "Ghost", personId: "gone" },
        { name: "Guest" },
      ],
      contactId: "ada",
    });
    const [, relinked] = relinkGroups(
      [ada, group],
      new Map([
        ["duplicate", "ada"],
        ["gone", "missing"],
      ]),
    );
    expect(relinked).toEqual({
      ...group,
      members: [{ name: "Ada", personId: "ada" }, { name: "Lovelace" }, { name: "Ghost" }, { name: "Guest" }],
    });
    const unlistedContact = { ...group, members: [{ name: "Guest" }] };
    expect(relinkGroups([ada, unlistedContact])[1]).not.toHaveProperty("contactId");
    const unchanged = { ...group, members: [{ name: "Ada", personId: "ada" }] };
    expect(relinkGroups([ada, unchanged])[1]).toBe(unchanged);
    const grace = createAuthor("Grace Hopper", { id: "grace" });
    expect(relinkGroups([ada, unchanged, grace], new Map([["ada", "grace"]]))[1]).toBe(unchanged);
    const invalidLink = { ...unchanged, members: [{ name: "Group", personId: unchanged.id }] };
    expect(relinkGroups([ada, invalidLink])[1]).toHaveProperty("members", [{ name: "Group" }]);
  });

  it("keeps both member names and links the person once", () => {
    const group = createGroup("Study Group", {
      members: [
        { name: "Ada", personId: "ada" },
        { name: "Lovelace", personId: "ada" },
      ],
    });
    expect(group.members).toEqual([{ name: "Ada", personId: "ada" }, { name: "Lovelace" }]);
    expect(normalizeRoster([group])[0]).toHaveProperty("members", [{ name: "Ada" }, { name: "Lovelace" }]);
  });

  it("accepts a group name at the limit and caps aliases and member names at that limit", () => {
    const name = "A".repeat(MAX_AUTHOR_NAME_LENGTH);
    expect(createGroup(name, { alias: ` ${name}B `, members: [{ name: `${name}C` }] })).toMatchObject({
      name,
      alias: name,
      members: [{ name }],
    });
    expect(() => createGroup(`${name}B`)).toThrow(`Author name must be ${MAX_AUTHOR_NAME_LENGTH} characters or fewer.`);
    expect(() => createGroup("123")).toThrow("Author name must contain at least one letter.");
    expect(tryCreateGroup("123")).toEqual([]);
  });

  it("is a discriminated union on kind, and a row without kind is a person", () => {
    const group = covid();
    expect(ContributorSchema.parse(group)).toEqual(group);
    const { kind: _kind, ...legacy } = createAuthor("Ada Lovelace");
    expect(ContributorSchema.parse(legacy).kind).toBe("person");
    expect(() => ContributorSchema.parse({ ...group, ror: "05dxps056" })).toThrow();
    // A group has no ORCID iD: the schema drops one, as it drops any unknown field.
    expect(ContributorSchema.parse({ ...group, orcid: "0000-0002-1825-0097" })).not.toHaveProperty("orcid");
    expect(() => createGroup("123")).toThrow();
    expect(() => createGroup("Group", { ror: "nope" })).toThrow(/ROR/);
  });

  it("keeps the contact only while a linked member is that person", () => {
    const ada = createAuthor("Ada Lovelace", { id: "ada" });
    const group = createGroup("Group", {
      members: [{ name: "Ada Lovelace", personId: "ada" }, { name: "Alan" }],
      contactId: "ada",
    });
    expect(group.contactId).toBe("ada");
    expect(createGroup("Group", { members: [{ name: "Ada" }], contactId: "ada" }).contactId).toBeUndefined();
    // Deleting the row drops the link and keeps the name, and with the link the contact.
    const [, kept] = normalizeRoster([ada, group]);
    expect(kept).toMatchObject({ members: [{ name: "Ada Lovelace", personId: "ada" }, { name: "Alan" }] });
    const [after] = normalizeRoster([group]);
    expect(after).toMatchObject({ members: [{ name: "Ada Lovelace" }, { name: "Alan" }] });
    expect(after).not.toHaveProperty("contactId");
  });

  it("returns an unchanged roster as the same rows, groups included", () => {
    const roster = normalizeRoster([createAuthor("Ada Lovelace"), covid()]);
    expect(normalizeRoster(roster)[1]).toBe(roster[1]);
  });

  it("numbers repeated chip text instead of looping", () => {
    const [a, b] = normalizeRoster([createGroup("Alpha Beta"), createGroup("Alpha Beta")]);
    expect(a?.initials).toBe("AB");
    expect(b?.initials).toBe("AB1");
  });

  it("caps the member list", () => {
    const members = Array.from({ length: MAX_GROUP_MEMBERS + 5 }, (_, i) => ({ name: `Member ${i}` }));
    expect(createGroup("Big Group", { members }).members).toHaveLength(MAX_GROUP_MEMBERS);
  });

  it("keeps a re-imported group's links when its person takes an id already here", () => {
    const here = [createAuthor("Ada Lovelace", { id: "xada" })];
    const file = [
      createAuthor("Ada Lovelace", { id: "ada" }),
      createGroup("Group", {
        id: "g",
        members: [{ name: "Ada Lovelace", personId: "ada" }, { name: "Zed" }],
        contactId: "ada",
      }),
    ];
    const replaced = normalizeRoster(keepKnownIds(here, file));
    expect(replaced[1]).toMatchObject({ members: [{ personId: "xada" }, { name: "Zed" }], contactId: "xada" });
    const [added] = newContributors(here, file);
    expect(added).toMatchObject({ kind: "group", members: [{ personId: "xada" }, { name: "Zed" }], contactId: "xada" });
    expect(normalizeRoster([...here, ...newContributors(here, file)])[1]).toMatchObject({ contactId: "xada" });
  });

  it("never matches a person when merging an import", () => {
    const person = createAuthor("Ada Lovelace");
    const group = createGroup("Ada Lovelace");
    expect(newContributors([person], [group])).toEqual([group]);
    expect(keepKnownIds([person], [group])[0]?.id).toBe(group.id);
  });
});

describe("statements", () => {
  it("names a group by its name, or its chip text in the short formats", () => {
    const roster = [covid(), createAuthor("Ada Lovelace", { contributions: [{ role: "Software", score: 100 }] })];
    expect(generateStatement([covid()], { format: "by-author" })).toBe(
      "CRediT: The COVIDSurg Collaborative: Investigation",
    );
    expect(generateStatement(roster, { format: "by-role" })).toBe(
      "CRediT: Investigation: The COVIDSurg Collaborative; Software: Ada Lovelace",
    );
    expect(generateStatement(roster, { format: "by-author-short" })).toContain("COVIDSurg: Investigation");
  });
});

describe("pasted statements", () => {
  const roster = () =>
    normalizeRoster([createGroup("Alpha Consortium", { alias: "ALPHA" }), createAuthor("Ben Smith")]).map(
      statementAuthor,
    );

  it("matches a group on its name or alias, never on initials", () => {
    expect(parseStatement("A: Software", roster()).assignments).toEqual([]);
    expect(parseStatement("A.C.: Software", roster()).assignments).toEqual([]);
    expect(resolveInitials("S", [statementAuthor(createGroup("Study Group"))])).toBeNull();
    expect(parseStatement("Alpha Consortium: Software", roster()).assignments).toEqual([
      { author: 0, role: "Software" },
    ]);
    expect(parseStatement("ALPHA: Software; B.S.: Methodology", roster()).assignments).toEqual([
      { author: 0, role: "Software" },
      { author: 1, role: "Methodology" },
    ]);
  });

  it("normalizes a group alias and ignores an alias on a person row", () => {
    const authors = [
      { given: "", surname: "Study Group", group: true, alias: "Cafe\u0301" },
      { given: "", surname: "Darwin", alias: "ALPHA" },
    ];
    expect(parseStatement("Café: Software; ALPHA: Methodology", authors).assignments).toEqual([
      { author: 0, role: "Software" },
    ]);
    expect(statementAuthor({ name: "Darwin" })).toEqual({ given: "", surname: "" });
  });
});

describe("JSON export", () => {
  it("writes version 2 and reads a group back whole", () => {
    const roster = [createAuthor("Ada Lovelace", { id: "ada" }), covid()];
    const text = toJson(roster);
    expect(JSON.parse(text).version).toBe(2);
    expect(fromJson(text).authors).toEqual(roster);
  });

  it("still reads a version 1 file, whose rows have no kind", () => {
    const { kind: _kind, ...legacy } = createAuthor("Ada Lovelace");
    const [ada] = fromJson(JSON.stringify({ version: 1, authors: [legacy] })).authors;
    expect(ada).toMatchObject({ kind: "person", name: "Ada Lovelace" });
  });

  it("imports through importAny", async () => {
    expect((await importAny(toJson([covid()]))).authors[0]).toMatchObject({ kind: "group", ror: ROR });
  });

  it("drops a link or contact that names no person in the file", () => {
    const file = JSON.parse(toJson([createAuthor("Ada Lovelace", { id: "ada" }), covid()]));
    file.authors[1].members = [
      { name: "A", personId: "ghost" },
      { name: "Ada", personId: "ada" },
    ];
    file.authors[1].contactId = "nobody";
    const [, group] = fromJson(JSON.stringify(file)).authors;
    expect(group).toMatchObject({ members: [{ name: "A" }, { name: "Ada", personId: "ada" }] });
    expect(group).not.toHaveProperty("contactId");
    expect(group).not.toHaveProperty("members.0.personId");
  });
});

describe("share links", () => {
  it("round-trips a group in a v3 payload", () => {
    const payload = toSharePayload({ authors: [covid()] });
    expect(JSON.parse(payload).v).toBe(3);
    expect(fromSharePayload(payload).authors[0]).toEqual(covid());
  });

  it("omits an empty member list and preserves a non-author group", () => {
    const group = createGroup("Helpers", { id: "helpers", contributorType: "non-author" });
    const payload = toSharePayload({ authors: [group] });
    expect(JSON.parse(payload).a[0]).not.toHaveProperty("m");
    expect(fromSharePayload(payload).authors).toEqual([group]);
  });

  it("round-trips a contact and a member's person link", () => {
    const ada = createAuthor("Ada Lovelace", { id: "ada" });
    const group = createGroup("Group", { id: "g", members: [{ name: "Ada", personId: "ada" }], contactId: "ada" });
    expect(fromSharePayload(toSharePayload({ authors: [ada, group] })).authors[1]).toEqual(group);
  });

  it("decodes a v2 link, and refuses a bad ROR id", () => {
    const v2 = JSON.parse(toSharePayload({ authors: [createAuthor("Ada Lovelace")] }));
    v2.v = 2;
    expect(fromSharePayload(JSON.stringify(v2)).authors[0]?.name).toBe("Ada Lovelace");
    const bad = JSON.parse(toSharePayload({ authors: [covid()] }));
    bad.a[0].r = "05dxps056";
    expect(() => fromSharePayload(JSON.stringify(bad))).toThrow();
  });

  it("encodes and decodes a hash", async () => {
    const hash = await encodeShareHash({ authors: [covid()] }, "https://example.org/");
    expect((await decodeShareHash(new URL(hash).hash))?.authors).toEqual([covid()]);
  });
});

describe("JATS", () => {
  const roster = () => [covid(), createAuthor("Ada Lovelace", { contributions: [{ role: "Software", score: 100 }] })];

  it("writes a 1.3 <collab> with its members in a linked contrib-group, and reads it back", () => {
    const xml = toJats4rXml(roster());
    expect(xml).toContain('dtd-version="1.3"');
    expect(xml).toContain("<collab>The COVIDSurg Collaborative</collab>");
    expect(xml).toContain('<xref ref-type="other" rid="collab-members-1"/>');
    expect(xml).toContain('<contrib-group id="collab-members-1"');
    expect(xml).toContain('<contrib-id contrib-id-type="ror">https://ror.org/05dxps055</contrib-id>');
    expect(xml).not.toContain("collab-wrap");
    const [group, person] = fromJats4rXml(xml);
    expect(group).toMatchObject({
      kind: "group",
      name: "The COVIDSurg Collaborative",
      ror: ROR,
      membersAre: "authors",
      members: [{ name: "Ada Lovelace" }, { name: "Smith, Jones & Lee" }],
    });
    expect(group?.contributions.find((c) => c.score > 0)?.role).toBe("Investigation");
    expect(person).toMatchObject({ kind: "person", name: "Ada Lovelace" });
  });

  it("writes a 1.4 <collab-wrap>, and reads it back", () => {
    const xml = toJats4rXml(roster(), { jatsVersion: "1.4" });
    expect(xml).toContain('dtd-version="1.4"');
    expect(xml).toContain("<collab-wrap><collab-name>The COVIDSurg Collaborative</collab-name><contrib-group");
    expect(xml).not.toContain('ref-type="other"');
    const [group] = fromJats4rXml(xml);
    expect(group).toMatchObject({
      kind: "group",
      name: "The COVIDSurg Collaborative",
      members: [{ name: "Ada Lovelace" }, { name: "Smith, Jones & Lee" }],
    });
    expect(fromJats4rXml(xml)).toHaveLength(2);
  });

  it.each([
    { jatsVersion: "1.3", groupRor: ROR },
    { jatsVersion: "1.4", groupRor: ROR },
    { jatsVersion: "1.4", groupRor: undefined },
  ] as const)("keeps group and member attribution separate in JATS $jatsVersion", ({ jatsVersion, groupRor }) => {
    const group = createGroup("Methods Group", {
      ror: groupRor,
      members: [{ name: "Ada Example" }],
      contributions: [{ role: "Methodology", score: 100 }],
    });
    const xml = toJats4rXml([group], { jatsVersion }).replace(
      "<string-name>Ada Example</string-name>",
      '<contrib-id contrib-id-type="ror">https://ror.org/05a28rw58</contrib-id>' +
        '<string-name>Ada Example</string-name><role vocab="credit" vocab-term="Software">Software</role>',
    );
    const [row, ...rest] = fromJats4rXml(xml);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ kind: "group", name: "Methods Group", members: [{ name: "Ada Example" }] });
    expect(row && isGroup(row) ? row.ror : undefined).toBe(groupRor);
    expect(row?.contributions.filter((c) => c.score > 0)).toEqual([{ role: "Methodology", score: 100 }]);
  });

  it.each([false, true])("reads roles from a legacy collab (alternatives: %s)", (alternatives) => {
    const collab =
      '<collab>Example <role vocab="credit" vocab-term="Software" degree-contribution="supporting">Software</role>Group</collab>';
    const group = alternatives ? `<collab-alternatives>${collab}</collab-alternatives>` : collab;
    const xml = `<article><contrib-group><contrib>${group}<role vocab="credit">Methodology</role></contrib></contrib-group></article>`;
    const [row] = fromJats4rXml(xml);
    expect(row?.name).toBe("Example Group");
    expect(row?.contributions.filter((c) => c.score > 0)).toEqual([
      { role: "Methodology", score: 100 },
      { role: "Software", score: 33 },
    ]);
  });

  it.each(["1.3", "1.4"] as const)(
    "writes no member list or member reference for an empty group in JATS %s",
    (jatsVersion) => {
      const xml = toJats4rXml([createGroup("Study Group")], { jatsVersion });
      expect(xml).toContain(`JATS-archivearticle${jatsVersion.replace(".", "-")}-mathml3.dtd`);
      expect(xml.match(/<contrib-group\b/g)).toHaveLength(1);
      expect(xml).not.toContain('ref-type="other"');
      expect(
        new DOMParser().parseFromString(xml, "application/xml").querySelector("article-meta")?.textContent?.trim(),
      ).toBe("Study Group");
      expect(fromJats4rXml(xml)[0]).toMatchObject({ name: "Study Group", members: [] });
    },
  );

  it("reads shared JATS member lists, including structured and unstructured names", () => {
    const members = `
      <contrib><name><surname>King</surname><given-names>Martin</given-names><suffix>Jr.</suffix></name></contrib>
      <contrib><name><given-names>Ada</given-names><suffix>Jr.</suffix></name></contrib>
      <contrib><string-name>Grace Hopper</string-name></contrib>
      <contrib><name>Ada Lovelace</name></contrib>
      <contrib><collab>Nested Group</collab><xref ref-type="other" rid="reading-group"/></contrib>
      <contrib/>
    `;
    const linked = (name: string, ror: string) =>
      `<contrib><collab>${name}<xref ref-type="other" rid="members">1</xref></collab><contrib-id contrib-id-type="ror">${ror}</contrib-id></contrib>`;
    const rows = fromJats4rXml(`<article><contrib-group>
      ${linked("Study<!-- separator -->Group<contrib><string-name>Guest</string-name></contrib>", "05dxps056")}
      ${linked("Methods Group", ROR)}
      <contrib><collab>123</collab></contrib>
      <contrib><collab> </collab></contrib>
      <contrib><collab>Registry Group</collab></contrib>
      </contrib-group><contrib-group id="members">${members}</contrib-group>
      <contrib-group id="reading-group"><contrib><name><surname>Darwin</surname></name></contrib></contrib-group>
      </article>`);
    const expected = [
      { name: "Martin King Jr." },
      { name: "Ada Jr." },
      { name: "Grace Hopper" },
      { name: "Ada Lovelace" },
    ];
    expect(rows).toMatchObject([
      { kind: "group", name: "Study Group", members: expected },
      { kind: "group", name: "Methods Group", ror: ROR, members: expected },
      { kind: "group", name: "Registry Group", members: [] },
      { kind: "person", name: "Darwin" },
    ]);
    expect(rows[0]).not.toHaveProperty("ror");
    expect(rows[2]).not.toHaveProperty("ror");
  });

  it("does not count blank contribs towards the JATS member limit", () => {
    const member = "<contrib><string-name>Ada</string-name></contrib>";
    const xml = `<article><contrib><collab>Study Group</collab><contrib-group><contrib/>${member.repeat(MAX_GROUP_MEMBERS)}</contrib-group></contrib></article>`;
    expect(fromJats4rXml(xml)[0]).toHaveProperty("members.length", MAX_GROUP_MEMBERS);
  });

  it("skips an oversized JATS group without promoting a member to the roster", () => {
    const name = "A".repeat(MAX_AUTHOR_NAME_LENGTH + 1);
    const xml = `<article><contrib><collab>${name}<contrib-group><contrib><name><surname>Darwin</surname></name></contrib></contrib-group></collab></contrib></article>`;
    expect(fromJats4rXml(xml)).toEqual([]);
  });

  it("reads a group from an XML parser that only supplies its text content", () => {
    const element = {
      getAttribute: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const contrib = (collab: Pick<XmlElement, "childNodes" | "textContent">): XmlElement => ({
      ...element,
      textContent: collab.textContent,
      querySelector: (selector) =>
        selector === "collab" || selector === "collab, collab-name" ? { ...element, ...collab } : null,
    });
    const groups = [
      contrib({ textContent: "Study Group" }),
      contrib({ textContent: null }),
      contrib({ textContent: null, childNodes: [{ nodeType: 3, textContent: null }] }),
    ];
    const parser = {
      parseFromString: () => ({
        ...element,
        querySelectorAll: (selector: string) => (selector === "contrib" ? groups : []),
      }),
    };
    expect(fromJats4rXml("<article/>", { parser })).toMatchObject([{ kind: "group", name: "Study Group" }]);
  });

  it.each(["1.3", "1.4"] as const)("keeps two JATS %s member lists apart", (jatsVersion) => {
    const xml = toJats4rXml([covid(), createGroup("Beta Group", { members: [{ name: "Zed" }] })], { jatsVersion });
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    expect(
      Array.from(doc.querySelector("article-meta")?.childNodes ?? [])
        .filter((node) => node.nodeType === 3)
        .every((node) => !node.textContent?.trim()),
    ).toBe(true);
    const ids = [...xml.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(fromJats4rXml(xml).map((a) => (isGroup(a) ? a.members : []))).toEqual([
      [{ name: "Ada Lovelace" }, { name: "Smith, Jones & Lee" }],
      [{ name: "Zed" }],
    ]);
  });

  it("reads a group name with inline markup whole", () => {
    const read = (contrib: string) =>
      fromJats4rXml(
        `<article><front><article-meta><contrib-group><contrib contrib-type="author">${contrib}</contrib></contrib-group></article-meta></front></article>`,
      ).map((a) => [a.kind, a.name]);
    expect(read("<collab>The <italic>Foo</italic> Consortium</collab>")).toEqual([["group", "The Foo Consortium"]]);
    expect(read("<collab><institution>COVIDSurg</institution></collab>")).toEqual([["group", "COVIDSurg"]]);
    expect(
      read(
        '<collab-wrap><collab-name><named-content content-type="x">X</named-content> Group</collab-name><contrib-group><contrib><string-name>Ann</string-name></contrib></contrib-group></collab-wrap>',
      ),
    ).toEqual([["group", "X Group"]]);
    // Older files nest the member list in the <collab>: its names are not part of the group's.
    expect(
      read(
        "<collab>Old Group<contrib-group><contrib><string-name>Ann</string-name></contrib><aff>University</aff></contrib-group></collab>",
      ),
    ).toEqual([["group", "Old Group"]]);
  });

  it("marks a collaborator group, and a non-author one as a contributor", () => {
    const group = createGroup("Study Group", { members: [{ name: "Ana" }], contributorType: "non-author" });
    const xml = toJats4rXml([group]);
    expect(xml).toContain('<contrib contrib-type="contributor">');
    expect(xml).toContain('content-type="collaborators"');
    expect(fromJats4rXml(xml)[0]).toMatchObject({ membersAre: "collaborators", contributorType: "non-author" });
  });
});

describe("Crossref", () => {
  it("writes an <organization> and says its roles were dropped", () => {
    const xml = toCrossrefContributors([covid(), createAuthor("Ada Lovelace")]);
    expect(xml).toContain(
      '<organization sequence="first" contributor_role="author">The COVIDSurg Collaborative</organization>',
    );
    expect(xml).toContain("Roles of The COVIDSurg Collaborative dropped");
    expect(xml).toContain("Investigation");
    expect(fromCrossrefContributors(xml).map((a) => [a.kind, a.name])).toEqual([
      ["group", "The COVIDSurg Collaborative"],
      ["person", "Ada Lovelace"],
    ]);
  });

  it("writes a role-free organization without a dropped-role comment", () => {
    const xml = toCrossrefContributors([createGroup("Research Team")]);
    expect(xml.split("\n").slice(1)).toEqual([
      "<contributors>",
      '  <organization sequence="first" contributor_role="author">Research Team</organization>',
      "</contributors>",
    ]);
  });

  it("numbers an organization after the first author and lists all of its dropped roles", () => {
    const group = createGroup("Research Team", {
      contributions: [
        { role: "Investigation", score: 100 },
        { role: "Software", score: 100 },
      ],
    });
    const xml = toCrossrefContributors([createAuthor("Ada Lovelace"), group]);
    expect(xml).toContain('<organization sequence="additional" contributor_role="author">Research Team</organization>');
    expect(xml).toContain("(Investigation; Software)");
  });

  it("collapses an organization name's whitespace and skips invalid organizations", () => {
    expect(
      fromCrossrefContributors(`<contributors>
      <organization>  Research\n   Team  </organization>
      <organization>123</organization>
      <organization> </organization>
      </contributors>`),
    ).toMatchObject([{ kind: "group", name: "Research Team" }]);
  });

  it("ignores an organization with no text in an XML parser adapter", () => {
    const empty = { querySelector: () => null, querySelectorAll: () => [] };
    const organization = { ...empty, getAttribute: () => null, localName: "organization", textContent: null };
    const parser = { parseFromString: () => ({ ...empty, querySelectorAll: () => [organization] }) };
    expect(fromCrossrefContributors("<contributors/>", { parser })).toEqual([]);
  });

  it("leaves out a group credited only in the Acknowledgements, with a comment", () => {
    const xml = toCrossrefContributors([createGroup("Helpers", { contributorType: "non-author" })]);
    expect(xml).not.toContain("<organization");
    expect(xml).toContain("Left out: Helpers");
  });

  it("writes no double hyphen inside a comment, which XML forbids", () => {
    const xml = toCrossrefContributors([
      createGroup("Alpha -- Beta", { contributions: [{ role: "Software", score: 100 }] }),
      createGroup("Gamma --- Delta", { contributorType: "non-author" }),
    ]);
    const comments = [...xml.matchAll(/<!--(.*?)-->/gs)].map((match) => match[1] ?? "");
    expect(comments.join("")).toContain("Alpha - Beta");
    expect(comments.join("")).toContain("Gamma - Delta");
    expect(comments.filter((text) => text.includes("--") || text.endsWith("-"))).toEqual([]);
  });
});

describe("CodeMeta and RO-Crate", () => {
  it("writes an Organization with its alias and ROR id", () => {
    const { metadata, warnings } = toCodemeta([covid()]);
    expect(metadata.author[0]).toEqual({
      type: "Organization",
      id: `https://ror.org/${ROR}`,
      name: "The COVIDSurg Collaborative",
      alternateName: "COVIDSurg",
    });
    expect(warnings.join()).not.toContain("ROR");
  });

  it("falls back to a local id and says so when there is no ROR id", () => {
    const { metadata, warnings } = toCodemeta([
      createGroup("Study Group", { contributions: [{ role: "Software", score: 100 }] }),
    ]);
    expect(metadata.author[0]).toMatchObject({ type: "Organization", id: "#credit-matrix-person-1" });
    expect(warnings.join()).toContain("Study Group has no ROR id");
  });

  it("reads an Organization back as a group", async () => {
    const text = JSON.stringify(toCodemeta([covid()]).metadata);
    expect((await importAny(text)).authors[0]).toMatchObject({
      kind: "group",
      name: "The COVIDSurg Collaborative",
      alias: "COVIDSurg",
      ror: ROR,
    });
  });

  it("keeps the author group when CodeMeta also lists it as a contributor", async () => {
    const organization = (name: string) => ({ "@type": "Organization", name });
    const text = JSON.stringify({
      "@context": "https://w3id.org/codemeta/3.0",
      "@type": "SoftwareSourceCode",
      author: [organization("Straße Lab")],
      contributor: [organization("Straße LAB"), organization("Strasse Lab")],
    });
    const { authors } = await importAny(text);
    expect(authors).toMatchObject([
      { kind: "group", name: "Straße Lab", contributorType: "author" },
      { kind: "group", name: "Strasse Lab", contributorType: "non-author" },
    ]);
    expect(authors[0]).not.toHaveProperty("alias");
  });

  it("puts the Organization in an RO-Crate graph", () => {
    const graph = toRoCrateFragment([covid()]).metadata["@graph"];
    expect(graph.find((entry) => entry["@id"] === `https://ror.org/${ROR}`)).toMatchObject({
      "@type": "Organization",
      alternateName: "COVIDSurg",
    });
  });
});

describe("tabular formats", () => {
  it("writes the whole group name in Surname for tenzing, comma and all", () => {
    const group = createGroup("Smith, Jones & Lee Collaborative", {
      contributions: [{ role: "Software", score: 100 }],
    });
    const [header, row] = toTenzing([group]).split("\n");
    expect(header?.split(",").slice(2, 5)).toEqual(["Firstname", "Middle name", "Surname"]);
    expect(row?.startsWith('Author,1,,,"Smith, Jones & Lee Collaborative",')).toBe(true);
    expect(fromTenzing(toTenzing([group]))).toHaveLength(1);
  });

  it("round-trips a group through CSV without splitting a comma name", () => {
    const roster = [createAuthor("Ada Lovelace"), covid(), createGroup("Smith, Jones & Lee Collaborative")];
    const csv = toCsv(roster);
    const [header, person, , emptyGroup] = csv.split("\n");
    expect(header).toContain(",Kind,Alias,ROR,Members,Members are,");
    expect(person).toContain(",person,,,,,");
    expect(emptyGroup).toContain(",group,,,,collaborators,");
    const back = fromCsv(csv);
    expect(back.map((a) => [a.kind, a.name])).toEqual(roster.map((a) => [a.kind, a.name]));
    expect(back[1]).toMatchObject({
      alias: "COVIDSurg",
      ror: ROR,
      members: [{ name: "Ada Lovelace" }, { name: "Smith, Jones & Lee" }],
      membersAre: "authors",
    });
  });

  it("round-trips Members are, and never splits a member name on a semicolon", () => {
    const group = createGroup("Study Group", {
      members: [{ name: "Smith; J" }, { name: "Roe" }],
      membersAre: "authors",
    });
    expect(group.members.map((m) => m.name)).toEqual(["Smith, J", "Roe"]);
    const [back] = fromCsv(toCsv([group]));
    expect(back).toMatchObject({ membersAre: "authors", members: [{ name: "Smith, J" }, { name: "Roe" }] });
    expect(fromCsv(toCsv([createGroup("Other Group")]))[0]).toMatchObject({ membersAre: "collaborators" });
  });

  it("reads a group from a CSV with no member columns", () => {
    expect(fromCsv("Name,Kind\nStudy Group,group")).toMatchObject([
      { kind: "group", name: "Study Group", members: [], membersAre: "collaborators" },
    ]);
  });

  it("keeps the columns of a roster of people unchanged", () => {
    expect(toCsv([createAuthor("Ada Lovelace")]).split("\n")[0]).not.toContain("Kind");
  });
});

describe("front matter", () => {
  it("marks a group and keeps its alias", () => {
    expect(toQuarto([covid()])).toContain(
      '  - name: "The COVIDSurg Collaborative"\n    kind: group\n    alias: "COVIDSurg"\n',
    );
    expect(toMyst([covid()])).not.toContain("orcid");
    expect(toQuarto([createGroup("Research Team")])).not.toContain("alias:");
  });
});

it("uses a group's alias or full name on heatmap labels with acronyms off", () => {
  const plain = createGroup("Study Group");
  const svg = buildHeatmapSvg([covid(), plain], { acronyms: false });
  expect(svg).toContain(">COVIDSurg</text>");
  expect(svg).toContain(">Study Group</text>");
  expect(svg).not.toContain(`>${plain.initials}</text>`);
});
