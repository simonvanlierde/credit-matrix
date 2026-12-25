import Ajv from "ajv/dist/2020";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as StatusBanner from "@/components/StatusBanner";
import {
  type Contributor,
  CREDIT_ROLES,
  createAuthor,
  encodeShareHash,
  MAX_AUTHORS,
  MAX_IMPORT_BYTES,
  STATEMENT_FORMATS,
  toCrossrefContributors,
  toCsv,
  toJats4rXml,
  toJson,
  toTenzing,
} from "@/core";
import { applyPatch, askStep } from "@/core/ask";
import { LEVEL_SCORE } from "@/core/author";
import contributorsSchema from "@/core/contributors.schema.json";
import { rolesPayload } from "@/core/credit-roles";
import * as i18n from "@/core/i18n";
import { fetchOrcidKeys } from "@/core/orcid-proof";
import type { Translate } from "@/lib/apply-import";
import { convertCitation } from "@/lib/citation-import";
import * as store from "@/store/contribution-store";
import { useContributionStore } from "@/store/contribution-store";
import { buildWebMcpTools, type ModelContext, type ModelContextTool, registerWebMcpTools } from "./webmcp";

vi.mock("@/core/orcid-proof", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/orcid-proof")>()),
  fetchOrcidKeys: vi.fn(),
}));
vi.mock("@/lib/citation-import", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/citation-import")>()),
  convertCitation: vi.fn(),
}));

const ajv = new Ajv({ strict: false });
const validateContributors = ajv.compile(contributorsSchema);

const t: Translate = (key, values) => (values ? `${key}:${JSON.stringify(values)}` : key);

function getTool(name: string): ModelContextTool {
  const tool = buildWebMcpTools(t).find((item) => item.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

function setScore(author: Contributor, roleIndex: number, score: number): void {
  const entry = author.contributions[roleIndex];
  if (entry) entry.score = score;
}

function makeStandIn() {
  const tools = new Map<string, ModelContextTool>();
  const refused: string[] = [];
  const modelContext: ModelContext = {
    registerTool: (tool, { signal } = {}) => {
      if (signal?.aborted || tools.has(tool.name)) {
        refused.push(tool.name);
        return Promise.reject(new DOMException(`refused ${tool.name}`, "InvalidStateError"));
      }
      tools.set(tool.name, tool);
      signal?.addEventListener("abort", () => tools.delete(tool.name));
      return Promise.resolve();
    },
  };
  return { tools, refused, modelContext };
}

beforeEach(async () => {
  localStorage.clear();
  await useContributionStore.persist.rehydrate();
  useContributionStore.getState().deleteAllDrafts();
  vi.mocked(fetchOrcidKeys).mockResolvedValue([]);
});

/** A JSON export whose one reply carries an ORCID sign-in that no ORCID key signed. */
function forgedReplyExport(): string {
  const now = Date.UTC(2026, 9, 18, 12);
  const authors = [
    createAuthor("Charles Darwin", { id: "charles", contributions: [{ role: "Software", score: 100 }] }),
  ];
  const state = { authors, asks: {} };
  const step = askStep(state, {
    kind: "reply",
    contributorId: "charles",
    row: createAuthor("Charles Darwin", { id: "charles", contributions: [{ role: "Investigation", score: 100 }] }),
    sentAt: now,
    at: now + 1,
    orcid: {
      orcid: "0000-0002-1825-0097",
      name: "Charles Darwin",
      issuedAt: now,
      token: "forged.not.signed",
      payload: "x",
    },
  });
  const applied = applyPatch(state, step.patch);
  return toJson([...applied.authors], { asks: applied.asks });
}

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "modelContext");
  Reflect.deleteProperty(navigator, "modelContext");
});

describe("registerWebMcpTools", () => {
  it("registers all five tools on document.modelContext once and unregisters on abort", async () => {
    const { tools, refused, modelContext } = makeStandIn();
    Object.defineProperty(document, "modelContext", { value: modelContext, configurable: true });
    const ac = new AbortController();

    registerWebMcpTools({ signal: ac.signal, t });
    await Promise.resolve();

    expect([...tools.keys()]).toEqual(["list_roles", "get_matrix", "import_contributors", "set_role", "get_statement"]);
    expect(refused).toEqual([]);

    // Re-registering without tearing down is refused quietly by the stand-in.
    registerWebMcpTools({ signal: ac.signal, t });
    await Promise.resolve();
    expect(refused).toHaveLength(5);

    ac.abort();
    expect(tools.size).toBe(0);

    // Already-aborted signal does not attempt registration.
    const before = refused.length;
    registerWebMcpTools({ signal: ac.signal, t });
    expect(refused.length).toBe(before);
  });

  it("falls back to navigator.modelContext, and prefers document.modelContext when both exist", () => {
    const onNavigator = makeStandIn();
    Object.defineProperty(navigator, "modelContext", { value: onNavigator.modelContext, configurable: true });
    registerWebMcpTools({ signal: new AbortController().signal, t });
    expect(onNavigator.tools.size).toBe(5);

    const onDocument = makeStandIn();
    const fallback = makeStandIn();
    Object.defineProperty(document, "modelContext", { value: onDocument.modelContext, configurable: true });
    Object.defineProperty(navigator, "modelContext", { value: fallback.modelContext, configurable: true });
    registerWebMcpTools({ signal: new AbortController().signal, t });
    expect(onDocument.tools.size).toBe(5);
    expect(fallback.tools.size).toBe(0);
  });

  it("keeps registering after a tool is refused with a synchronous throw", () => {
    const got: string[] = [];
    const modelContext: ModelContext = {
      registerTool: (tool) => {
        if (tool.name === "get_matrix") throw new DOMException("duplicate", "InvalidStateError");
        got.push(tool.name);
      },
    };
    Object.defineProperty(document, "modelContext", { value: modelContext, configurable: true });
    expect(() => registerWebMcpTools({ signal: new AbortController().signal, t })).not.toThrow();
    expect(got).toEqual(["list_roles", "import_contributors", "set_role", "get_statement"]);
  });

  it("is a no-op when no model context is present", () => {
    const ac = new AbortController();
    expect(() => registerWebMcpTools({ signal: ac.signal, t })).not.toThrow();
  });
});

describe("tool input", () => {
  // The browser does not check inputSchema, so each tool checks it.
  const cases: [string, Record<string, unknown>, string][] = [
    ["list_roles", { extra: 1 }, 'Unknown input "extra". This tool takes no input.'],
    ["get_matrix", { format: "json" }, 'Unknown input "format"'],
    ["import_contributors", { text: "Ada", mod: "add" }, 'Unknown input "mod". This tool takes text, mode.'],
    ["import_contributors", { text: 123 }, "text must be a string."],
    ["import_contributors", { mode: "add" }, "text is required."],
    ["import_contributors", { text: "Ada", mode: 1 }, "mode must be a string."],
    ["set_role", { author: "Ada", role: "Software" }, "level is required."],
    ["set_role", { author: "Ada", role: 42, level: "lead" }, "role must be a string."],
    ["get_statement", { showLevels: "yes" }, "showLevels must be a boolean."],
    ["get_statement", { separateAcknowledgements: 0 }, "separateAcknowledgements must be a boolean."],
    ["get_statement", { format: "by-role", locale: "de" }, 'Unknown input "locale"'],
  ];
  it.each(cases)("%s refuses %j", async (name, input, message) => {
    await expect(getTool(name).execute(input)).rejects.toThrow(message);
  });

  it("refuses input that is not an object", async () => {
    await expect(getTool("get_matrix").execute([] as never)).rejects.toThrow("Input must be an object.");
  });

  it("states a type for every property it declares", () => {
    for (const tool of buildWebMcpTools(t)) {
      const { properties } = tool.inputSchema as { properties: Record<string, { type?: string }> };
      for (const [key, property] of Object.entries(properties))
        expect(property.type, `${tool.name}.${key}`).toBeTruthy();
    }
  });
});

describe("list_roles", () => {
  it("returns the CLI's roles payload plus the 4 levels, with readOnlyHint", async () => {
    const tool = getTool("list_roles");
    expect(tool.annotations).toEqual({ readOnlyHint: true });
    const result = (await tool.execute()) as {
      schema_version: number;
      roles: { name: string; id: string; description: string; url: string }[];
      levels: { name: string; score: number }[];
    };
    expect(JSON.parse(JSON.stringify(result))).toMatchObject(JSON.parse(JSON.stringify(rolesPayload())));
    expect(result.schema_version).toBe(1);
    expect(result.roles).toHaveLength(CREDIT_ROLES.length);
    expect(result.roles[0]?.name).toBe("Conceptualization");
    expect(result.levels).toEqual(Object.entries(LEVEL_SCORE).map(([name, score]) => ({ name, score })));
  });

  it("rejects with an AbortError when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    for (const tool of buildWebMcpTools(t)) {
      await expect(tool.execute({}, { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
    }
  });
});

describe("get_matrix", () => {
  it("returns JSON export matching contributors.schema.json with readOnlyHint and untrustedContentHint", async () => {
    const tool = getTool("get_matrix");
    expect(tool.annotations).toEqual({ readOnlyHint: true, untrustedContentHint: true });

    const grace = createAuthor("Grace B. Hopper");
    setScore(grace, 0, 100);
    useContributionStore.getState().loadAuthors([grace]);
    useContributionStore.getState().setToolchain("quarto");

    const result = await tool.execute();
    expect(validateContributors(result)).toBe(true);
    expect((result as { version: number; authors: { name: string }[]; toolchain: string }).version).toBe(2);
    expect((result as { authors: { name: string }[] }).authors[0]?.name).toBe("Grace B. Hopper");
  });
});

describe("import_contributors", () => {
  it("imports every supported format into an empty draft (names, CSV, JSON, Crossref, Tenzing, JATS XML, CFF)", async () => {
    const tool = getTool("import_contributors");
    expect(tool.annotations).toEqual({ consequentialHint: true, untrustedContentHint: true });

    const ada = createAuthor("Ada Lovelace");
    setScore(ada, 8, 100); // Software
    const charles = createAuthor("Charles Babbage");
    setScore(charles, 0, 66); // Conceptualization

    // The converter runs in a worker; the tool must hand CFF to it, as the import dialog does.
    vi.mocked(convertCitation).mockResolvedValue(
      JSON.stringify({
        author: [
          { givenName: "Ada", familyName: "Lovelace" },
          { givenName: "Charles", familyName: "Babbage" },
        ],
      }),
    );
    const fixtures: [string, string][] = [
      ["names", "Ada Lovelace, Charles Babbage"],
      ["csv", toCsv([ada, charles])],
      ["json", toJson([ada, charles], { toolchain: "myst" })],
      ["crossref", toCrossrefContributors([ada, charles])],
      ["tenzing", toTenzing([ada, charles])],
      ["xml", toJats4rXml([ada, charles])],
      ["cff", "cff-version: 1.2.0\ntitle: Engine\nauthors:\n  - given-names: Ada\n    family-names: Lovelace\n"],
    ];

    for (const [expectedFormat, text] of fixtures) {
      useContributionStore.getState().deleteAllDrafts();
      const res = (await tool.execute({ text, mode: "replace" })) as { format: string; count: number; total: number };
      expect(res.format).toBe(expectedFormat);
      expect(res.count).toBe(2);
      expect(res.total).toBe(2);
      if (expectedFormat === "json") expect(useContributionStore.getState().toolchain).toBe("myst");
    }
    expect(convertCitation).toHaveBeenCalledWith(expect.stringContaining("cff-version"), "cff", undefined);
  });

  it("refuses a share link, so a reply or request goes through the page's link router", async () => {
    const ada = createAuthor("Ada Lovelace", { id: "ada" });
    useContributionStore.getState().loadAuthors([ada]);
    const draftId = useContributionStore.getState().activeDraftId;
    const reply = await encodeShareHash(
      { authors: [ada], claimId: "ada", sourceDraftId: draftId, reply: true, sentAt: 1 },
      "https://example.org/",
    );
    const before = useContributionStore.getState();
    await expect(getTool("import_contributors").execute({ text: reply })).rejects.toThrow("share link");
    expect(useContributionStore.getState().authors).toBe(before.authors);
    expect(useContributionStore.getState().asks).toBe(before.asks);
  });

  it("refuses replace when the open draft already has contributors", async () => {
    const ada = createAuthor("Ada Lovelace");
    useContributionStore.getState().loadAuthors([ada]);
    const before = useContributionStore.getState().authors;
    await expect(getTool("import_contributors").execute({ text: "Grace Hopper", mode: "replace" })).rejects.toThrow(
      "Import dialog",
    );
    expect(useContributionStore.getState().authors).toBe(before);
  });

  it("drops a file's ORCID sign-in that ORCID's keys do not verify, as the import dialog does", async () => {
    await getTool("import_contributors").execute({ text: forgedReplyExport(), mode: "replace" });
    expect(fetchOrcidKeys).toHaveBeenCalled();
    const reply = Object.values(useContributionStore.getState().asks)[0]?.reply;
    expect(reply?.roles ?? reply).toBeTruthy();
    expect(reply?.provenance?.orcid).toBeUndefined();
  });

  it("merges new contributors by default ('add') and supports Undo toast + stale Undo refusal", async () => {
    const statuses: StatusBanner.Status[] = [];
    vi.spyOn(StatusBanner, "showStatus").mockImplementation((s) => statuses.push(s));

    const tool = getTool("import_contributors");
    const ada = createAuthor("Ada Lovelace");
    useContributionStore.getState().loadAuthors([ada]);

    const res = (await tool.execute({ text: "Ada  Lovelace\nGrace Hopper" })) as {
      mode: string;
      count: number;
      total: number;
    };
    expect(res.mode).toBe("add");
    expect(res.count).toBe(1);
    expect(res.total).toBe(2);
    expect(useContributionStore.getState().authors.map((a) => a.name)).toEqual(["Ada Lovelace", "Grace Hopper"]);

    // Click Undo on the toast -> restores just Ada.
    const toast = statuses.at(-1);
    expect(toast?.kind).toBe("success");
    toast?.actions?.[0]?.onAct();
    expect(useContributionStore.getState().authors.map((a) => a.name)).toEqual(["Ada Lovelace"]);

    // Replace into an empty draft with a toolchain, then edit before Undo -> Undo refuses as stale.
    useContributionStore.getState().deleteAllDrafts();
    const jsonWithTool = toJson([createAuthor("Alan Turing")], { toolchain: "typst" });
    await tool.execute({ text: jsonWithTool, mode: "replace" });
    const replaceToast = statuses.at(-1);
    useContributionStore.getState().setTitle("Edited later");
    replaceToast?.actions?.[0]?.onAct();
    expect(statuses.at(-1)?.kind).toBe("error");
    expect(statuses.at(-1)?.message).toBe("importUndoStale");
    expect(useContributionStore.getState().authors.map((a) => a.name)).toEqual(["Alan Turing"]);
  });

  it("imports JSON asks on add and undo restores toolchain on replace", async () => {
    const statuses: StatusBanner.Status[] = [];
    vi.spyOn(StatusBanner, "showStatus").mockImplementation((s) => statuses.push(s));
    const tool = getTool("import_contributors");

    const grace = createAuthor("Grace Hopper");
    const withUnknownTool = JSON.stringify({ ...JSON.parse(toJson([grace])), toolchain: "future-tool" });
    const warned = (await tool.execute({ text: withUnknownTool })) as { warnings?: string[] };
    expect(warned.warnings?.length).toBe(1);

    // Replace with a known toolchain on an empty draft, then undo restores the previous toolchain.
    useContributionStore.getState().deleteAllDrafts();
    useContributionStore.getState().setToolchain("word");
    const alan = createAuthor("Alan Turing");
    await tool.execute({ text: toJson([alan], { toolchain: "quarto" }), mode: "replace" });
    expect(useContributionStore.getState().toolchain).toBe("quarto");
    statuses.at(-1)?.actions?.[0]?.onAct();
    expect(useContributionStore.getState().toolchain).toBe("word");

    // Add mode with asks in JSON.
    useContributionStore.getState().loadAuthors([grace]);
    const withAsks = toJson([alan], { asks: { [alan.id]: { state: "asked", sentAt: 1000, prefilled: true } } });
    await tool.execute({ text: withAsks, mode: "add" });
    expect(useContributionStore.getState().authors.map((a) => a.name)).toEqual(["Grace Hopper", "Alan Turing"]);
    expect(useContributionStore.getState().asks[alan.id]).toBeDefined();
  });

  it("enforces input validation, caps (MAX_IMPORT_BYTES, MAX_AUTHORS), and claim lock", async () => {
    const tool = getTool("import_contributors");
    await expect(tool.execute({ text: "Ada", mode: "overwrite" })).rejects.toThrow('mode must be "add" or "replace"');
    await expect(tool.execute({ text: "Name,Conceptualization\n" })).rejects.toThrow("No contributors found");
    await expect(tool.execute({ text: "a".repeat(MAX_IMPORT_BYTES + 1) })).rejects.toThrow("smaller than 2 MB");

    const names = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => `${prefix} ${String.fromCharCode(65 + (i % 26))}${i}`);
    await expect(tool.execute({ text: names(MAX_AUTHORS + 1, "Author").join("\n"), mode: "replace" })).rejects.toThrow(
      `limit ${MAX_AUTHORS}`,
    );
    // Exactly at the cap is accepted.
    const full = (await tool.execute({ text: names(MAX_AUTHORS, "Author").join("\n"), mode: "replace" })) as {
      total: number;
    };
    expect(full.total).toBe(MAX_AUTHORS);

    // Combined add cap check.
    const existing = names(MAX_AUTHORS, "Person").map((name) => createAuthor(name));
    useContributionStore.getState().loadAuthors(existing);
    await expect(tool.execute({ text: "Extra Contributor", mode: "add" })).rejects.toThrow(`limit ${MAX_AUTHORS}`);

    // Claim lock refusal.
    useContributionStore.getState().setClaim({ contributorId: existing[0]?.id ?? "id-0", sourceDraftId: "remote" });
    await expect(tool.execute({ text: "Ada Lovelace", mode: "add" })).rejects.toThrow("locked");
  });

  it("refuses when a claim lands while the file is read", async () => {
    vi.mocked(fetchOrcidKeys).mockImplementation(() => {
      useContributionStore.getState().setClaim({ contributorId: "charles", sourceDraftId: "remote" });
      return Promise.resolve([]);
    });
    await expect(
      getTool("import_contributors").execute({ text: forgedReplyExport(), mode: "replace" }),
    ).rejects.toThrow("locked");
    expect(useContributionStore.getState().authors).toEqual([]);
  });

  it.each(["add", "replace"])("refuses a %s import after switching drafts during conversion", async (mode) => {
    const convert = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    vi.mocked(convertCitation).mockImplementationOnce(() => {
      started.resolve();
      return convert.promise;
    });
    const first = useContributionStore.getState().activeDraftId;
    const result = getTool("import_contributors").execute({
      mode,
      text: "cff-version: 1.2.0\ntitle: Engine\nauthors:\n  - given-names: Ada\n    family-names: Lovelace\n",
    });

    await started.promise;
    const other = useContributionStore.getState().createDraft();
    expect(other).not.toBe(first);
    convert.resolve(JSON.stringify({ author: [{ givenName: "Ada", familyName: "Lovelace" }] }));

    await expect(result).rejects.toThrow("The open draft changed during import.");
    const state = useContributionStore.getState();
    expect(state.activeDraftId).toBe(other);
    expect(state.authors).toEqual([]);
    expect(state.drafts[first]?.authors).toEqual([]);
  });

  it("stops with an AbortError and leaves the draft unchanged when cancelled mid-call", async () => {
    const tool = getTool("import_contributors");
    const ada = createAuthor("Ada Lovelace");
    useContributionStore.getState().loadAuthors([ada]);
    const before = useContributionStore.getState().authors;

    const whileHydrating = new AbortController();
    vi.spyOn(store, "ensureHydrated").mockImplementation(async () => whileHydrating.abort());
    await expect(tool.execute({ text: "Grace Hopper" }, { signal: whileHydrating.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    vi.mocked(store.ensureHydrated).mockRestore();

    const whileReading = new AbortController();
    vi.mocked(fetchOrcidKeys).mockImplementation(() => {
      whileReading.abort();
      return Promise.resolve([]);
    });
    await expect(tool.execute({ text: forgedReplyExport() }, { signal: whileReading.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(useContributionStore.getState().authors).toBe(before);
  });
});

describe("set_role", () => {
  it("sets a role by name or id, accepts hyphenated role names, and supports Undo + stale Undo", async () => {
    const statuses: StatusBanner.Status[] = [];
    vi.spyOn(StatusBanner, "showStatus").mockImplementation((s) => statuses.push(s));

    const tool = getTool("set_role");
    expect(tool.annotations).toEqual({ consequentialHint: true });

    const grace = createAuthor("Grace B. Hopper");
    useContributionStore.getState().loadAuthors([grace]);

    const res = await tool.execute({
      author: " grace  b. hopper ",
      role: "Writing - original draft",
      level: "equal",
    });
    expect(res).toEqual({
      authorId: grace.id,
      role: "Writing – original draft",
      level: "equal",
      score: 66,
    });
    const roleIdx = CREDIT_ROLES.findIndex((r) => r.name === "Writing – original draft");
    expect(useContributionStore.getState().authors[0]?.contributions[roleIdx]?.score).toBe(66);

    // Undo restores previous score (0).
    statuses.at(-1)?.actions?.[0]?.onAct();
    expect(useContributionStore.getState().authors[0]?.contributions[roleIdx]?.score).toBe(0);

    // Set by id, then mutate before Undo -> stale error.
    await tool.execute({ author: grace.id, role: "Software", level: "lead" });
    const toast = statuses.at(-1);
    useContributionStore.getState().setAuthorScore(grace.id, 0, 33);
    toast?.actions?.[0]?.onAct();
    expect(statuses.at(-1)?.kind).toBe("error");
    expect(statuses.at(-1)?.message).toBe("statementUndoStale");
  });

  it("validates author, role, level, ambiguity, and claim lock", async () => {
    const tool = getTool("set_role");
    const a1 = createAuthor("Alex Smith");
    const a2 = createAuthor("Alex Smith");
    const grace = createAuthor("Grace Hopper");
    useContributionStore.getState().loadAuthors([a1, a2, grace]);

    await expect(tool.execute({ author: "", role: "Software", level: "lead" })).rejects.toThrow("non-empty");
    await expect(tool.execute({ author: grace.id, role: "Coding", level: "lead" })).rejects.toThrow(
      "Unknown CRediT role",
    );
    await expect(tool.execute({ author: grace.id, role: "Software", level: "major" })).rejects.toThrow("Unknown level");
    await expect(tool.execute({ author: "Nobody", role: "Software", level: "lead" })).rejects.toThrow("No contributor");
    await expect(tool.execute({ author: "Alex Smith", role: "Software", level: "lead" })).rejects.toThrow(
      "Multiple contributors",
    );

    // Claim lock: other contributor refused, claimed contributor allowed.
    useContributionStore.getState().setClaim({ contributorId: grace.id, sourceDraftId: "remote" });
    await expect(tool.execute({ author: a1.id, role: "Software", level: "lead" })).rejects.toThrow("locked");
    const ok = await tool.execute({ author: grace.id, role: "Software", level: "supporting" });
    expect(ok).toEqual({ authorId: grace.id, role: "Software", level: "supporting", score: 33 });
  });
});

describe("get_statement", () => {
  it("generates statements in every STATEMENT_FORMATS format with options", async () => {
    const tool = getTool("get_statement");
    expect(tool.annotations).toEqual({ readOnlyHint: true, untrustedContentHint: true });

    const grace = createAuthor("Grace B. Hopper");
    setScore(grace, 8, 66); // Software: equal
    const ada = createAuthor("Ada Lovelace", { contributorType: "non-author" });
    setScore(ada, 0, 100); // Conceptualization: lead
    useContributionStore.getState().loadAuthors([grace, ada]);

    // The page's default: by author.
    const def = (await tool.execute()) as { format: string; locale: string; statement: string };
    expect(def.format).toBe("by-author");
    expect(def.locale).toBe("en");
    expect(def.statement).toContain("CRediT: Grace B. Hopper: Software");
    expect(def.statement).toContain("Acknowledgements: Ada Lovelace: Conceptualization");

    for (const format of STATEMENT_FORMATS) {
      const res = (await tool.execute({ format, showLevels: true, separateAcknowledgements: false })) as {
        format: string;
        statement: string;
      };
      expect(res.format).toBe(format);
      expect(res.statement).toContain("Equal");
      expect(res.statement).not.toContain("Acknowledgements:");
    }

    await expect(tool.execute({ format: "bibtex" })).rejects.toThrow("Unknown statement format");
  });

  it("follows the draft's initials setting and output language, as the page does", async () => {
    const ada = createAuthor("Ada Lovelace");
    setScore(ada, 0, 100); // Conceptualization
    useContributionStore.getState().loadAuthors([ada]);
    useContributionStore.getState().setStatementOptions({ initials: true });
    const short = (await getTool("get_statement").execute()) as { format: string; statement: string };
    expect(short).toMatchObject({ format: "by-author-short", statement: "CRediT: AL: Conceptualization" });

    useContributionStore.getState().setOutputLocale("de");
    const german = (await getTool("get_statement").execute({ format: "by-author" })) as {
      locale: string;
      statement: string;
    };
    expect(german.locale).toBe("de");
    expect(german.statement).toContain("Konzeptualisierung");

    // A catalog that fails to load leaves the statement in English and says so.
    vi.spyOn(i18n, "loadRoleCatalog").mockRejectedValue(new Error("offline"));
    const english = (await getTool("get_statement").execute({ format: "by-author" })) as {
      locale: string;
      statement: string;
    };
    expect(english).toEqual({
      format: "by-author",
      locale: "en",
      statement: "CRediT: Ada Lovelace: Conceptualization",
    });
  });
});
