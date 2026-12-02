import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InitialsChip } from "@/components/ui/initials-chip";
import { CREDIT_ROLES, createAuthor, toJson } from "@/core";
import { MAX_AUTHORS, MAX_GROUP_MEMBERS } from "@/core/author";
import { DEFAULT_MONO_COLOR } from "@/core/contributor-color";
import type { LocaleCode } from "@/core/i18n";
import { DEFAULT_HEATMAP_SETTINGS, repairHeatmapSettings } from "@/lib/heatmap-settings";
import { reloadForNewerSave } from "@/lib/reload-for-new-build";
import {
  announcingStorage,
  askSummary,
  DEFAULT_STATEMENT_OPTIONS,
  type Draft,
  ensureHydrated,
  followOtherTab,
  MAX_DRAFTS,
  useContributionStore,
  useHoverStore,
} from "./contribution-store";
import { PERSIST_KEY, PERSIST_VERSION } from "./persist-meta";

vi.mock("@/lib/reload-for-new-build", () => ({ reloadForNewerSave: vi.fn(() => true) }));

const initial = useContributionStore.getState();
const ROLE_NAMES = CREDIT_ROLES.map((role) => role.name);

function store() {
  return useContributionStore.getState();
}

describe("contribution store", () => {
  beforeEach(() => {
    useContributionStore.setState(initial, true);
    vi.clearAllMocks();
    vi.mocked(reloadForNewerSave).mockReturnValue(true);
  });

  describe("heatmap figure settings", () => {
    it("accepts supported settings at their bounds and repairs malformed values", () => {
      const settings = {
        ...DEFAULT_HEATMAP_SETTINGS,
        labels: "short" as const,
        skipempty: false,
        legend: false,
        shape: "circle" as const,
        size: 48,
        fontSize: 32,
        font: "serif" as const,
        levels: false,
        pngWidthMm: 300,
        pngDpi: 600 as const,
      };
      expect(repairHeatmapSettings(settings)).toEqual(settings);
      expect(repairHeatmapSettings({ size: 8, fontSize: 6, pngWidthMm: 40, pngDpi: 150, shape: "rounded" })).toEqual({
        ...DEFAULT_HEATMAP_SETTINGS,
        size: 8,
        fontSize: 6,
        pngWidthMm: 40,
        pngDpi: 150,
        shape: "rounded",
      });
      for (const input of [undefined, null, 1, "settings", []]) expect(repairHeatmapSettings(input)).toBeNull();
      for (const input of [NaN, Infinity, -Infinity, "22", null, 7, 49]) {
        expect(repairHeatmapSettings({ size: input })?.size).toBe(DEFAULT_HEATMAP_SETTINGS.size);
      }
      expect(repairHeatmapSettings({})).toEqual(DEFAULT_HEATMAP_SETTINGS);
    });

    it("keeps figure settings with their draft through duplication, switching, and hydration", () => {
      const authorId = store().addAuthor("Grace Hopper") ?? "";
      store().setAuthorScore(authorId, 0, 66);
      store().setInputMode("levels");
      const authors = store().authors;
      const first = store().activeDraftId;
      const settings = {
        ...DEFAULT_HEATMAP_SETTINGS,
        legend: false,
        legendPosition: "right" as const,
        marks: true,
        fontSize: 12,
      };
      store().setHeatmapSettings(settings);
      expect(store().authors).toEqual(authors);
      expect(store().inputMode).toBe("levels");
      const copy = store().duplicateDraft(first) ?? "";
      store().createDraft();
      expect(store().heatmapSettings).toBeNull();
      store().switchDraft(copy);
      expect(store().heatmapSettings).toEqual(settings);
      store().setHeatmapSettings({ ...settings, legend: true });
      store().switchDraft(first);
      expect(store().heatmapSettings).toEqual(settings);
      const { merge, partialize } = useContributionStore.persist.getOptions();
      const restored = merge?.(JSON.parse(JSON.stringify(partialize?.(store()))), initial) as typeof initial;
      expect(restored.heatmapSettings).toEqual(settings);
      expect(restored.authors).toEqual(authors);
      store().loadAuthors(authors);
      expect(store().heatmapSettings).toEqual(settings);
      store().setHeatmapSettings(null);
      expect(store().heatmapSettings).toBeNull();
      expect(store().authors).toEqual(authors);
      store().setHeatmapSettings(settings);
      store().reset();
      expect(store().heatmapSettings).toBeNull();
    });

    it("repairs malformed figure preferences without altering contribution data", () => {
      const author = createAuthor("Grace Hopper");
      const { merge } = useContributionStore.persist.getOptions();
      const restored = merge?.(
        {
          activeDraftId: "d1",
          drafts: {
            d1: {
              authors: [author],
              heatmapSettings: {
                color: "url(unsafe)",
                horizontal: "yes",
                acronyms: "yes",
                labels: "abbreviated",
                skipempty: false,
                legend: 0,
                legendPosition: "top",
                marks: "yes",
                shape: "triangle",
                size: Infinity,
                fontSize: -1,
                font: "custom",
                levels: false,
                pngWidthMm: 301,
                pngDpi: 72,
                unknown: "discard",
              },
            },
          },
        },
        initial,
      ) as typeof initial;
      expect(restored.heatmapSettings).toEqual({
        ...DEFAULT_HEATMAP_SETTINGS,
        skipempty: false,
        levels: false,
      });
      expect(restored.authors).toEqual([author]);
      const absent = merge?.({ activeDraftId: "d1", drafts: { d1: {} } }, initial) as typeof initial;
      expect(absent.heatmapSettings).toBeNull();
    });

    it("migrates a draft that kept colour, orientation and initials in its figure settings", () => {
      const { merge } = useContributionStore.persist.getOptions();
      const load = (draft: Record<string, unknown>) =>
        merge?.({ activeDraftId: "d1", drafts: { d1: draft } }, initial) as typeof initial;
      const legacy = {
        heatmapMonoColor: "#009e73",
        colorByContributor: false,
        heatmapSettings: { color: "#abcdef", colorBy: "contributor", horizontal: true, acronyms: true, marks: true },
      };
      const migrated = load(legacy);
      // The grid's colour wins; orientation and initials, which the grid never saved, come from the figure.
      expect(migrated.heatmapMonoColor).toBe("#009e73");
      expect(migrated.colorByContributor).toBe(false);
      expect(migrated.transpose).toBe(true);
      expect(migrated.initials).toBe(true);
      expect(migrated.heatmapSettings).toEqual({ ...DEFAULT_HEATMAP_SETTINGS, marks: true });
      expect(migrated.statementOptions).toEqual(DEFAULT_STATEMENT_OPTIONS);
      // Once the draft stores them itself, the old copies no longer count.
      expect(load({ ...legacy, transpose: false, initials: false }).transpose).toBe(false);
      expect(load({ statementOptions: { initials: true, showLevels: "yes" } }).statementOptions).toEqual({
        ...DEFAULT_STATEMENT_OPTIONS,
        initials: true,
      });
    });

    it.each([
      ["horizontal true", { heatmapSettings: { horizontal: true } }, { transpose: true, initials: false }],
      ["acronyms true", { heatmapSettings: { acronyms: true } }, { transpose: false, initials: true }],
      ["horizontal not a boolean", { heatmapSettings: { horizontal: "yes" } }, { transpose: false, initials: false }],
      ["no colour fields", {}, { colorByContributor: true }],
      ["custom colour, no flag", { heatmapMonoColor: "#009e73" }, { colorByContributor: false }],
      ["default colour, no flag", { heatmapMonoColor: DEFAULT_MONO_COLOR }, { colorByContributor: true }],
    ])("repairs a stored draft with %s", (_name, draft, expected) => {
      const { merge } = useContributionStore.persist.getOptions();
      const restored = merge?.({ activeDraftId: "d1", drafts: { d1: draft } }, initial) as typeof initial;
      expect(restored).toMatchObject(expected);
    });

    it("shares colour, orientation and initials between the grid and the figure, per draft", () => {
      store().setHeatmapMonoColor("#00724c");
      store().setTranspose(true);
      store().setInitials(true);
      store().setStatementOptions({ separateAck: false });
      const first = store().activeDraftId;
      store().createDraft();
      expect([store().heatmapMonoColor, store().transpose, store().initials]).not.toEqual(["#00724c", true, true]);
      expect(store().statementOptions).toEqual(DEFAULT_STATEMENT_OPTIONS);
      store().switchDraft(first);
      expect([store().heatmapMonoColor, store().transpose, store().initials]).toEqual(["#00724c", true, true]);
      expect(store().statementOptions.separateAck).toBe(false);
      store().resetGridView();
      expect([store().transpose, store().initials, store().colorByContributor]).toEqual([false, false, true]);
    });
  });

  describe("title", () => {
    it("trims what it is given", () => {
      store().setTitle("  A study of studies  ");
      expect(store().title).toBe("A study of studies");
    });

    it("caps a pasted document so it cannot bloat the persisted draft", () => {
      store().setTitle("x".repeat(2000));
      expect(store().title).toHaveLength(500);
    });

    it("is draft data, so a reset clears it", () => {
      store().setTitle("A study of studies");
      store().addAuthor("Grace Hopper");
      store().reset();
      expect(store().title).toBe("");
      expect(store().authors).toHaveLength(0);
    });

    it("survives a DOI import that has no title, when cleared deliberately", () => {
      store().setTitle("An earlier import");
      store().setTitle("");
      expect(store().title).toBe("");
    });
  });

  it("colours by contributor until someone picks one heatmap colour", () => {
    expect(store().colorByContributor).toBe(true);
    store().setHeatmapMonoColor("#009e73");
    expect(store().colorByContributor).toBe(false);
  });

  describe("contributors", () => {
    it("returns the new id, and null for a name with nothing to parse", () => {
      const id = store().addAuthor("Grace Hopper");
      expect(id).toBeTruthy();
      expect(store().authors[0]?.name).toBe("Grace Hopper");
      expect(store().addAuthor("   ")).toBeNull();
      expect(store().authors).toHaveLength(1);
    });

    it("keeps imported name parts, such as a multi-word surname, through later edits", () => {
      store().loadAuthors([
        createAuthor("Anne van der Berg", { firstName: "Anne", middleName: "", surname: "van der Berg" }),
      ]);
      store().addAuthor("Charles Darwin");
      expect(store().authors[0]).toMatchObject({ surname: "van der Berg", middleName: "", initials: "AB" });

      // A rename re-parses: the old parts no longer describe the name.
      const id = store().authors[0]?.id ?? "";
      store().updateAuthorName(id, "Anne Smith");
      expect(store().authors[0]?.surname).toBe("Smith");
    });

    it("gives an imported contributor a fresh id when it is duplicated or unshareable", () => {
      const grace = createAuthor("Grace Hopper", { id: "same" });
      store().loadAuthors([
        grace,
        { ...createAuthor("Charles Darwin"), id: "same" },
        createAuthor("Cy Young", { id: "a b/c" }),
      ]);

      const ids = store().authors.map((a) => a.id);
      expect(ids[0]).toBe("same");
      expect(new Set(ids).size).toBe(3);
      expect(ids.every((id) => /^[\w-]{1,64}$/.test(id))).toBe(true);
    });

    it("keeps an ORCID iD given alongside the name", () => {
      store().addAuthor("Grace Hopper", "0000-0002-1825-0097");
      expect(store().authors[0]?.orcid).toBe("0000-0002-1825-0097");
    });

    it("seeds the sample with the translated names it is given, one role set each", () => {
      store().loadSample(["Marie Curie", "Ada Lovelace", "Rosalind Franklin", "Dropped Name"]);

      const authors = store().authors;
      // Three positional role sets: a fourth name has no scores to seed, so it
      // would land as an empty row rather than an example.
      expect(authors.map((a) => a.name)).toEqual(["Marie Curie", "Ada Lovelace", "Rosalind Franklin"]);
      expect(authors[0]?.contributions.find((c) => c.role === "Conceptualization")?.score).toBe(100);
      expect(authors[1]?.contributions.find((c) => c.role === "Investigation")?.score).toBe(100);
      expect(authors[2]?.contributions.find((c) => c.role === "Conceptualization")?.score).toBe(0);
      // Graded scores deserve the graded view: the sample switches to Levels.
      expect(store().inputMode).toBe("levels");
    });

    it("refuses the sample under a claim, like every other whole-roster write", () => {
      store().addAuthor("Grace Hopper");
      const grace = store().authors[0];
      if (!grace) throw new Error("expected an author");
      store().setClaim({ contributorId: grace.id, sourceDraftId: "src-1" });

      store().loadSample(["Marie Curie"]);
      expect(store().authors.map((a) => a.name)).toEqual(["Grace Hopper"]);
    });

    it("rejects a load of more contributors than a draft can hold", () => {
      const authors = Array.from({ length: MAX_AUTHORS + 1 }, (_, i) => createAuthor(`Author ${i}`));
      expect(() => store().loadAuthors(authors)).toThrow(/at most/);
    });
  });

  describe("markers", () => {
    it("toggles each marker independently", () => {
      const id = store().addAuthor("Grace Hopper");
      if (!id) throw new Error("expected an author");

      store().setAuthorMarker(id, "equalContribution", true);
      expect(store().authors[0]?.equalContribution).toBe(true);
      expect(store().authors[0]?.corresponding).toBe(false);

      store().setAuthorMarker(id, "corresponding", true);
      store().setAuthorMarker(id, "equalContribution", false);
      expect(store().authors[0]?.equalContribution).toBe(false);
      expect(store().authors[0]?.corresponding).toBe(true);
    });

    it("keeps the markers through an unrelated edit", () => {
      // Every mutation rebuilds the list through `normalizeRoster`; a field it
      // forgets to copy is silently lost on the next keystroke.
      const id = store().addAuthor("Grace Hopper");
      if (!id) throw new Error("expected an author");
      store().setAuthorMarker(id, "corresponding", true);

      store().addAuthor("Charles Darwin");
      store().updateAuthorName(id, "Grace B. Hopper");

      expect(store().authors[0]?.corresponding).toBe(true);
    });

    it("ignores a marker set on an unknown contributor", () => {
      store().addAuthor("Grace Hopper");
      expect(() => store().setAuthorMarker("no-such-id", "corresponding", true)).not.toThrow();
      expect(store().authors[0]?.corresponding).toBe(false);
    });
  });

  describe("contributor edits", () => {
    /** Two contributors, in list order, with their ids. */
    function pair() {
      store().addAuthor("Grace Hopper");
      store().addAuthor("Charles Darwin");
      const [grace, charles] = store().authors;
      if (!(grace && charles)) throw new Error("expected two authors");
      return { grace, charles };
    }

    it("refuses a name with no letter in it, at add and at rename alike", () => {
      const { grace } = pair();
      expect(store().addAuthor("123")).toBeNull();
      expect(store().authors).toHaveLength(2);
      expect(store().updateAuthorName(grace.id, "123")).toBe(false);
      expect(store().authors[0]?.name).toBe("Grace Hopper");
    });

    it("renames in place, keeping the id and everything hanging off it", () => {
      const { grace } = pair();
      store().setAuthorMarker(grace.id, "corresponding", true);
      store().setAuthorScore(grace.id, 0, 66);

      expect(store().updateAuthorName(grace.id, "  Grace B. Hopper  ")).toBe(true);
      const renamed = store().authors[0];
      expect(renamed?.id).toBe(grace.id);
      expect(renamed?.name).toBe("Grace B. Hopper");
      expect(renamed?.corresponding).toBe(true);
      expect(renamed?.contributions[0]?.score).toBe(66);

      // An empty rename is a cleared input, not a request to blank the row.
      expect(store().updateAuthorName(grace.id, "   ")).toBe(false);
      expect(store().updateAuthorName("no-such-id", "Ghost Author")).toBe(false);
      expect(store().authors[0]?.name).toBe("Grace B. Hopper");
    });

    it("takes a valid ORCID iD, normalizes it, and clears it on an empty value", () => {
      const { grace } = pair();

      store().updateAuthorOrcid(grace.id, " https://orcid.org/0000-0002-1825-0097 ");
      expect(store().authors[0]?.orcid).toBe("0000-0002-1825-0097");

      // An unvalidated iD here would make the next list edit throw in the reducer.
      store().updateAuthorOrcid(grace.id, "0000-0002-1825-0098");
      expect(store().authors[0]?.orcid).toBe("0000-0002-1825-0097");

      store().updateAuthorOrcid(grace.id, "  ");
      expect(store().authors[0]?.orcid).toBeUndefined();
      expect(() => store().updateAuthorOrcid("no-such-id", "0000-0002-1825-0097")).not.toThrow();
    });

    it("marks a contributor as acknowledged rather than an author, and ignores an unknown row", () => {
      const { grace } = pair();
      store().setAuthorType(grace.id, "non-author");
      expect(store().authors[0]?.contributorType).toBe("non-author");
      expect(() => store().setAuthorType("no-such-id", "non-author")).not.toThrow();
    });

    it("removes a contributor and restores it at the index undo asks for", () => {
      const { grace, charles } = pair();
      store().addAuthor("Katherine Johnson");

      store().removeAuthor(charles.id);
      expect(store().authors.map((a) => a.name)).toEqual(["Grace Hopper", "Katherine Johnson"]);
      store().removeAuthor("no-such-id");
      expect(store().authors).toHaveLength(2);

      expect(store().restoreAuthor(charles, 1)).toBe(true);
      expect(store().authors.map((a) => a.name)).toEqual(["Grace Hopper", "Charles Darwin", "Katherine Johnson"]);
      // Already back: a double undo must not duplicate the row.
      expect(store().restoreAuthor(charles, 1)).toBe(false);
      expect(store().authors).toHaveLength(3);
      expect(store().authors.map((a) => a.id)).toContain(grace.id);
    });

    it("clamps a restore index that no longer exists onto the list", () => {
      const { charles } = pair();
      store().removeAuthor(charles.id);

      expect(store().restoreAuthor(charles, 99)).toBe(true);
      expect(store().authors.map((a) => a.name)).toEqual(["Grace Hopper", "Charles Darwin"]);
    });

    it("adds a pasted list in one update, in order, refusing unparseable names and past the cap", () => {
      store().loadAuthors(Array.from({ length: MAX_AUTHORS - 2 }, (_, i) => createAuthor(`Author ${i}`)));
      const ids = store().addAuthors([
        { name: "Grace Hopper" },
        { name: "   " },
        { name: "Charles Darwin", orcid: "0000-0002-1825-0097" },
        { name: "One Too Many" },
      ]);
      expect(ids.map((id) => id !== null)).toEqual([true, false, true, false]);
      expect(
        store()
          .authors.slice(-2)
          .map((a) => [a.name, a.orcid]),
      ).toEqual([
        ["Grace Hopper", undefined],
        ["Charles Darwin", "0000-0002-1825-0097"],
      ]);
      expect(store().authors).toHaveLength(MAX_AUTHORS);
    });

    it("refuses a restore into a list that refilled to the cap", () => {
      const spare = createAuthor("Spare Author");
      store().loadAuthors(Array.from({ length: MAX_AUTHORS }, (_, i) => createAuthor(`Author ${i}`)));

      // Without the guard the splice pushes past the cap and the reducer throws.
      expect(store().restoreAuthor(spare, 0)).toBe(false);
      expect(store().authors).toHaveLength(MAX_AUTHORS);
      expect(store().addAuthor("One Too Many")).toBeNull();
    });

    it("reorders by index and ignores a drag that lands nowhere", () => {
      pair();
      store().addAuthor("Katherine Johnson");

      store().moveAuthor(0, 2);
      expect(store().authors.map((a) => a.name)).toEqual(["Charles Darwin", "Katherine Johnson", "Grace Hopper"]);

      for (const [from, to] of [
        [-1, 0],
        [0, -1],
        [3, 0],
        [0, 3],
        [1, 1],
      ]) {
        store().moveAuthor(from ?? 0, to ?? 0);
      }
      expect(store().authors.map((a) => a.name)).toEqual(["Charles Darwin", "Katherine Johnson", "Grace Hopper"]);
    });

    it("re-derives initials on every list edit, so two people with the same initials stay distinct", () => {
      store().addAuthor("Ada Lovelace");
      store().addAuthor("Antoine Lavoisier");
      expect(store().authors.map((a) => a.initials)).toEqual(["AL", "ALa"]);
    });
  });

  describe("scores", () => {
    function grace() {
      const author = store().authors[0];
      if (!author) throw new Error("expected an author");
      return author;
    }

    beforeEach(() => {
      store().addAuthor("Grace Hopper");
      store().addAuthor("Charles Darwin");
    });

    it("clamps a score to the 0-100 range rather than storing it out of band", () => {
      store().setAuthorScore(grace().id, 0, 500);
      expect(grace().contributions[0]?.score).toBe(100);
      store().setAuthorScore(grace().id, 0, -20);
      expect(grace().contributions[0]?.score).toBe(0);
    });

    it("ignores a score set on a role or contributor that is not there", () => {
      store().setAuthorScore(grace().id, 99, 100);
      store().setAuthorScore("no-such-id", 0, 100);
      expect(grace().contributions.every((c) => c.score === 0)).toBe(true);
    });

    it("fills or clears a whole row at once", () => {
      store().setAllAuthorScores(grace().id, 66);
      expect(grace().contributions.every((c) => c.score === 66)).toBe(true);
      store().setAllAuthorScores(grace().id, 0);
      expect(grace().contributions.every((c) => c.score === 0)).toBe(true);
      expect(() => store().setAllAuthorScores("no-such-id", 100)).not.toThrow();
    });

    it("fills a whole column at once, and refuses a column that is not there", () => {
      store().setRoleScores(0, 150);
      expect(store().authors.map((a) => a.contributions[0]?.score)).toEqual([100, 100]);

      store().setRoleScores(-1, 100);
      store().setRoleScores(ROLE_NAMES.length, 100);
      expect(store().authors.map((a) => a.contributions[1]?.score)).toEqual([0, 0]);
    });

    it("toggles between none and full, whatever the level was", () => {
      store().toggleContribution(grace().id, 0);
      expect(grace().contributions[0]?.score).toBe(100);
      store().toggleContribution(grace().id, 0);
      expect(grace().contributions[0]?.score).toBe(0);

      store().setAuthorScore(grace().id, 0, 33);
      store().toggleContribution(grace().id, 0);
      expect(grace().contributions[0]?.score).toBe(0);

      expect(() => store().toggleContribution(grace().id, 99)).not.toThrow();
    });
  });

  describe("preferences", () => {
    it("keeps the input mode and heatmap colour as draft data", () => {
      store().setInputMode("levels");
      store().setHeatmapMonoColor("#123456");
      expect(store().inputMode).toBe("levels");
      expect(store().heatmapMonoColor).toBe("#123456");

      store().reset();
      expect(store().inputMode).toBe("toggle");
      expect(store().heatmapMonoColor).not.toBe("#123456");
    });

    it("normalizes both language choices, and keeps them independent", () => {
      store().setOutputLocale("pt" as LocaleCode);
      store().setUiLocale("zh" as LocaleCode);
      expect(store().outputLocale).toBe("pt-PT");
      expect(store().uiLocale).toBe("zh-Hans");

      store().setOutputLocale("xx" as LocaleCode);
      expect(store().outputLocale).toBe("en");
      expect(store().uiLocale).toBe("zh-Hans");

      // The interface language belongs to the person, not the paper.
      store().reset();
      expect(store().uiLocale).toBe("zh-Hans");
    });

    it("marks the welcome seen whether it is opened or dismissed", () => {
      expect(store().welcomeSeen).toBe(false);
      store().openWelcome();
      expect(store().welcomeOpen).toBe(true);
      expect(store().welcomeSeen).toBe(true);

      store().closeWelcome();
      expect(store().welcomeOpen).toBe(false);
      expect(store().welcomeSeen).toBe(true);
    });

    it("reset clears the highlights and focus that point into the old roster", () => {
      store().addAuthor("Ana Lima");
      const id = store().authors[0]?.id ?? "";
      store().setReviewHighlight({ contributorId: id, target: "corresponding" });
      store().setStatementLink({ contributorId: id, from: "cell" });
      store().setListFocus({ authorId: id, orcid: false });
      store().setReviewSettled({ contributorId: id, targets: [] });
      store().openReview(id);
      store().setRecentReply(id);
      store().reset();
      const { listFocus, reviewSettled, reviewFocus, recentReply } = store();
      const { reviewHighlight, statementLink } = useHoverStore.getState();
      expect([reviewHighlight, statementLink, listFocus, reviewSettled, reviewFocus, recentReply]).toEqual(
        Array(6).fill(null),
      );
    });

    it("dismisses an open welcome card on reset, so it cannot undo the reset", () => {
      store().openWelcome();
      store().reset();
      expect(store().welcomeOpen).toBe(false);
      expect(store().welcomeSeen).toBe(true);
    });
  });

  describe("drafts", () => {
    it("starts with one active draft", () => {
      expect(store().activeDraftId).toBeTruthy();
    });

    it("parks the current work when switching away, and restores it coming back", () => {
      const first = store().activeDraftId;
      store().addAuthor("Grace Hopper");
      store().setTitle("First paper");
      store().setHeatmapMonoColor("#123456");

      const second = store().createDraft();
      if (!second) throw new Error("expected a new draft");
      expect(store().authors).toHaveLength(0);
      expect(store().title).toBe("");

      store().addAuthor("Charles Darwin");
      store().switchDraft(first);

      expect(store().title).toBe("First paper");
      expect(store().authors[0]?.name).toBe("Grace Hopper");
      // Output settings travel with the draft; the interface language does not.
      expect(store().heatmapMonoColor).toBe("#123456");

      store().switchDraft(second);
      expect(store().authors[0]?.name).toBe("Charles Darwin");
    });

    it("leaves the interface language alone across a switch", () => {
      store().setUiLocale("nl");
      const second = store().createDraft();
      if (!second) throw new Error("expected a new draft");
      expect(store().uiLocale).toBe("nl");
    });

    it("duplicates a draft with fresh contributor ids", () => {
      store().addAuthor("Grace Hopper");
      store().setTitle("Original");
      const source = store().activeDraftId;

      const copy = store().duplicateDraft(source);
      if (!copy) throw new Error("expected a copy");
      // A duplicate is made in the background: you keep working where you were.
      expect(store().activeDraftId).toBe(source);

      store().switchDraft(copy);
      expect(store().title).toBe("Original");
      expect(store().authors[0]?.name).toBe("Grace Hopper");
      // Two drafts sharing a contributor id would make every lookup ambiguous.
      store().switchDraft(source);
      const originalId = store().authors[0]?.id;
      store().switchDraft(copy);
      expect(store().authors[0]?.id).not.toBe(originalId);
    });

    it("lands on the most recent survivor when the active draft is deleted", () => {
      const first = store().activeDraftId;
      store().setTitle("First paper");
      const second = store().createDraft();
      if (!second) throw new Error("expected a new draft");
      store().setTitle("Second paper");

      store().deleteDraft(second);

      expect(store().activeDraftId).toBe(first);
      expect(store().title).toBe("First paper");
    });

    it("always leaves one draft behind, even deleting the last", () => {
      const only = store().activeDraftId;
      store().addAuthor("Grace Hopper");

      store().deleteDraft(only);

      expect(store().activeDraftId).toBeTruthy();
      expect(store().authors).toHaveLength(0);
      expect(Object.keys(store().drafts)).toHaveLength(1);
    });

    it("deleting an inactive draft leaves the workspace alone", () => {
      store().setTitle("Keep me");
      const active = store().activeDraftId;
      const other = store().createDraft();
      if (!other) throw new Error("expected a new draft");
      store().switchDraft(active);

      store().deleteDraft(other);

      expect(store().activeDraftId).toBe(active);
      expect(store().title).toBe("Keep me");
    });

    it("refuses to go past the cap rather than failing to save", () => {
      for (let i = 1; i < MAX_DRAFTS; i += 1) {
        expect(store().createDraft()).toBeTruthy();
      }
      expect(Object.keys(store().drafts)).toHaveLength(MAX_DRAFTS);
      expect(store().createDraft()).toBeNull();
      expect(store().duplicateDraft(store().activeDraftId)).toBeNull();
    });

    it("empties the draft you are in without touching the others", () => {
      store().addAuthor("Grace Hopper");
      store().setTitle("First paper");
      const first = store().activeDraftId;
      const second = store().createDraft();
      if (!second) throw new Error("expected a new draft");
      store().addAuthor("Charles Darwin");

      store().reset();

      expect(store().authors).toHaveLength(0);
      store().switchDraft(first);
      expect(store().authors[0]?.name).toBe("Grace Hopper");
    });

    it("deletes every draft, on disk too, and keeps the person's preferences", () => {
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(true);
      globalThis.localStorage.clear();
      store().setUiLocale("nl");
      store().addAuthor("Grace Hopper");
      store().createDraft();
      store().setTitle("Second paper");
      // A shelf key another tab wrote, which this tab never knew about.
      globalThis.localStorage.setItem(`${PERSIST_KEY}:draft:elsewhere`, JSON.stringify({ title: "Other tab" }));
      globalThis.localStorage.setItem("credit-matrix-guide", JSON.stringify({ state: { dismissed: true } }));

      store().deleteAllDrafts();

      expect(Object.keys(store().drafts)).toEqual([store().activeDraftId]);
      expect(store().title).toBe("");
      expect(store().authors).toHaveLength(0);
      expect(store().uiLocale).toBe("nl");
      const keys = Object.keys(globalThis.localStorage);
      expect(keys.filter((key) => key.includes(":draft:"))).toEqual([]);
      expect(keys).not.toContain("credit-matrix-guide");
      expect(globalThis.localStorage.getItem(PERSIST_KEY)).not.toContain("Second paper");
      hydrated.mockRestore();
      globalThis.localStorage.clear();
    });
  });

  describe("claim lock", () => {
    it("persists the claim on the draft across a switch and back", () => {
      store().addAuthor("Grace Hopper");
      const grace = store().authors[0];
      if (!grace) throw new Error("expected an author");
      const home = store().activeDraftId;
      store().setClaim({ contributorId: grace.id, sourceDraftId: "src-1" });
      store().createDraft();
      expect(store().claim).toBeNull();
      store().switchDraft(home);
      expect(store().claim).toEqual({ contributorId: grace.id, sourceDraftId: "src-1" });
    });

    it("locks every row but the claimed one, and the list shape entirely", () => {
      store().addAuthor("Grace Hopper");
      store().addAuthor("Charles Darwin");
      const [grace, charles] = store().authors;
      if (!(grace && charles)) throw new Error("expected two authors");
      store().setClaim({ contributorId: charles.id, sourceDraftId: "src-1" });

      store().toggleContribution(grace.id, 0);
      expect(store().authors[0]?.contributions[0]?.score).toBe(0);
      store().toggleContribution(charles.id, 0);
      expect(store().authors[1]?.contributions[0]?.score).toBe(100);

      expect(store().addAuthor("Katherine Johnson")).toBeNull();
      store().removeAuthor(grace.id);
      store().moveAuthor(0, 1);
      expect(store().authors.map((a) => a.name)).toEqual(["Grace Hopper", "Charles Darwin"]);
      expect(store().updateAuthorName(grace.id, "Renamed")).toBe(false);
      expect(store().updateAuthorName(charles.id, "Charles R. Darwin")).toBe(true);
    });

    it("refuses a whole-roster load, so a late import cannot overwrite a claim", () => {
      store().addAuthor("Grace Hopper");
      const grace = store().authors[0];
      if (!grace) throw new Error("expected an author");
      const replacement = [createAuthor("Charles Darwin")];

      store().loadAuthors(replacement);
      expect(store().authors.map((a) => a.name)).toEqual(["Charles Darwin"]);

      store().setClaim({ contributorId: store().authors[0]?.id ?? "", sourceDraftId: "src-1" });
      store().loadAuthors([createAuthor("Katherine Johnson")]);
      expect(store().authors.map((a) => a.name)).toEqual(["Charles Darwin"]);
    });

    it("clearClaimFor reaches a draft you are not looking at", () => {
      store().addAuthor("Grace Hopper");
      const grace = store().authors[0];
      if (!grace) throw new Error("expected an author");
      store().setClaim({ contributorId: grace.id, sourceDraftId: "src-1" });
      const claimed = store().activeDraftId;

      store().createDraft();
      store().clearClaimFor(claimed);
      expect(() => store().clearClaimFor("no-such-draft")).not.toThrow();

      store().switchDraft(claimed);
      expect(store().claim).toBeNull();
    });

    it("ends the reply highlight on the way out of the draft it belongs to", () => {
      store().addAuthor("Grace Hopper");
      const grace = store().authors[0];
      if (!grace) throw new Error("expected an author");
      const home = store().activeDraftId;
      store().setRecentReply(grace.id);
      expect(store().recentReply).toBe(grace.id);

      // The highlight describes a moment, not the draft.
      store().createDraft();
      expect(store().recentReply).toBeNull();
      store().switchDraft(home);
      expect(store().recentReply).toBeNull();
    });

    it("clearClaimFor unlocks the active draft", () => {
      store().addAuthor("Grace Hopper");
      const grace = store().authors[0];
      if (!grace) throw new Error("expected an author");
      store().setClaim({ contributorId: grace.id, sourceDraftId: "src-1" });
      store().clearClaimFor(store().activeDraftId);
      expect(store().claim).toBeNull();
      expect(store().addAuthor("Charles Darwin")).not.toBeNull();
    });
  });

  describe("asks", () => {
    const ask = { sentAt: 1_700_000_000_000, prefilled: false };
    function addGrace() {
      store().addAuthor("Grace Hopper");
      const grace = store().authors[0];
      if (!grace) throw new Error("expected Grace");
      return grace;
    }

    it("marks per draft and survives a switch away and back", () => {
      const grace = addGrace();
      store().applyAskPatch(store().activeDraftId, { rows: {}, asks: { [grace.id]: ask } });
      expect(store().asks[grace.id]).toEqual(ask);

      const home = store().activeDraftId;
      store().createDraft();
      // A fresh draft has no open asks of its own.
      expect(store().asks).toEqual({});
      store().switchDraft(home);
      expect(store().asks[grace.id]).toEqual(ask);
    });

    /** Grace's reply row: renamed, with Investigation she did not have. */
    function graceReply(id: string, name = "Grace B. Hopper") {
      return createAuthor(name, {
        id,
        contributions: ROLE_NAMES.map((role) => ({ role, score: role === "Investigation" ? 100 : 0 })),
      });
    }

    it.each([
      ["received", "grace", { sentAt: 5 }],
      ["unmatched", "nobody", { sentAt: 5 }],
      ["broken", "grace", { row: { name: 1 } }],
      ["stale", "grace", { sentAt: 1 }],
    ] as const)("routes a %s reply through applyAskStep", (kind, who, extra) => {
      const grace = addGrace();
      const draftId = store().activeDraftId;
      store().applyAskStep(draftId, { kind: "sent", contributorId: grace.id, prefilled: false, at: 1 });
      store().applyAskStep(draftId, {
        kind: "reply",
        contributorId: grace.id,
        row: graceReply(grace.id),
        sentAt: 3,
        at: 4,
      });
      const id = who === "grace" ? grace.id : who;
      const row = "row" in extra ? extra.row : graceReply(id);
      const sentAt = "sentAt" in extra ? extra.sentAt : null;
      const before = store().asks;
      const authorsBefore = store().authors;
      expect(store().applyAskStep(draftId, { kind: "reply", contributorId: id, row, sentAt, at: 6 }).outcome.kind).toBe(
        kind,
      );
      // Only a received reply may write; the others leave the draft as it was.
      if (kind !== "received") {
        expect(store().asks).toBe(before);
        expect(store().authors).toBe(authorsBefore);
      }
    });

    it("lets no reply undo write after Delete all", () => {
      const grace = addGrace();
      const draftId = store().activeDraftId;
      store().applyAskStep(draftId, { kind: "sent", contributorId: grace.id, prefilled: false, at: 1 });
      const { undo } = store().applyAskStep(draftId, {
        kind: "reply",
        contributorId: grace.id,
        row: graceReply(grace.id),
        sentAt: 1,
        at: 2,
      });
      const cleared = store().workspaceCleared;

      store().deleteAllDrafts();

      expect(store().workspaceCleared).toBe(cleared + 1);
      expect(store().applyAskPatch(draftId, undo)).toBe(false);
      expect(store().authors).toEqual([]);
      expect(store().asks).toEqual({});
    });

    it("keeps a reply beside the row, renames it, and undoes the identity but not later scores", () => {
      const grace = addGrace();
      const draftId = store().activeDraftId;
      store().applyAskStep(draftId, { kind: "sent", contributorId: grace.id, prefilled: false, at: 1 });
      const { outcome, undo } = store().applyAskStep(draftId, {
        kind: "reply",
        contributorId: grace.id,
        row: graceReply(grace.id),
        sentAt: 2,
        at: 3,
      });
      expect(outcome).toEqual({ kind: "received", open: 1, duplicate: false });
      const row = store().authors[0];
      expect(row?.name).toBe("Grace B. Hopper");
      expect(row?.initials).toBe("GBH");
      expect(row?.contributions.every((c) => c.score === 0)).toBe(true);
      expect(store().asks[grace.id]?.reply?.sentAt).toBe(2);

      store().setAuthorScore(grace.id, 0, 100);
      expect(store().applyAskPatch(draftId, undo)).toBe(true);
      expect(store().authors[0]?.name).toBe("Grace Hopper");
      expect(store().authors[0]?.contributions[0]?.score).toBe(100);
      expect(store().asks[grace.id]).toEqual({ sentAt: 1, prefilled: false });
      expect(store().applyAskPatch("no-such-draft", undo)).toBe(false);
    });

    it("undoes a reply in its own draft, whatever ask steps came after", () => {
      const grace = addGrace();
      store().addAuthor("Charles Darwin");
      const charles = store().authors[1];
      if (!charles) throw new Error("expected Charles");
      const home = store().activeDraftId;
      const { undo } = store().applyAskStep(home, {
        kind: "reply",
        contributorId: grace.id,
        row: graceReply(grace.id),
        sentAt: 2,
        at: 3,
      });
      store().applyAskStep(home, { kind: "sent", contributorId: charles.id, prefilled: false, at: 4 });
      store().createDraft();
      store().addAuthor("Cleo Park");
      const elsewhere = store().authors;

      expect(store().applyAskPatch(home, undo)).toBe(true);
      expect(store().authors).toBe(elsewhere);
      expect(store().drafts[home]?.asks[grace.id]).toBeUndefined();
      expect(store().drafts[home]?.asks[charles.id]).toEqual({ sentAt: 4, prefilled: false });
      expect(store().drafts[home]?.authors[0]?.name).toBe("Grace Hopper");
    });

    it.each(["removeAuthor", "reset"] as const)("a late reply undo after %s brings back no ask", (how) => {
      const grace = addGrace();
      const draftId = store().activeDraftId;
      store().applyAskStep(draftId, { kind: "sent", contributorId: grace.id, prefilled: false, at: 1 });
      const { undo } = store().applyAskStep(draftId, {
        kind: "reply",
        contributorId: grace.id,
        row: graceReply(grace.id),
        sentAt: 2,
        at: 3,
      });
      if (how === "reset") store().reset();
      else store().removeAuthor(grace.id);
      store().applyAskPatch(draftId, undo);
      expect(store().asks).toEqual({});
    });

    it("keeps other rows the same objects through ask steps", () => {
      const grace = addGrace();
      store().addAuthor("Charles Darwin");
      const draftId = store().activeDraftId;
      const charles = store().authors[1];
      store().applyAskStep(draftId, { kind: "sent", contributorId: grace.id, prefilled: false, at: 1 });
      const before = store().authors;
      store().applyAskStep(draftId, { kind: "sent", contributorId: grace.id, prefilled: true, at: 2 });
      expect(store().authors).toBe(before);
      store().applyAskStep(draftId, {
        kind: "reply",
        contributorId: grace.id,
        row: graceReply(grace.id, "Grace Hopper"),
        sentAt: 3,
        at: 4,
      });
      store().applyAskStep(draftId, { kind: "settle", contributorId: grace.id, choices: "theirs" });
      expect(store().authors[1]).toBe(charles);
    });

    it("stores a reply into a parked draft without switching to it", () => {
      const grace = addGrace();
      const home = store().activeDraftId;
      store().createDraft();
      const { outcome } = store().applyAskStep(home, {
        kind: "reply",
        contributorId: grace.id,
        row: graceReply(grace.id, "Grace Hopper"),
        sentAt: null,
        at: 3,
      });
      expect(outcome.kind).toBe("received");
      expect(store().activeDraftId).not.toBe(home);
      expect(store().drafts[home]?.asks[grace.id]?.reply).toBeDefined();
    });

    it("loads imported answers only for rows the roster keeps", () => {
      const grace = addGrace();
      store().loadAuthors(store().authors, { [grace.id]: ask, gone: ask });
      expect(store().asks).toEqual({ [grace.id]: ask });
    });

    it("marks an imported selfId as you only while that row is in the roster", () => {
      const grace = addGrace();
      store().loadAuthors(store().authors, undefined, "gone");
      expect(store().selfId).toBeNull();
      store().loadAuthors(store().authors, undefined, grace.id);
      expect(store().selfId).toBe(grace.id);
    });

    it("forgets who you are when your row leaves the roster", () => {
      const grace = addGrace();
      store().addAuthor("Charles Darwin");
      store().setSelfId(grace.id);
      store().loadAuthors(store().authors.filter((author) => author.id !== grace.id));
      expect(store().selfId).toBeNull();

      const charles = store().authors[0];
      if (!charles) throw new Error("expected Charles");
      store().setSelfId(charles.id);
      store().loadAuthors(store().authors);
      expect(store().selfId).toBe(charles.id);
      store().removeAuthor(charles.id);
      expect(store().selfId).toBeNull();
    });

    it("drops a contributor's ask when they are removed", () => {
      const grace = addGrace();
      store().applyAskPatch(store().activeDraftId, { rows: {}, asks: { [grace.id]: ask } });
      store().removeAuthor(grace.id);
      expect(store().asks).toEqual({});
    });

    it("drops the asks of rows a roster load without asks removes", () => {
      const grace = addGrace();
      store().applyAskPatch(store().activeDraftId, { rows: {}, asks: { [grace.id]: ask } });
      store().loadAuthors([createAuthor("Charles Darwin")]);
      expect(store().asks).toEqual({});
      store().loadAuthors([...store().authors, grace]);
      store().applyAskPatch(store().activeDraftId, { rows: {}, asks: { [grace.id]: ask } });
      store().loadAuthors(store().authors);
      expect(store().asks).toEqual({ [grace.id]: ask });
    });

    it("clears on reset, and does not travel into a duplicate", () => {
      const grace = addGrace();
      store().applyAskPatch(store().activeDraftId, { rows: {}, asks: { [grace.id]: ask } });
      const copy = store().duplicateDraft(store().activeDraftId);
      expect(copy && store().drafts[copy]?.asks).toEqual({});

      store().reset();
      expect(store().asks).toEqual({});
      expect(store().drafts[store().activeDraftId]?.asks).toEqual({});
    });
  });

  describe("this is me", () => {
    function addTwo() {
      store().addAuthor("Ana Lima");
      store().addAuthor("Ben White");
      const [ana, ben] = store().authors;
      if (!(ana && ben)) throw new Error("expected two contributors");
      return { ana, ben };
    }

    it("is kept per draft, through a switch away and back", () => {
      const { ana } = addTwo();
      store().setSelfId(ana.id);
      const home = store().activeDraftId;
      store().createDraft();
      expect(store().selfId).toBeNull();
      store().switchDraft(home);
      expect(store().selfId).toBe(ana.id);
    });

    it("leaves you out of the co-authors and their answers", () => {
      const { ana, ben } = addTwo();
      const draftId = store().activeDraftId;
      for (const { id } of [ana, ben]) {
        store().applyAskStep(draftId, { kind: "sent", contributorId: id, prefilled: false, at: 1 });
        const row = createAuthor(id === ana.id ? ana.name : ben.name, {
          id,
          contributions: ROLE_NAMES.map((role) => ({ role, score: role === "Software" ? 100 : 0 })),
        });
        store().applyAskStep(draftId, { kind: "reply", contributorId: id, row, sentAt: 2, at: 3 });
      }
      expect(askSummary(store().authors, store().asks, null)).toEqual({ total: 2, asked: 2, answered: 2, open: 2 });
      store().setSelfId(ana.id);
      expect(askSummary(store().authors, store().asks, store().selfId)).toEqual({
        total: 1,
        asked: 1,
        answered: 1,
        open: 1,
      });
    });

    it("counts a co-author as asked before they answer", () => {
      const { ben } = addTwo();
      expect(askSummary(store().authors, store().asks, null)).toEqual({ total: 2, asked: 0, answered: 0, open: 0 });
      store().applyAskStep(store().activeDraftId, { kind: "sent", contributorId: ben.id, prefilled: false, at: 1 });
      expect(askSummary(store().authors, store().asks, null)).toEqual({ total: 2, asked: 1, answered: 0, open: 0 });
    });

    it("follows the row into a duplicate, and clears on reset", () => {
      const { ben } = addTwo();
      store().setSelfId(ben.id);
      const copy = store().duplicateDraft(store().activeDraftId);
      const duplicate = copy ? store().drafts[copy] : undefined;
      expect(duplicate?.selfId).toBe(duplicate?.authors[1]?.id);
      expect(duplicate?.selfId).not.toBe(ben.id);

      store().reset();
      expect(store().selfId).toBeNull();
    });

    it("survives a repair, and a malformed one is dropped", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const merged = merge?.(
        {
          activeDraftId: "d1",
          drafts: {
            d1: { authors: [{ ...createAuthor("Ana Lima"), id: "ana-1" }], selfId: "ana-1" },
            d2: { selfId: "not an id" },
            d3: { authors: [createAuthor("Ben Okafor")], selfId: "gone-1" },
          },
        },
        initial,
      ) as typeof initial;
      expect(merged.selfId).toBe("ana-1");
      expect(merged.drafts.d2?.selfId).toBeNull();
      expect(merged.drafts.d3?.selfId).toBeNull();
      const saved = useContributionStore.persist.getOptions().partialize?.(merged) as { drafts: Record<string, Draft> };
      expect(saved.drafts.d1?.selfId).toBe("ana-1");
    });
  });

  describe("groups", () => {
    it("adds a group in list order, refuses an unusable name and a bad ROR id", () => {
      store().addAuthor("Ana Lima");
      const id = store().addGroup("The COVIDSurg Collaborative", { alias: "COVIDSurg", ror: "05dxps055" });
      expect(store().authors.map((a) => [a.kind, a.name])).toEqual([
        ["person", "Ana Lima"],
        ["group", "The COVIDSurg Collaborative"],
      ]);
      expect(store().authors[1]).toMatchObject({ id, initials: "COVIDSurg", ror: "05dxps055" });
      expect(store().addGroup("123")).toBeNull();
      expect(store().addGroup("Bad ROR", { ror: "05dxps056" })).toBeNull();
      expect(store().authors).toHaveLength(2);
    });

    it("scores a group, edits it, and clears a field with null", () => {
      const id = store().addGroup("Study Group") ?? "";
      store().setAuthorScore(id, 0, 100);
      expect(store().updateGroup(id, { alias: "SG", membersAre: "authors", members: [{ name: "Ana" }] })).toBe(true);
      expect(store().authors[0]).toMatchObject({ alias: "SG", initials: "SG", membersAre: "authors" });
      expect(store().authors[0]?.contributions[0]?.score).toBe(100);
      store().updateGroup(id, { alias: null, name: "Study Consortium" });
      expect(store().authors[0]).toMatchObject({ name: "Study Consortium", initials: "SC" });
      expect(store().authors[0]).not.toHaveProperty("alias");
      expect(store().updateGroup("missing", { alias: "x" })).toBe(false);
      expect(store().updateAuthorName(id, "Renamed Group")).toBe(true);
      expect(store().authors[0]).toMatchObject({ kind: "group", name: "Renamed Group" });
    });

    it("is never corresponding, has no ORCID iD, and cannot be you", () => {
      const id = store().addGroup("Study Group") ?? "";
      store().setAuthorMarker(id, "corresponding", true);
      store().setAuthorMarker(id, "equalContribution", true);
      store().updateAuthorOrcid(id, "0000-0002-1825-0097");
      store().setSelfId(id);
      expect(store().authors[0]).not.toHaveProperty("corresponding");
      expect(store().authors[0]).not.toHaveProperty("orcid");
      expect(store().selfId).toBeNull();
      expect(store().updateGroup(store().addAuthor("Ana Lima") ?? "", { alias: "x" })).toBe(false);
    });

    it("keeps a member's name and drops the link when the person row is deleted", () => {
      const ana = store().addAuthor("Ana Lima") ?? "";
      const group = store().addGroup("Study Group", {
        members: [{ name: "Ana Lima", personId: ana }],
        contactId: ana,
      });
      expect(store().authors[1]).toMatchObject({ contactId: ana, members: [{ name: "Ana Lima", personId: ana }] });
      store().removeAuthor(ana);
      expect(store().authors).toHaveLength(1);
      expect(store().authors[0]).toMatchObject({ id: group, members: [{ name: "Ana Lima" }] });
      expect(store().authors[0]).not.toHaveProperty("contactId");
    });

    it("repairs a stored group, drops a bad ROR id and a dead link, and reads a save from before groups", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const { kind: _kind, ...legacy } = createAuthor("Ana Lima");
      const merged = merge?.(
        {
          activeDraftId: "d1",
          drafts: {
            d1: {
              authors: [
                { ...legacy, id: "ana" },
                {
                  kind: "group",
                  id: "g1",
                  name: "Study Group",
                  ror: "nope",
                  membersAre: "something",
                  members: [{ name: "Ana", personId: "ana" }, { name: "Ben", personId: "gone" }, { name: "" }, 4],
                  contactId: "ana",
                  contributions: [{ role: "Software", score: 100 }],
                },
              ],
              selfId: "g1",
            },
          },
        },
        initial,
      ) as typeof initial;
      expect(merged.authors[0]).toMatchObject({ kind: "person", name: "Ana Lima" });
      expect(merged.authors[1]).toMatchObject({
        kind: "group",
        membersAre: "collaborators",
        members: [{ name: "Ana", personId: "ana" }, { name: "Ben" }],
        contactId: "ana",
      });
      expect(merged.authors[1]).not.toHaveProperty("ror");
      expect(merged.selfId).toBeNull();
    });

    it("refuses more members than a group holds, instead of cutting the list", () => {
      const id = store().addGroup("Big Group") ?? "";
      const members = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `Member ${i}` }));
      expect(store().updateGroup(id, { members: members(MAX_GROUP_MEMBERS + 1) })).toBe(false);
      expect(store().authors[0]).toMatchObject({ members: [] });
      expect(store().addGroup("Bigger Group", { members: members(MAX_GROUP_MEMBERS + 1) })).toBeNull();
      expect(store().updateGroup(id, { members: members(MAX_GROUP_MEMBERS) })).toBe(true);
    });

    it("links a copied draft's group to the copy's rows", () => {
      const ana = store().addAuthor("Ana Lima") ?? "";
      store().addGroup("Study Group", { members: [{ name: "Ana Lima", personId: ana }], contactId: ana });
      const copyId = store().duplicateDraft(store().activeDraftId) ?? "";
      const [person, group] = store().drafts[copyId]?.authors ?? [];
      expect(person?.id).not.toBe(ana);
      expect(group).toMatchObject({ contactId: person?.id, members: [{ name: "Ana Lima", personId: person?.id }] });
    });

    it("re-points a stored link when the person's id is replaced", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const merged = merge?.(
        {
          activeDraftId: "d1",
          drafts: {
            d1: {
              authors: [
                { ...createAuthor("Ana Lima"), id: "a b" },
                {
                  kind: "group",
                  id: "g1",
                  name: "Study Group",
                  members: [{ name: "Ana", personId: "a b" }],
                  contactId: "a b",
                  contributions: [],
                },
              ],
            },
          },
        },
        initial,
      ) as typeof initial;
      const [person, group] = merged.authors;
      expect(person?.id).not.toBe("a b");
      expect(group).toMatchObject({ contactId: person?.id, members: [{ name: "Ana", personId: person?.id }] });
    });

    it("stores under version 7", () => {
      expect(PERSIST_VERSION).toBe(7);
    });
  });

  describe("another tab", () => {
    let hydrated: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(true);
      globalThis.localStorage.clear();
      return () => {
        hydrated.mockRestore();
        globalThis.localStorage.clear();
      };
    });

    /**
     * Another tab: its own adapter over the same localStorage, saving `drafts`
     * with `active` open. It has read nothing, so it deletes nothing.
     */
    function saveFromOtherTab(active: string, drafts: Record<string, Partial<Draft>>, uiLocale: LocaleCode = "en") {
      announcingStorage().setItem(PERSIST_KEY, {
        state: { drafts: drafts as Record<string, Draft>, activeDraftId: active, uiLocale, welcomeSeen: true },
        version: PERSIST_VERSION,
      });
    }
    const storageEvent = (key: string) => new StorageEvent("storage", { key, storageArea: globalThis.localStorage });

    it("writes nothing for a change storage does not keep", () => {
      store().setTitle("Saved");
      const writes = vi.spyOn(Storage.prototype, "setItem");
      store().setReviewHighlight({ contributorId: "a", target: "corresponding" });
      store().setInspectorTab("review");
      expect(writes).not.toHaveBeenCalled();
      store().setTitle("Edited");
      expect(writes).toHaveBeenCalled();
      writes.mockRestore();
    });

    it("adopts the other tab's save of the open draft without writing it back", () => {
      store().setTitle("Mine");
      const held = store().activeDraftId;
      store().createDraft();
      store().setTitle("Open here");
      const open = store().activeDraftId;
      const stored = JSON.parse(globalThis.localStorage.getItem(PERSIST_KEY) ?? "{}");
      const settings = { ...DEFAULT_HEATMAP_SETTINGS, legend: false };
      saveFromOtherTab(
        open,
        { [open]: { ...stored.state.drafts[open], title: "Edited there", heatmapSettings: settings } },
        "nl",
      );

      const writes = vi.spyOn(Storage.prototype, "setItem");
      expect(followOtherTab(storageEvent(PERSIST_KEY))).toBe(true);

      expect(store().activeDraftId).toBe(open);
      expect(store().title).toBe("Edited there");
      expect(store().heatmapSettings).toEqual(settings);
      expect(store().uiLocale).toBe("nl");
      // This tab's other draft is still here.
      expect(store().drafts[held]?.title).toBe("Mine");
      // Writing back would wake the other tab, which would adopt, write back...
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();
    });

    it("stays put when the other tab saved a different draft", () => {
      store().setTitle("Open here");
      const open = store().activeDraftId;
      // Saving parks this tab's draft into its own key: same content, new key.
      saveFromOtherTab("theirs", { theirs: { id: "theirs", title: "Their paper" } });

      expect(followOtherTab(storageEvent(PERSIST_KEY))).toBe(false);
      expect(followOtherTab(storageEvent(`${PERSIST_KEY}:draft:${open}`))).toBe(false);
      expect(store().activeDraftId).toBe(open);
      expect(store().title).toBe("Open here");
    });

    // Reading storage to check for a change must not teach this tab's adapter
    // about drafts only the other tab holds: its next save would count them
    // as deleted here and remove them from storage.
    it("never deletes a draft only the other tab holds", () => {
      store().setTitle("Open here");
      saveFromOtherTab("theirs", { theirs: { id: "theirs", title: "Their paper" } });
      expect(followOtherTab(storageEvent(PERSIST_KEY))).toBe(false);

      store().setTitle("Edited here");

      const everything = Object.keys(globalThis.localStorage)
        .map((key) => globalThis.localStorage.getItem(key))
        .join("\n");
      expect(everything).toContain("Their paper");
    });

    it("removes a draft adopted from the other tab when it is deleted here", () => {
      store().setTitle("Open here");
      const open = store().activeDraftId;
      const stored = JSON.parse(globalThis.localStorage.getItem(PERSIST_KEY) ?? "{}");
      saveFromOtherTab(open, {
        [open]: { ...stored.state.drafts[open], title: "Edited there" },
        theirs: { ...stored.state.drafts[open], id: "theirs", title: "Their paper" },
      });
      expect(followOtherTab(storageEvent(PERSIST_KEY))).toBe(true);
      expect(followOtherTab(storageEvent(`${PERSIST_KEY}:draft:theirs`))).toBe(false);
      expect(store().drafts.theirs?.title).toBe("Their paper");

      store().deleteDraft("theirs");

      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:theirs`)).toBeNull();
      expect(globalThis.localStorage.getItem(PERSIST_KEY)).not.toContain("Their paper");
    });

    /** This tab after a load: `x` open, `y` parked with the title "Y0". */
    async function loadedWithParked() {
      store().setTitle("X0");
      const first = store().activeDraftId;
      store().createDraft();
      store().setTitle("Y0");
      const y = store().activeDraftId;
      store().switchDraft(first);
      await useContributionStore.persist.rehydrate();
      // The restore re-keys the initial draft's id.
      return { x: store().activeDraftId, y };
    }

    /** The other tab opens `y` and saves an edit to it. */
    function editParkedThere(y: string) {
      const stored = JSON.parse(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:${y}`) ?? "{}");
      saveFromOtherTab(y, { [y]: { ...stored, title: "Y1" } });
    }
    const titleOnDisk = (id: string) =>
      JSON.parse(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:${id}`) ?? "{}").title;

    it("takes in the other tab's edit of a draft parked here, and never saves its old copy over it", async () => {
      const { x, y } = await loadedWithParked();
      editParkedThere(y);

      expect(followOtherTab(storageEvent(PERSIST_KEY))).toBe(false);
      expect(store().activeDraftId).toBe(x);
      expect(store().drafts[y]?.title).toBe("Y1");

      store().setTitle("X1");
      expect(titleOnDisk(y)).toBe("Y1");
      store().switchDraft(y);
      expect(store().title).toBe("Y1");
    });

    it("keeps the other tab's edit when this tab saves before hearing of it", async () => {
      const { y } = await loadedWithParked();
      editParkedThere(y);

      // The storage event is still queued: this tab's save comes first.
      store().setTitle("X1");
      expect(titleOnDisk(y)).toBe("Y1");
      // By the time the event runs, the main key holds this tab's save again.
      expect(followOtherTab(storageEvent(PERSIST_KEY))).toBe(false);
      await Promise.resolve();
      expect(store().drafts[y]?.title).toBe("Y1");
    });

    it("lists a draft the other tab just created when this tab saves before hearing of it", async () => {
      const { y } = await loadedWithParked();
      const stored = JSON.parse(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:${y}`) ?? "{}");
      saveFromOtherTab("fresh", { fresh: { ...stored, id: "fresh", title: "New there" } });

      store().setTitle("X1");
      followOtherTab(storageEvent(PERSIST_KEY));
      await Promise.resolve();
      expect(store().drafts.fresh?.title).toBe("New there");
    });

    it("takes in a parked draft the other tab saved to its own key", async () => {
      const { y } = await loadedWithParked();
      const stored = JSON.parse(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:${y}`) ?? "{}");
      globalThis.localStorage.setItem(`${PERSIST_KEY}:draft:${y}`, JSON.stringify({ ...stored, title: "Y1" }));

      expect(followOtherTab(storageEvent(`${PERSIST_KEY}:draft:${y}`))).toBe(false);
      expect(store().drafts[y]?.title).toBe("Y1");
    });

    // Another tab saves on every keystroke: one event must not parse the whole shelf.
    it("reads only the key that changed", async () => {
      await loadedWithParked();
      const reads = vi.spyOn(Storage.prototype, "getItem");
      followOtherTab(storageEvent(PERSIST_KEY));
      expect(reads.mock.calls).toEqual([[PERSIST_KEY]]);
      reads.mockRestore();
    });

    it("ignores events it cannot act on", () => {
      store().setTitle("Open here");
      const fromSession = new StorageEvent("storage", { key: PERSIST_KEY, storageArea: globalThis.sessionStorage });
      expect(followOtherTab(fromSession)).toBe(false);

      hydrated.mockReturnValue(false);
      expect(followOtherTab(storageEvent(PERSIST_KEY))).toBe(false);
      expect(store().title).toBe("Open here");
    });

    // A version bump alone cannot protect a newer build's data from a tab that
    // was already open on the same draft: it never re-reads that draft. Its
    // next save is what has to stop.
    // The real store's adapter yields once per page, so this is the one test
    // that sees it do so.
    it("never saves over a newer build's save of the draft open here, and reloads instead", () => {
      store().setTitle("Open here");
      const open = store().activeDraftId;
      const stored = JSON.parse(globalThis.localStorage.getItem(PERSIST_KEY) ?? "{}");
      const reply = { contributions: [], sentAt: 9 };
      const newerSave = JSON.stringify({
        state: {
          drafts: { [open]: { ...stored.state.drafts[open], asks: { grace: { sentAt: 1, prefilled: false, reply } } } },
          activeDraftId: open,
        },
        version: PERSIST_VERSION + 1,
      });
      globalThis.localStorage.setItem(PERSIST_KEY, newerSave);
      // Not adopted, but this idle tab reloads into the newer build at once.
      expect(followOtherTab(storageEvent(PERSIST_KEY))).toBe(false);
      expect(reloadForNewerSave).toHaveBeenCalledTimes(1);

      store().setTitle("Edited here");

      expect(globalThis.localStorage.getItem(PERSIST_KEY)).toBe(newerSave);
      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:${open}`)).toBeNull();
      expect(reloadForNewerSave).toHaveBeenCalledTimes(1);
    });

    it("keeps the open draft when the other tab deleted it", () => {
      store().setTitle("Open here");
      saveFromOtherTab("theirs", { theirs: { id: "theirs", title: "Their paper" } });
      globalThis.localStorage.removeItem(`${PERSIST_KEY}:draft:${store().activeDraftId}`);

      expect(followOtherTab(storageEvent(PERSIST_KEY))).toBe(false);
      expect(store().title).toBe("Open here");
    });

    it("ignores keys that are not the open draft's", () => {
      store().setTitle("Open here");
      const open = store().activeDraftId;
      saveFromOtherTab(open, { [open]: { id: open, title: "Edited there" } });

      expect(followOtherTab(storageEvent(`${PERSIST_KEY}:draft:someone-else`))).toBe(false);
      expect(followOtherTab(storageEvent("unrelated"))).toBe(false);
      expect(store().title).toBe("Open here");
    });
  });

  describe("first-draft id", () => {
    it("replaces the SSR-constant draft-1 id with a UUID at hydration", async () => {
      await useContributionStore.persist.rehydrate();
      expect(store().activeDraftId).not.toBe("draft-1");
    });
  });

  describe("persistence", () => {
    it("persists draft data and the interface language, but nothing ephemeral", () => {
      // `welcomeOpen` is deliberately absent: a re-opened "How it works" must
      // not survive a reload as a fake first run.
      const options = useContributionStore.persist.getOptions();
      const persisted = options.partialize?.(store()) ?? {};
      // Storage sees the normalized shape: drafts in one map, plus the
      // preferences that belong to the person rather than to any paper.
      expect(Object.keys(persisted).sort()).toEqual([
        "activeDraftId",
        "drafts",
        "lastToolchain",
        "normsField",
        "uiLocale",
        "welcomeSeen",
      ]);
    });

    it("keeps the field-norms choice as a preference across drafts and reloads", async () => {
      store().setNormsField("Medicine");
      store().createDraft();
      expect(store().normsField).toBe("Medicine");
      const stored = JSON.parse(globalThis.localStorage.getItem(PERSIST_KEY) ?? "{}");
      expect(stored.state.normsField).toBe("Medicine");
      await useContributionStore.persist.rehydrate();
      expect(store().normsField).toBe("Medicine");
    });

    it("loads a save from before field norms with no field picked", () => {
      store().setNormsField("Medicine");
      const options = useContributionStore.persist.getOptions();
      expect(options.merge?.({ activeDraftId: "paper", drafts: { paper: {} } }, store())).toMatchObject({
        normsField: null,
      });
    });

    it("normalizes legacy Portuguese and Chinese locale aliases on load", () => {
      // Owned by the repair pass in `merge`, which runs on every load, not by
      // a migration step: a version bump is not required for a legacy alias.
      const options = useContributionStore.persist.getOptions();
      expect(
        options.merge?.(
          {
            uiLocale: "pt",
            activeDraftId: "paper",
            drafts: { paper: { outputLocale: "zh" } },
          },
          store(),
        ),
      ).toMatchObject({
        uiLocale: "pt-PT",
        drafts: { paper: { outputLocale: "zh-Hans" } },
      });
    });

    it("discards a draft from a newer version rather than guessing", () => {
      // A rolled-back deploy or a second tab on an older bundle. There is no
      // way to walk a schema backwards, so a fresh start beats a half-read one.
      const migrate = useContributionStore.persist.getOptions().migrate;
      expect(migrate?.({ title: "from the future" }, 99)).toEqual({});
    });

    it("discards a persisted value that is not an object", async () => {
      const { migrate, merge } = useContributionStore.persist.getOptions();
      for (const garbage of [null, "corrupted"]) {
        const next = merge?.(await migrate?.(garbage, 0), useContributionStore.getState());
        expect(next?.authors).toEqual([]);
        expect(next?.drafts[next.activeDraftId]).toBeDefined();
      }
    });

    /**
     * Repair runs on every load, not only on a version change: a draft can be
     * malformed while its version is current (hand-edited storage, a
     * half-written value from a crashed tab). `normalizeRoster` throws on a
     * contributor it cannot rebuild and runs on every list edit, so one bad row
     * would make add/remove/rename all throw uncaught.
     */
    it("holds a refused save until a save works again", () => {
      const storage = useContributionStore.persist.getOptions().storage;
      if (!storage) throw new Error("expected a storage adapter");
      // Writes are refused before the restore lands; this is about the ones
      // after it, where a full quota is the realistic failure.
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(true);
      // Spy on jsdom's Storage.prototype: a spy on the instance is stored as
      // an item and never called.
      const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("QuotaExceededError");
      });

      const state = { drafts: {}, activeDraftId: "a", uiLocale: "en" as const, welcomeSeen: true };
      storage.setItem("credit-generator-state", { state, version: 1 });
      expect(store().saveFailure).toBe("full");
      storage.setItem("credit-generator-state", { state: { ...state, welcomeSeen: false }, version: 1 });
      expect(store().saveFailure).toBe("full");

      full.mockRestore();
      storage.setItem("credit-generator-state", { state, version: 1 });
      expect(store().saveFailure).toBeNull();
      hydrated.mockRestore();
    });

    it("says storage is blocked, not full, when the browser blocks site data", () => {
      const storage = useContributionStore.persist.getOptions().storage;
      if (!storage) throw new Error("expected a storage adapter");
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(true);
      const state = { drafts: {}, activeDraftId: "a", uiLocale: "en" as const, welcomeSeen: true };
      const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      });

      storage.setItem("credit-generator-state", { state, version: 1 });

      expect(store().saveFailure).toBe("blocked");
      blocked.mockRestore();
      hydrated.mockRestore();
    });

    it("does not call a failure blocked while storage itself is reachable", () => {
      const storage = useContributionStore.persist.getOptions().storage;
      if (!storage) throw new Error("expected a storage adapter");
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(true);
      const failing = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new TypeError("Do not know how to serialize a BigInt");
      });

      const state = { drafts: {}, activeDraftId: "a", uiLocale: "en" as const, welcomeSeen: true };
      storage.setItem("credit-generator-state", { state, version: 1 });

      expect(store().saveFailure).toBe("full");
      failing.mockRestore();
      hydrated.mockRestore();
    });

    it("restores once, never over what this tab holds", async () => {
      const rehydrate = vi.spyOn(useContributionStore.persist, "rehydrate");
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(false);
      await ensureHydrated();
      expect(rehydrate).toHaveBeenCalledTimes(1);

      hydrated.mockReturnValue(true);
      await ensureHydrated();
      expect(rehydrate).toHaveBeenCalledTimes(1);
      hydrated.mockRestore();
      rehydrate.mockRestore();
    });

    it("survives a normalize/denormalize round trip", () => {
      // The one contract that matters here: what partialize writes, merge must
      // read back as the same live workspace.
      const options = useContributionStore.persist.getOptions();
      store().addAuthor("Grace Hopper");
      store().setTitle("First paper");
      const other = store().createDraft();
      if (!other) throw new Error("expected a new draft");
      store().setTitle("Second paper");

      const written = JSON.parse(JSON.stringify(options.partialize?.(store())));
      const restored = options.merge?.(written, initial) as typeof initial;

      expect(restored.title).toBe("Second paper");
      expect(Object.keys(restored.drafts)).toHaveLength(2);
      expect(
        Object.values(restored.drafts)
          .map((draft) => draft.title)
          .sort(),
      ).toEqual(["First paper", "Second paper"]);
    });

    it("falls back to one empty draft when storage holds none", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const merged = merge?.({ uiLocale: "nl" }, initial) as typeof initial;
      expect(Object.keys(merged.drafts)).toHaveLength(1);
      expect(merged.activeDraftId).toBeTruthy();
      expect(merged.authors).toHaveLength(0);
      expect(merged.uiLocale).toBe("nl");
    });

    it("drops contributors that would throw on the next edit", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const good = createAuthor("Grace B. Hopper");
      const merged = merge?.(
        {
          activeDraftId: "d1",
          drafts: { d1: { authors: [{ ...good, name: "A".repeat(600) }, { ...good, name: "12345" }, good] } },
        },
        initial,
      ) as { authors: { name: string }[] };

      expect(merged.authors.map((a) => a.name)).toEqual(["Grace B. Hopper"]);
    });

    it("reads an unversioned value as version 0, and survives storage that refuses reads", () => {
      const storage = announcingStorage();
      globalThis.localStorage.setItem(PERSIST_KEY, JSON.stringify({ state: { activeDraftId: "a" } }));
      expect(storage.getItem(PERSIST_KEY)).toMatchObject({ version: 0 });

      // Blocked storage (SecurityError) has nothing to back up or clean up.
      const blocked = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });
      expect(() => storage.getItem(PERSIST_KEY)).not.toThrow();
      blocked.mockRestore();
      globalThis.localStorage.clear();
    });

    // A browser blocking site data throws on any touch of `window.localStorage`.
    it("restores, and takes edits, when the browser blocks storage", async () => {
      const blocked = vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });
      await useContributionStore.persist.rehydrate();
      expect(useContributionStore.persist.hasHydrated()).toBe(true);
      expect(store().addAuthor("Grace Hopper")).toBeTruthy();
      expect(() => store().deleteAllDrafts()).not.toThrow();
      blocked.mockRestore();
    });

    it("clears an unreadable persisted value rather than failing hydration forever", () => {
      // A truncated write from a crashed tab. Left in place, zustand's
      // JSON.parse would reject hydration on every visit: hasHydrated never
      // flips, the inputs stay readOnly, and the write guard drops every save.
      const storage = useContributionStore.persist.getOptions().storage;
      if (!storage) throw new Error("expected a storage adapter");
      globalThis.localStorage.setItem("credit-generator-state", "{truncated");

      expect(storage.getItem("credit-generator-state")).toBeNull();
      // Removed, not just skipped: the next save must not sit behind it.
      expect(globalThis.localStorage.getItem("credit-generator-state")).toBeNull();
      // ...but kept aside, so a person can still recover it by hand.
      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:unreadable`)).toBe("{truncated");
      globalThis.localStorage.clear();
    });

    it("gives a repeated id a fresh one and fills a short contributions list", async () => {
      const ana = createAuthor("Ana Lima", { id: "dup" });
      const short = { ...createAuthor("Ben Okafor"), contributions: [{ role: "Software", score: 100 }] };
      globalThis.localStorage.setItem(
        PERSIST_KEY,
        JSON.stringify({
          state: { activeDraftId: "d1", drafts: { d1: { authors: [ana, { ...ana, name: "Ana Souza" }, short] } } },
          version: PERSIST_VERSION,
        }),
      );
      await useContributionStore.persist.rehydrate();
      const ids = store().authors.map((author) => author.id);
      expect(ids[0]).toBe("dup");
      expect(new Set(ids).size).toBe(3);
      expect(store().authors.map((author) => author.contributions.length)).toEqual(Array(3).fill(CREDIT_ROLES.length));
      expect(store().authors[2]?.contributions.find((c) => c.role === "Software")?.score).toBe(100);
    });

    it("drops a malformed iD or contributions list, not the contributor", () => {
      // createAuthor throws on a bad ORCID and iterates contributions, and it
      // runs inside the reducer on every list edit: a field that would throw
      // there must cost the field, never the workspace.
      const merge = useContributionStore.persist.getOptions().merge;
      const good = createAuthor("Grace B. Hopper");
      const merged = merge?.(
        {
          activeDraftId: "d1",
          drafts: {
            d1: {
              authors: [
                { ...good, orcid: "not-an-orcid" },
                { ...createAuthor("Charles Darwin"), contributions: "corrupt" },
                { ...createAuthor("Katherine Johnson"), contributions: [null, { role: "Software", score: 100 }] },
              ],
            },
          },
        },
        initial,
      ) as typeof initial;

      expect(merged.authors.map((a) => a.name)).toEqual(["Grace B. Hopper", "Charles Darwin", "Katherine Johnson"]);
      expect(merged.authors[0]?.orcid).toBeUndefined();
      // Every role is listed, unscored where the save had nothing usable.
      const scored = (index: number) => merged.authors[index]?.contributions.filter((c) => c.score > 0);
      expect(merged.authors[1]?.contributions).toHaveLength(CREDIT_ROLES.length);
      expect(scored(1)).toEqual([]);
      expect(merged.authors[2]?.contributions).toHaveLength(CREDIT_ROLES.length);
      expect(scored(2)).toEqual([{ role: "Software", score: 100 }]);
    });

    it("derives a contributor's name parts and initials from the name when the save lacks them", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const grace = createAuthor("Grace B. Hopper");
      const { id, name, contributions } = grace;
      const merged = merge?.(
        { activeDraftId: "d1", drafts: { d1: { authors: [{ id, name, contributions }] } } },
        initial,
      ) as typeof initial;

      expect(merged.authors).toEqual([grace]);
    });

    it.each(["firstName", "middleName", "surname", "initials"] as const)(
      "repairs malformed saved %s without replacing valid custom name fields",
      (field) => {
        const merge = useContributionStore.persist.getOptions().merge;
        const grace = { ...createAuthor("Grace B. Hopper"), initials: "GH" };
        const derived = createAuthor(grace.name);
        for (const value of [null, 42, { bad: true }, "x".repeat(501)]) {
          const merged = merge?.(
            { activeDraftId: "d1", drafts: { d1: { authors: [{ ...grace, [field]: value }] } } },
            initial,
          ) as typeof initial;
          expect(merged.authors).toEqual([{ ...grace, [field]: derived[field] }]);
          expect(() => toJson(merged.authors)).not.toThrow();
          const repaired = merged.authors[0];
          if (!repaired) throw new Error("Contributor lost during repair");
          expect(renderToStaticMarkup(createElement(InitialsChip, { author: repaired }))).toContain(
            field === "initials" ? ">GBH<" : ">GH<",
          );
        }
      },
    );

    it("repairs invalid saved ids, contributor types and author flags", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const grace = createAuthor("Grace B. Hopper");
      const merged = merge?.(
        {
          activeDraftId: "d1",
          drafts: {
            d1: {
              authors: [
                { ...grace, id: 42, contributorType: "other", equalContribution: "false", corresponding: "false" },
              ],
            },
          },
        },
        initial,
      ) as typeof initial;
      expect(merged.authors).toEqual([{ ...grace, id: expect.any(String) }]);
      expect(() => toJson(merged.authors)).not.toThrow();
    });

    it("drops a hand-edited claim or ask entry rather than trusting it", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const merged = merge?.(
        {
          activeDraftId: "d1",
          drafts: {
            d1: {
              // A claim is a lock: an id that a URL fragment would mangle, or a
              // half-written one, must not be honoured.
              claim: { contributorId: "not a valid id", sourceDraftId: "src-1" },
              authors: [{ ...createAuthor("Ana Lima"), id: "good-id" }],
              asks: {
                // No row left to ask.
                "gone-id": { sentAt: 5, prefilled: false },
                "bad id": { sentAt: 1, prefilled: true },
                "good-id": { sentAt: 2, prefilled: false },
                "no-time": { prefilled: true },
                "no-kind": { sentAt: 3 },
                "not-an-object": 4,
              },
            },
          },
        },
        initial,
      ) as typeof initial;

      expect(merged.claim).toBeNull();
      expect(merged.asks).toEqual({ "good-id": { sentAt: 2, prefilled: false } });
    });

    it("turns the old asked timestamps into pre-filled asks", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const merged = merge?.(
        {
          activeDraftId: "d1",
          drafts: {
            d1: {
              authors: [
                { ...createAuthor("Ana Lima"), id: "good-id" },
                { ...createAuthor("Ben Okafor"), id: "another-good-id" },
              ],
              asked: { "bad id": 1, "good-id": 2, "another-good-id": "yesterday" },
            },
            d2: { authors: [{ ...createAuthor("Grace Hopper"), id: "grace" }], asked: { grace: 5 } },
          },
        },
        initial,
      ) as typeof initial;

      // Every ask before blank asks existed included the asker's guess.
      expect(merged.asks).toEqual({ "good-id": { sentAt: 2, prefilled: true } });
      expect(merged.drafts.d2?.asks).toEqual({ grace: { sentAt: 5, prefilled: true } });
      expect(merged.drafts.d2).not.toHaveProperty("asked");
      // Persisted through the live draft too, not only the shelf.
      const saved = useContributionStore.persist.getOptions().partialize?.(merged) as { drafts: Record<string, Draft> };
      expect(saved.drafts.d1).not.toHaveProperty("asked");
    });

    // A later build adds fields (a co-author's reply on an ask, say). An older
    // tab that loads them and saves must write them back untouched.
    it("keeps keys it does not know, on drafts and on asks, through load and save", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const reply = {
        contributions: [],
        equalContribution: false,
        corresponding: false,
        sentAt: 9,
        receivedAt: 10,
        decisions: {},
        relay: "a later key",
      };
      const merged = merge?.(
        {
          activeDraftId: "d1",
          drafts: {
            d1: {
              future: "kept",
              authors: [
                { ...createAuthor("Grace Hopper"), id: "grace" },
                { ...createAuthor("Charles Babbage"), id: "charles" },
              ],
              asks: {
                grace: { sentAt: 1, prefilled: false, reply },
                charles: { sentAt: 2, prefilled: true, reply: { contributions: "garbled" } },
              },
            },
            d2: { future: "kept too" },
          },
        },
        initial,
      ) as typeof initial;
      useContributionStore.setState(merged);
      store().setTitle("Edited here");

      const saved = useContributionStore.persist.getOptions().partialize?.(store()) as {
        drafts: Record<string, Draft & { future?: string }>;
      };
      expect(saved.drafts.d1?.future).toBe("kept");
      expect(saved.drafts.d1?.title).toBe("Edited here");
      expect(saved.drafts.d1?.asks.grace).toEqual({ sentAt: 1, prefilled: false, reply });
      // A malformed reply costs the reply, not the ask.
      expect(saved.drafts.d1?.asks.charles).toEqual({ sentAt: 2, prefilled: true });
      expect(saved.drafts.d2?.future).toBe("kept too");
    });

    it("loads an older draft in one hue only when its owner had picked one", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const load = (d1: object) =>
        (merge?.({ activeDraftId: "d1", drafts: { d1 } }, initial) as typeof initial | undefined)?.colorByContributor;
      expect(load({ heatmapMonoColor: "#009e73" })).toBe(false);
      expect(load({})).toBe(true);
      // A damaged colour is repaired to the default, so it counts as untouched.
      expect(load({ heatmapMonoColor: "red;" })).toBe(true);
      expect(load({ heatmapMonoColor: "#009e73", colorByContributor: true })).toBe(true);
    });

    it("drops a damaged heatmap colour instead of tinting the page with it", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const merged = merge?.(
        { activeDraftId: "d1", drafts: { d1: { heatmapMonoColor: "red;" } } },
        initial,
      ) as typeof initial;
      expect(merged.heatmapMonoColor).toBe(DEFAULT_MONO_COLOR);
    });

    it("keeps colour by contributor per draft", () => {
      store().setColorByContributor(false);
      const first = store().activeDraftId;
      store().createDraft();
      expect(store().colorByContributor).toBe(true);
      store().switchDraft(first);
      expect(store().colorByContributor).toBe(false);
    });

    it("keeps a well-formed claim through the repair pass", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const claim = { contributorId: "contributor-1", sourceDraftId: "draft-2" };
      const merged = merge?.({ activeDraftId: "d1", drafts: { d1: { claim } } }, initial) as typeof initial;
      expect(merged.claim).toEqual(claim);
    });

    it("parks each held draft in its own key, and reads the shelf back as one map", () => {
      const storage = useContributionStore.persist.getOptions().storage;
      if (!storage) throw new Error("expected a storage adapter");
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(true);
      globalThis.localStorage.clear();

      const draft = (id: string, title: string): Draft => ({
        id,
        title,
        authors: [],
        inputMode: "toggle",
        heatmapMonoColor: "#2563eb",
        colorByContributor: false,
        transpose: false,
        initials: false,
        statementOptions: DEFAULT_STATEMENT_OPTIONS,
        heatmapSettings: null,
        outputLocale: "en",
        updatedAt: 0,
        claim: null,
        asks: {},
        selfId: null,
      });
      const state = {
        drafts: { a: draft("a", "Active paper"), b: draft("b", "Held paper") },
        activeDraftId: "a",
        uiLocale: "en" as const,
        welcomeSeen: true,
      };
      storage.setItem(PERSIST_KEY, { state, version: PERSIST_VERSION });

      // The active draft rides in the main key; only the shelf gets its own,
      // so a grid click does not re-serialize every held paper.
      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:a`)).toBeNull();
      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:b`)).toContain("Held paper");

      const read = storage.getItem(PERSIST_KEY) as { state: typeof state } | null;
      expect(Object.keys(read?.state.drafts ?? {}).sort()).toEqual(["a", "b"]);
      expect(read?.state.drafts.b?.title).toBe("Held paper");

      // A deleted draft's key would otherwise resurrect it on the next load.
      storage.setItem(PERSIST_KEY, { state: { ...state, drafts: { a: state.drafts.a } }, version: PERSIST_VERSION });
      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:b`)).toBeNull();

      storage.removeItem(PERSIST_KEY);
      expect(storage.getItem(PERSIST_KEY)).toBeNull();
      hydrated.mockRestore();
      globalThis.localStorage.clear();
    });

    // A rollback past a schema bump starts fresh in memory, but the newer
    // build's drafts are only unreadable here, not gone: the first write must
    // not treat them as deleted.
    it("keeps drafts saved by a newer build on disk", () => {
      // Not yet hydrated: this read is the restore, which records the ids.
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(false);
      const storage = announcingStorage();
      const newer = (id: string, title: string) => ({ id, title, authors: [], updatedAt: 0 });
      globalThis.localStorage.setItem(
        PERSIST_KEY,
        JSON.stringify({
          state: { drafts: { a: newer("a", "Active paper") }, activeDraftId: "a" },
          version: PERSIST_VERSION + 1,
        }),
      );
      globalThis.localStorage.setItem(`${PERSIST_KEY}:draft:b`, JSON.stringify(newer("b", "Held paper")));

      storage.getItem(PERSIST_KEY);
      hydrated.mockReturnValue(true);
      const fresh = {
        id: "c",
        title: "",
        authors: [],
        inputMode: "toggle" as const,
        heatmapMonoColor: "#2563eb",
        colorByContributor: false,
        transpose: false,
        initials: false,
        statementOptions: DEFAULT_STATEMENT_OPTIONS,
        heatmapSettings: null,
        outputLocale: "en" as const,
        updatedAt: 0,
        claim: null,
        asks: {},
        selfId: null,
      };
      storage.setItem(PERSIST_KEY, {
        state: { drafts: { c: fresh }, activeDraftId: "c", uiLocale: "en", welcomeSeen: true },
        version: PERSIST_VERSION,
      });

      // Nothing written: the newer build's save is left exactly as it was,
      // and this tab reloads to become that build.
      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:b`)).toContain("Held paper");
      expect(globalThis.localStorage.getItem(PERSIST_KEY)).toContain("Active paper");
      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:c`)).toBeNull();
      expect(reloadForNewerSave).toHaveBeenCalledTimes(1);
      expect(store().newerVersionBlocked).toBe(false);
      hydrated.mockRestore();
      globalThis.localStorage.clear();
    });

    it("flags once that edits are not saved when it cannot reload into the newer build", () => {
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(true);
      vi.mocked(reloadForNewerSave).mockReturnValue(false);
      const storage = announcingStorage();
      const newerSave = JSON.stringify({ state: { drafts: {}, activeDraftId: "a" }, version: PERSIST_VERSION + 1 });
      globalThis.localStorage.setItem(PERSIST_KEY, newerSave);
      const value = {
        state: { drafts: {}, activeDraftId: "c", uiLocale: "en" as const, welcomeSeen: true },
        version: PERSIST_VERSION,
      };

      storage.setItem(PERSIST_KEY, value);
      storage.setItem(PERSIST_KEY, value);

      expect(globalThis.localStorage.getItem(PERSIST_KEY)).toBe(newerSave);
      expect(reloadForNewerSave).toHaveBeenCalledTimes(1);
      expect(store().newerVersionBlocked).toBe(true);
      hydrated.mockRestore();
      globalThis.localStorage.clear();
    });

    it("keeps drafts another tab created or parked when this tab writes", () => {
      // Two tabs are two storage adapters over one localStorage.
      const tabA = announcingStorage();
      const tabB = announcingStorage();
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(true);
      globalThis.localStorage.clear();

      const draft = (id: string, title: string): Draft => ({
        id,
        title,
        authors: [],
        inputMode: "toggle",
        heatmapMonoColor: "#2563eb",
        colorByContributor: false,
        transpose: false,
        initials: false,
        statementOptions: DEFAULT_STATEMENT_OPTIONS,
        heatmapSettings: null,
        outputLocale: "en",
        updatedAt: 0,
        claim: null,
        asks: {},
        selfId: null,
      });
      const write = (tab: typeof tabA, active: string, drafts: Draft[]) =>
        tab.setItem(PERSIST_KEY, {
          state: {
            drafts: Object.fromEntries(drafts.map((d) => [d.id, d])),
            activeDraftId: active,
            uiLocale: "en",
            welcomeSeen: true,
          },
          version: PERSIST_VERSION,
        });
      const storedTitles = () => {
        const read = announcingStorage().getItem(PERSIST_KEY) as { state: { drafts: Record<string, Draft> } } | null;
        return Object.values(read?.state.drafts ?? {})
          .map((d) => d.title)
          .sort();
      };

      const p = draft("p", "Shared paper");
      write(tabA, "p", [p]);
      tabA.getItem(PERSIST_KEY);
      tabB.getItem(PERSIST_KEY);

      // Tab A starts a new paper, which lives only in the main key...
      write(tabA, "x", [p, draft("x", "Paper from A")]);
      // ...until tab B saves an edit to its own active draft.
      write(tabB, "p", [draft("p", "Shared paper, edited")]);
      expect(storedTitles()).toEqual(["Paper from A", "Shared paper, edited"]);

      // Tab A parks its paper; tab B's next save must not delete that key.
      write(tabA, "y", [p, draft("x", "Paper from A"), draft("y", "Third paper")]);
      write(tabB, "p", [draft("p", "Shared paper, edited again")]);
      expect(storedTitles()).toEqual(["Paper from A", "Shared paper, edited again", "Third paper"]);

      // A draft this tab deletes is still removed.
      write(tabA, "y", [p, draft("y", "Third paper")]);
      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:x`)).toBeNull();

      hydrated.mockRestore();
      globalThis.localStorage.clear();
    });

    it("keeps a just-opened draft on disk when the main key cannot be written", () => {
      const hydrated = vi.spyOn(useContributionStore.persist, "hasHydrated").mockReturnValue(true);
      globalThis.localStorage.clear();
      const storage = announcingStorage();
      const draft = (id: string, title: string): Draft => ({
        id,
        title,
        authors: [],
        inputMode: "toggle",
        heatmapMonoColor: "#2563eb",
        colorByContributor: false,
        transpose: false,
        initials: false,
        statementOptions: DEFAULT_STATEMENT_OPTIONS,
        heatmapSettings: null,
        outputLocale: "en",
        updatedAt: 0,
        claim: null,
        asks: {},
        selfId: null,
      });
      const drafts = { a: draft("a", "First"), b: draft("b", "Held paper") };
      const state = { drafts, activeDraftId: "a", uiLocale: "en" as const, welcomeSeen: true };
      storage.setItem(PERSIST_KEY, { state, version: PERSIST_VERSION });

      // Switch to b, and have the main-key write fail (quota, say): b's own
      // key is then the only copy of it, and must survive.
      const original = Storage.prototype.setItem;
      const failing = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
        if (key === PERSIST_KEY) throw new DOMException("QuotaExceededError");
        original.call(this, key, value);
      });
      storage.setItem(PERSIST_KEY, { state: { ...state, activeDraftId: "b" }, version: PERSIST_VERSION });
      failing.mockRestore();

      expect(globalThis.localStorage.getItem(`${PERSIST_KEY}:draft:b`)).toContain("Held paper");
      hydrated.mockRestore();
      globalThis.localStorage.clear();
    });

    it("ends in a usable workspace whatever types the persisted fields have", async () => {
      const { migrate, merge } = useContributionStore.persist.getOptions();
      const garbage = [
        { drafts: "x", activeDraftId: 5, authors: "not a list", uiLocale: 7, welcomeSeen: "yes" },
        { drafts: [1, null], activeDraftId: null },
        {
          activeDraftId: "d1",
          drafts: { d1: { authors: { 0: "Grace" }, title: 3, asked: "x", claim: 1, updatedAt: "now" }, d2: null },
        },
      ];
      for (const persisted of garbage) {
        useContributionStore.setState(initial, true);
        useContributionStore.setState(merge?.(await migrate?.(persisted, 0), store()) ?? {});

        expect(store().authors).toEqual([]);
        expect(store().drafts[store().activeDraftId]).toBeDefined();
        expect(typeof store().title).toBe("string");
        // Usable means the next edits work, not just that the load did.
        expect(store().addAuthor("Grace Hopper")).toBeTruthy();
        expect(store().createDraft()).toBeTruthy();
      }
    });

    it("loads an old single-key value, from before the shelf was split out", () => {
      const storage = useContributionStore.persist.getOptions().storage;
      if (!storage) throw new Error("expected a storage adapter");
      globalThis.localStorage.clear();
      globalThis.localStorage.setItem(
        PERSIST_KEY,
        JSON.stringify({
          state: { activeDraftId: "d1", drafts: { d1: { id: "d1", title: "One key" } } },
          version: PERSIST_VERSION,
        }),
      );

      const read = storage.getItem(PERSIST_KEY) as { state: { drafts: Record<string, { title: string }> } } | null;
      expect(read?.state.drafts.d1?.title).toBe("One key");
      globalThis.localStorage.clear();
    });

    it("leaves a persisted draft alone when nothing is wrong with it", () => {
      const merge = useContributionStore.persist.getOptions().merge;
      const authors = [createAuthor("Grace B. Hopper"), createAuthor("Charles Darwin")];
      const merged = merge?.({ activeDraftId: "d1", drafts: { d1: { authors } } }, initial) as {
        authors: { name: string }[];
      };
      expect(merged.authors.map((a) => a.name)).toEqual(["Grace B. Hopper", "Charles Darwin"]);
    });
  });
});
