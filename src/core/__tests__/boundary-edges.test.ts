import { afterEach, describe, expect, it } from "vitest";
import { clampScore, isValidRor, normalizeRor, ORCID_INPUT_REGEX } from "../author";
import { nameKey } from "../merge-row";
import { ORCID_CLIENT_ID, replyNonce, verifyOrcidToken } from "../orcid-proof";
import { fromBase64Url, toBase64Url } from "../share-link";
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
