import { describe, expect, it } from "vitest";
import { toJson } from "../export/json";
import { createAuthor } from "../parse-authors";
import { fromSharePayload, toSharePayload, UnsharableDraftError } from "../share-payload";

function makeAuthors() {
  return [
    createAuthor("Grace B. Hopper", {
      orcid: "0000-0002-1825-0097",
      corresponding: true,
      equalContribution: true,
      contributions: [
        { role: "Conceptualization", score: 100 },
        { role: "Software", score: 50 },
      ],
    }),
    createAuthor("Charles Darwin", {
      contributorType: "non-author",
      contributions: [{ role: "Investigation", score: 100 }],
    }),
  ];
}

describe("share payload v2", () => {
  it("keeps name parts that parsing the name would lose, and stays short when it would not", () => {
    const ana = createAuthor("Ana García López", { firstName: "Ana", middleName: "", surname: "García López" });
    const payload = toSharePayload({ authors: [ana, createAuthor("Grace Hopper")] });
    expect(JSON.parse(payload).a.map((entry: { p?: string[] }) => entry.p)).toEqual([
      ["Ana", "", "García López"],
      undefined,
    ]);
    expect(fromSharePayload(payload).authors[0]).toMatchObject({
      firstName: "Ana",
      middleName: "",
      surname: "García López",
    });

    const forged = JSON.parse(payload);
    forged.a[0].p = ["Evil", "", "Mallory"];
    expect(fromSharePayload(JSON.stringify(forged)).authors[0]).toMatchObject({ surname: "López" });

    // The sign-in nonce hashes the payload without the token, so the parts are signed too.
    const reply = { authors: [ana], claimId: ana.id, sourceDraftId: "draft-1", reply: true };
    expect(fromSharePayload(toSharePayload({ ...reply, idToken: "a.b.c" })).signIn?.payload).toBe(
      toSharePayload(reply),
    );
  });

  it("round-trips authors with their stable ids, title, claim, source draft, and reply flag", () => {
    const authors = makeAuthors();
    const charles = authors[1];
    if (!charles) throw new Error("expected Charles");
    const restored = fromSharePayload(
      toSharePayload({
        authors,
        title: "Trust in electric eels",
        claimId: charles.id,
        sourceDraftId: "11111111-2222-3333-4444-555555555555",
        reply: true,
      }),
    );

    expect(restored.authors.map((a) => a.id)).toEqual([charles.id]);
    expect(restored.title).toBe("Trust in electric eels");
    expect(restored.claimId).toBe(charles.id);
    expect(restored.sourceDraftId).toBe("11111111-2222-3333-4444-555555555555");
    expect(restored.reply).toBe(true);
  });

  it("holds only the claimed contributor's row on a claim link, never the rest of the roster", () => {
    const authors = makeAuthors();
    const grace = authors[0];
    if (!grace) throw new Error("expected Grace");
    const payload = toSharePayload({ authors, claimId: grace.id, sourceDraftId: "draft-1" });

    expect(payload).not.toContain("Charles Darwin");
    const restored = fromSharePayload(payload);
    expect(restored.authors.map((a) => a.name)).toEqual(["Grace B. Hopper"]);
    expect(restored.authors[0]?.orcid).toBe("0000-0002-1825-0097");
    expect(restored.claimId).toBe(grace.id);
  });

  it("still opens a full-roster claim link from before claims were trimmed", () => {
    const authors = makeAuthors();
    const raw = JSON.parse(toSharePayload({ authors }));
    const restored = fromSharePayload(JSON.stringify({ ...raw, c: authors[1]?.id, d: "draft-1" }));
    expect(restored.authors).toHaveLength(2);
    expect(restored.claimId).toBe(authors[1]?.id);
  });

  it("round-trips a plain share with no claim, no source, no reply", () => {
    const restored = fromSharePayload(toSharePayload({ authors: makeAuthors() }));
    expect(restored.claimId).toBeNull();
    expect(restored.sourceDraftId).toBeNull();
    expect(restored.reply).toBe(false);
    expect(restored.title).toBe("");
    expect(restored.authors[1]?.contributorType).toBe("non-author");
    expect(restored.authors[0]?.corresponding).toBe(true);
  });

  it("sends a blank ask with the row's scores zeroed, and says when it was sent", () => {
    const authors = makeAuthors();
    const grace = authors[0];
    if (!grace) throw new Error("expected Grace");
    const sentAt = 1_760_000_000_000;
    const payload = toSharePayload({ authors, claimId: grace.id, sourceDraftId: "draft-1", blank: true, sentAt });

    expect(JSON.parse(payload)).toMatchObject({ b: 1, w: sentAt });
    const restored = fromSharePayload(payload);
    expect(restored.blank).toBe(true);
    expect(restored.sentAt).toBe(sentAt);
    expect(restored.authors[0]?.contributions.every((c) => c.score === 0)).toBe(true);
    expect(restored.authors[0]?.orcid).toBe(grace.orcid);
  });

  it("keeps the guess on a pre-filled ask", () => {
    const authors = makeAuthors();
    const grace = authors[0];
    if (!grace) throw new Error("expected Grace");
    const restored = fromSharePayload(
      toSharePayload({ authors, claimId: grace.id, sourceDraftId: "draft-1", sentAt: 5 }),
    );
    expect(restored.blank).toBe(false);
    expect(restored.sentAt).toBe(5);
    expect(restored.authors[0]?.contributions.find((c) => c.role === "Conceptualization")?.score).toBe(100);
  });

  it("never blanks a share that is not addressed to anyone", () => {
    const payload = toSharePayload({ authors: makeAuthors(), blank: true });
    expect(JSON.parse(payload)).not.toHaveProperty("b");
    expect(fromSharePayload(payload).authors[0]?.contributions.some((c) => c.score > 0)).toBe(true);
  });

  it("reads a link from before blank asks and send times as pre-filled and undated", () => {
    // Frozen: the shape v0.6.0 wrote, with no `b` or `w`.
    const old =
      '{"v":2,"d":"draft-1","c":"grace-1","a":[{"i":"grace-1","n":"Grace Hopper","s":[100,0,0,0,0,0,0,0,0,0,0,0,0,0]}]}';
    const restored = fromSharePayload(old);
    expect(restored.blank).toBe(false);
    expect(restored.sentAt).toBeNull();
    expect(restored.yesNo).toBe(false);
    expect(restored.authors[0]?.contributions[0]?.score).toBe(100);
  });

  it("says when the asker works in yes/no mode, on a claim only", () => {
    const authors = makeAuthors();
    const grace = authors[0];
    if (!grace) throw new Error("expected Grace");
    const ask = toSharePayload({ authors, claimId: grace.id, sourceDraftId: "draft-1", yesNo: true });
    expect(JSON.parse(ask)).toMatchObject({ y: 1 });
    expect(fromSharePayload(ask).yesNo).toBe(true);
    expect(JSON.parse(toSharePayload({ authors, yesNo: true }))).not.toHaveProperty("y");
  });

  it("rejects a v1 payload outright", () => {
    expect(() => fromSharePayload(JSON.stringify({ v: 1, a: [{ n: "Grace Hopper", s: [] }] }))).toThrow();
  });

  it("refuses to write a link its reader would reject", () => {
    const authors = makeAuthors();
    const draft = "11111111-2222-3333-4444-555555555555";
    // A fresh makeAuthors() call mints other ids, so this claim names nobody here.
    const absent = makeAuthors()[0]?.id;
    for (const input of [
      { authors, claimId: absent, sourceDraftId: draft },
      { authors, claimId: authors[0]?.id },
      { authors, sentAt: -1 },
      { authors, reply: true },
    ]) {
      expect(() => toSharePayload(input)).toThrow(UnsharableDraftError);
    }
    const grace = createAuthor("Grace Hopper");
    expect(() => toSharePayload({ authors: [grace], claimId: grace.id })).toThrow(
      "This draft cannot be shared as a link: claim without source draft.",
    );
    expect(new UnsharableDraftError("x").name).toBe("UnsharableDraftError");
    // Whatever it does write, it reads back.
    const ok = { authors, claimId: authors[0]?.id, sourceDraftId: draft, sentAt: 0, reply: true };
    expect(fromSharePayload(toSharePayload(ok))).toMatchObject({ claimId: authors[0]?.id, sentAt: 0, reply: true });
  });

  it("rejects a claim without a source draft, and a reply without a claim", () => {
    const authors = makeAuthors();
    const raw = JSON.parse(toSharePayload({ authors }));
    expect(() => fromSharePayload(JSON.stringify({ ...raw, c: authors[0]?.id }))).toThrow();
    expect(() => fromSharePayload(JSON.stringify({ ...raw, r: 1 }))).toThrow();
  });

  it("rejects a claim on a roster that does not hold the claimed contributor", () => {
    const raw = JSON.parse(toSharePayload({ authors: makeAuthors() }));
    const claim = { ...raw, c: "someone-else", d: "11111111-2222-3333-4444-555555555555" };
    expect(() => fromSharePayload(JSON.stringify(claim))).toThrow();
  });

  it("rejects an ORCID sign-in on a link that is not a reply", () => {
    const authors = makeAuthors();
    const raw = JSON.parse(
      toSharePayload({ authors, claimId: authors[0]?.id, sourceDraftId: "11111111-2222-3333-4444-555555555555" }),
    );
    expect(() => fromSharePayload(JSON.stringify({ ...raw, k: "token" }))).toThrow();
  });

  it("round-trips the equal contribution and corresponding markers", () => {
    const [grace, charles] = fromSharePayload(toSharePayload({ authors: makeAuthors() })).authors;
    expect([grace?.equalContribution, grace?.corresponding]).toEqual([true, true]);
    expect([charles?.equalContribution, charles?.corresponding]).toEqual([false, false]);
  });

  it("rejects duplicate contributor ids", () => {
    const raw = JSON.parse(toSharePayload({ authors: makeAuthors() }));
    raw.a[1].i = raw.a[0].i;
    expect(() => fromSharePayload(JSON.stringify(raw))).toThrow();
  });

  it("clamps a hand-edited score rather than trusting it", () => {
    const raw = JSON.parse(toSharePayload({ authors: makeAuthors() }));
    raw.a[0].s = [900, -5, 50.4];
    const restored = fromSharePayload(JSON.stringify(raw));
    const scores = restored.authors[0]?.contributions ?? [];
    expect(scores[0]?.score).toBe(100);
    expect(scores[1]?.score).toBe(0);
    expect(scores[2]?.score).toBe(50);
  });

  it("is much smaller than the JSON export it replaces", () => {
    const authors = Array.from({ length: 10 }, (_, i) =>
      createAuthor(`Author ${i} Name`, { contributions: [{ role: "Software", score: 66 }] }),
    );
    expect(toSharePayload({ authors }).length).toBeLessThan(toJson(authors).length / 4);
  });

  it("gives contributors unique initials, as the workspace does", () => {
    // Both parse to "AL".
    const authors = [createAuthor("Ada Lovelace"), createAuthor("Antoine Lavoisier")];
    const restored = fromSharePayload(toSharePayload({ authors }));
    expect(restored.authors.map((a) => a.initials)).toEqual(["AL", "ALa"]);
  });
});

describe("share payload title", () => {
  it("cuts a long title without splitting an emoji in half", () => {
    const title = `${"a".repeat(499)}😀`;
    const { t } = JSON.parse(toSharePayload({ authors: makeAuthors(), title }));
    expect(t).toBe("a".repeat(499));
  });

  it("keeps an emoji that is not at the cut", () => {
    const title = `😀${"a".repeat(600)}`;
    const { t } = JSON.parse(toSharePayload({ authors: makeAuthors(), title }));
    expect(t).toBe(`😀${"a".repeat(498)}`);
  });

  it("trims the title, and leaves out one that is only spaces", () => {
    expect(fromSharePayload(toSharePayload({ authors: makeAuthors(), title: "  Eels  " })).title).toBe("Eels");
    expect(JSON.parse(toSharePayload({ authors: makeAuthors(), title: "   " }))).not.toHaveProperty("t");
  });
});

describe("share payload envelope validation", () => {
  const base = { v: 2, a: [{ i: "grace", n: "Grace Hopper", s: [100] }] };
  // Raw JSON text, so values JSON.stringify cannot write (1e400 parses to Infinity) reach the parser.
  const withKey = (key: string, raw: string) => `${JSON.stringify(base).slice(0, -1)},"${key}":${raw}}`;

  it.each([
    ["b: 2", withKey("b", "2")],
    ['y: "1"', withKey("y", '"1"')],
    ["w: -1", withKey("w", "-1")],
    ['w: "x"', withKey("w", '"x"')],
    ["w: null", withKey("w", "null")],
    ["w: 1e400 (Infinity)", withKey("w", "1e400")],
  ])("refuses %s", (_, json) => {
    expect(() => fromSharePayload(json)).toThrow();
  });

  it("decodes a far-future sentAt as it stands", () => {
    // The payload keeps it; askStep clamps a reply's send time to when it
    // arrived, so a hand-edited future w cannot make later replies stale.
    const farFuture = Date.UTC(3000, 0, 1);
    expect(fromSharePayload(withKey("w", String(farFuture))).sentAt).toBe(farFuture);
  });
});

describe("share payload name parts and refusals", () => {
  const partsOf = (author: ReturnType<typeof createAuthor>) =>
    JSON.parse(toSharePayload({ authors: [author] })).a[0].p as string[] | undefined;

  it("carries the parts when any one of them differs from what the name parses to", () => {
    // "Ana Maria Lopez" parses as Ana / Maria / Lopez.
    const same = { firstName: "Ana", middleName: "Maria", surname: "Lopez" };
    expect(partsOf(createAuthor("Ana Maria Lopez", same))).toBeUndefined();
    // Every part sits inside the name, so the reader keeps the split and the link round-trips.
    const cases = [
      ["Ana Maria Lopez", { ...same, firstName: "Ana Maria", middleName: "" }, ["Ana Maria", "", "Lopez"]],
      ["Ana Maria Lopez", { ...same, middleName: "Mar" }, ["Ana", "Mar", "Lopez"]],
      ["Ana Maria Lopez", { ...same, surname: "Maria Lopez" }, ["Ana", "Maria", "Maria Lopez"]],
      // Only the given name differs from what the name parses to.
      ["Ana Lopez", { firstName: "An", middleName: "", surname: "Lopez" }, ["An", "", "Lopez"]],
      // Parts saved before run-together initials were split span the dots.
      ["J.R.R. Tolkien", { firstName: "JRR", middleName: "", surname: "Tolkien" }, ["JRR", "", "Tolkien"]],
    ] as const;
    for (const [name, parts, expected] of cases) {
      const author = createAuthor(name, parts);
      expect(partsOf(author)).toEqual(expected);
      const [back] = fromSharePayload(toSharePayload({ authors: [author] })).authors;
      expect([back?.firstName, back?.middleName, back?.surname]).toEqual(expected);
    }
  });

  it("ignores link parts that have no surname or are not found in the name", () => {
    const read = (p: string[]) => {
      const json = JSON.stringify({ v: 2, a: [{ i: "abc", n: "Ana Lopez", p, s: [] }] });
      const [ana] = fromSharePayload(json).authors;
      return [ana?.firstName, ana?.middleName, ana?.surname];
    };
    expect(read(["Ana", "", "Lopez"])).toEqual(["Ana", "", "Lopez"]);
    expect(read(["Ana", "", ""])).toEqual(["Ana", "", "Lopez"]);
    expect(read(["Ana", "", "Smith"])).toEqual(["Ana", "", "Lopez"]);
    expect(read(["Eve", "", "Lopez"])).toEqual(["Ana", "", "Lopez"]);
    expect(read(["AnaL", "", "opez"])).toEqual(["Ana", "", "Lopez"]);
  });
});
