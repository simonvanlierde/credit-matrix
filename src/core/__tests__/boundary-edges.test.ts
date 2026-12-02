import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampScore,
  GroupSchema,
  isUsableAuthorName,
  isValidOrcid,
  isValidRor,
  normalizeOrcid,
  normalizeRor,
  ORCID_INPUT_REGEX,
  ORCID_REGEX,
  PersonSchema,
} from "../author";
import { keepKnownIds, nameKey } from "../merge-row";
import { fetchOrcidKeys, ORCID_CLIENT_ID, replyNonce, verifyOrcidToken } from "../orcid-proof";
import { createAuthor } from "../parse-authors";
import { decodeShareHash, encodeShareHash, fromBase64Url, toBase64Url } from "../share-link";
import { testIssuer } from "./orcid-test-issuer";

describe("nameKey", () => {
  it("trims, collapses runs of whitespace and ignores case", () => {
    expect(nameKey("  Ada \t  LOVELACE ")).toBe("ada lovelace");
  });
});

describe("author normalizers", () => {
  it("strips a ror.org address, a trailing slash and case", () => {
    for (const pasted of [
      "https://ror.org/05DXPS055/",
      "http://www.ror.org/05dxps055",
      "ROR.ORG/05dxps055",
      " 05DXPS055 ",
    ])
      expect(normalizeRor(pasted)).toBe("05dxps055");
  });

  it("anchors the ROR shape at both ends", () => {
    expect(isValidRor("05dxps055")).toBe(true);
    for (const bad of ["105dxps055", "05dxps0555", "05dxps05", "x05dxps055"]) expect(isValidRor(bad)).toBe(false);
  });

  it("anchors the ORCID input shape at both ends", () => {
    for (const bad of ["x0000-0002-1825-0097", "0000-0002-1825-0097x", "ftp://orcid.org/0000-0002-1825-0097"])
      expect(ORCID_INPUT_REGEX.test(bad)).toBe(false);
  });

  it("scores a non-finite number as 0, infinities included", () => {
    expect([
      clampScore(Number.NaN),
      clampScore(Number.POSITIVE_INFINITY),
      clampScore(Number.NEGATIVE_INFINITY),
    ]).toEqual([0, 0, 0]);
  });
});

describe("base64url without the native methods", () => {
  const proto = Uint8Array.prototype as unknown as { toBase64?: unknown };
  const ctor = Uint8Array as unknown as { fromBase64?: unknown };
  const saved = { to: proto.toBase64, from: ctor.fromBase64 };
  afterEach(() => {
    Object.defineProperty(proto, "toBase64", { value: saved.to, configurable: true, writable: true });
    Object.defineProperty(ctor, "fromBase64", { value: saved.from, configurable: true, writable: true });
  });

  it("falls back to btoa and atob with the same output", () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0xfe, 0x01, 0x02, 0x3e, 0x3f]);
    const native = toBase64Url(bytes);
    Object.defineProperty(proto, "toBase64", { value: undefined, configurable: true, writable: true });
    Object.defineProperty(ctor, "fromBase64", { value: undefined, configurable: true, writable: true });
    for (const sample of [bytes, bytes.slice(0, 5), bytes.slice(0, 4)]) {
      const encoded = toBase64Url(sample);
      expect(encoded).toBe(Buffer.from(sample).toString("base64url"));
      expect([...fromBase64Url(encoded)]).toEqual([...sample]);
    }
    expect(toBase64Url(bytes)).toBe(native);
  });
});

describe("verifyOrcidToken clock window", () => {
  const NOW = Date.UTC(2026, 0, 1);
  const SKEW = 60_000;
  const iat = Math.floor(NOW / 1000);
  const exp = iat + 600;

  it("accepts the skew edges and refuses one millisecond past them", async () => {
    const { keys, sign } = await testIssuer(NOW);
    const token = await sign({ iat, exp, nonce: await replyNonce("") });
    const at = (now: number) => verifyOrcidToken(token, { payload: "", keys, now });
    expect(await at(exp * 1000 + SKEW)).not.toBeNull();
    expect(await at(exp * 1000 + SKEW + 1)).toBeNull();
    expect(await at(iat * 1000 - SKEW)).not.toBeNull();
    expect(await at(iat * 1000 - SKEW - 1)).toBeNull();
  });

  it("takes the audience as a string or a list, and the name from either part", async () => {
    const { keys, sign } = await testIssuer(NOW);
    const nonce = await replyNonce("");
    const check = async (claims: Record<string, unknown>) =>
      verifyOrcidToken(await sign({ nonce, ...claims }), { payload: "", keys });
    expect(await check({ aud: [ORCID_CLIENT_ID, "other"] })).not.toBeNull();
    expect(await check({ aud: ["other"] })).toBeNull();
    expect(await check({ aud: "other" })).toBeNull();
    expect((await check({ family_name: undefined }))?.name).toBe("Charles");
    expect((await check({ given_name: undefined }))?.name).toBe("Darwin");
    expect(await check({ given_name: undefined, family_name: undefined })).not.toHaveProperty("name");
  });

  it("refuses a token with too few or too many parts", async () => {
    const { keys, sign } = await testIssuer(NOW);
    const token = await sign({ nonce: await replyNonce("") });
    const [head = "", body = ""] = token.split(".");
    for (const bad of [head, `${head}.${body}`, `${head}..${token.split(".")[2]}`, `${token}.extra`])
      expect(await verifyOrcidToken(bad, { payload: "", keys })).toBeNull();
  });
});

describe("author schema defaults and messages", () => {
  const person = {
    kind: "person",
    name: "Ada Lovelace",
    firstName: "Ada",
    middleName: "",
    surname: "Lovelace",
    initials: "AL",
    contributions: [],
  };

  it("fills a group's defaults", () => {
    const group = GroupSchema.parse({
      kind: "group",
      name: "COVIDSurg Collaborative",
      initials: "CC",
      contributions: [],
    });
    expect(group).toMatchObject({ members: [], membersAre: "collaborators", contributorType: "author" });
  });

  it("keeps a group's members-are choice", () => {
    const input = { kind: "group", name: "Team", initials: "T", contributions: [] };
    expect(GroupSchema.parse({ ...input, membersAre: "authors" }).membersAre).toBe("authors");
  });

  it("names the field that failed in the error text", () => {
    const message = (schema: { safeParse: (value: unknown) => { error?: { message: string } } }, value: unknown) =>
      schema.safeParse(value).error?.message;
    expect(
      message(GroupSchema, { kind: "group", name: "Team", initials: "T", contributions: [], ror: "nope" }),
    ).toContain("Invalid ROR id.");
    expect(message(PersonSchema, { ...person, orcid: "0000-0002-1825-0098" })).toContain("Invalid ORCID iD.");
    expect(message(GroupSchema, { kind: "group", name: "1234", initials: "T", contributions: [] })).toContain(
      "at least one letter",
    );
  });

  it("fills a person's contributor type", () => {
    expect(PersonSchema.safeParse(person).data?.contributorType).toBe("author");
  });
});

describe("author normalizers, anchors", () => {
  it("strips the address only at the start and the slash only at the end", () => {
    expect(normalizeOrcid("see orcid.org/0000-0002-1825-0097")).toBe("SEE ORCID.ORG/0000-0002-1825-0097");
    expect(normalizeOrcid("0000/0002")).toBe("0000/0002");
    expect(normalizeRor("see ror.org/05dxps055")).toBe("see ror.org/05dxps055");
    expect(normalizeRor("05/dxps055")).toBe("05/dxps055");
  });

  it("accepts http and https ORCID addresses and rejects trailing digits", () => {
    expect(ORCID_INPUT_REGEX.test("http://orcid.org/0000-0002-1825-0097")).toBe(true);
    expect(ORCID_REGEX.test("0000-0002-1825-00977")).toBe(false);
    expect(isValidOrcid("0000-0002-1825-00977")).toBe(false);
  });

  it("trims a name before it counts as a bare ORCID iD", () => {
    expect(isUsableAuthorName(" 0000-0002-1825-0097 ")).toBe(true);
  });
});

describe("keepKnownIds ordering", () => {
  const O = "0000-0002-1825-0097";
  const row = (name: string, orcid?: string) =>
    createAuthor(name, { ...(orcid ? { orcid } : {}), contributions: [{ role: "Software", score: 100 }] });

  it("gives an ORCID match the row's id before a name match on an earlier row", () => {
    const [byName, byOrcid] = [row("Ada Lovelace"), row("Zed Other", O)];
    const [mapped] = keepKnownIds([byName, byOrcid], [row("Ada Lovelace", O)]);
    expect(mapped?.id).toBe(byOrcid.id);
  });

  it("leaves a row that already has a known id to that id", () => {
    const [ada, bob] = [row("Ada Lovelace"), row("Bob Other")];
    const [mapped] = keepKnownIds([ada, bob], [{ ...row("Bob Other"), id: ada.id }]);
    expect(mapped?.id).toBe(ada.id);
  });
});

describe("verifyOrcidToken keys and audience", () => {
  it("stops at the first key that verifies, and honours a key id", async () => {
    const { keys, sign } = await testIssuer();
    const other = await testIssuer();
    const nonce = await replyNonce("");
    const unnamed = await sign({ nonce }, { kid: undefined });
    expect(await verifyOrcidToken(unnamed, { payload: "", keys: [...keys, ...other.keys] })).not.toBeNull();
    const named = await sign({ nonce });
    const renamed = keys.map((key) => ({ ...key, kid: "another" }));
    expect(await verifyOrcidToken(named, { payload: "", keys: renamed })).toBeNull();
  });

  it("skips a key that is not RSA, whatever its key id", async () => {
    const { keys, sign } = await testIssuer();
    const token = await sign({ nonce: await replyNonce("") }, { kid: undefined });
    const keySet = [{ kty: "EC", kid: "other" }, ...keys];
    expect(await verifyOrcidToken(token, { payload: "", keys: keySet })).not.toBeNull();
  });

  it("does not match the client id inside a longer audience string", async () => {
    const { keys, sign } = await testIssuer();
    const token = await sign({ nonce: await replyNonce(""), aud: `x${ORCID_CLIENT_ID}x` });
    expect(await verifyOrcidToken(token, { payload: "", keys })).toBeNull();
  });

  it("refuses a key set whose keys lack a string key type", async () => {
    const body = JSON.stringify({ keys: [{ kty: 1 }] });
    expect(await fetchOrcidKeys(vi.fn<typeof fetch>().mockResolvedValue(new Response(body)))).toBeNull();
  });
});

describe("decodeShareHash prefix", () => {
  it("reads only a #s= fragment", async () => {
    const url = await encodeShareHash({ authors: [createAuthor("Ada Lovelace")] });
    const hash = url.slice(url.indexOf("#"));
    expect(await decodeShareHash(hash)).not.toBeNull();
    expect(await decodeShareHash(hash.replace("#s=", "#x="))).toBeNull();
  });
});
