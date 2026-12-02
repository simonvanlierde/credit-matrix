import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Ask, createAuthor, decodeShareHash } from "@/core";
import { lookupOrcidPerson, type OrcidLookupResult } from "@/core/lookup";
import { announce } from "@/lib/announce";
import { english } from "@/lib/test-messages";
import { IntlProvider } from "@/lib/translations";
import { messages as en } from "@/locales/en/messages";
import { useContributionStore, useHoverStore } from "@/store/contribution-store";
import { AuthorList } from "./AuthorInput";

vi.mock("@/lib/announce", () => ({ announce: vi.fn() }));
vi.mock("@/core/lookup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/lookup")>()),
  lookupOrcidPerson: vi.fn(),
}));

const ROSALIND = "0000-0002-1825-0097";
const ALAN = "0000-0001-5109-3700";
const NOT_FOUND: OrcidLookupResult = { ok: false, status: 404, code: "NOT_FOUND", error: "" };
const UNAVAILABLE: OrcidLookupResult = { ok: false, status: 502, code: "UNAVAILABLE", error: "" };

const initial = useContributionStore.getState();

function found(displayName: string): OrcidLookupResult {
  return { ok: true, firstName: "", surname: "", displayName };
}

/** One held lookup per iD, each resolved only when the test says so. */
function deferLookups() {
  const held = new Map<string, (result: OrcidLookupResult) => void>();
  vi.mocked(lookupOrcidPerson).mockImplementation((orcid) => {
    const { promise, resolve } = Promise.withResolvers<OrcidLookupResult>();
    held.set(orcid, resolve);
    return promise;
  });
  return (orcid: string, result: OrcidLookupResult) => act(async () => held.get(orcid)?.(result));
}

function renderList() {
  return render(
    <IntlProvider locale="en" messages={en}>
      <AuthorList />
    </IntlProvider>,
  );
}

const authors = () => useContributionStore.getState().authors;
const addField = () => screen.getByLabelText<HTMLInputElement>(english.addContributor);

function addById(orcid: string) {
  fireEvent.change(addField(), { target: { value: orcid } });
  fireEvent.keyDown(addField(), { key: "Enter" });
}

beforeEach(() => {
  useContributionStore.setState(initial, true);
  useHoverStore.setState({ reviewHighlight: null, statementLink: null });
  // jsdom has no element scrolling; leaving a name field rewinds it.
  HTMLElement.prototype.scrollTo = vi.fn();
});

afterEach(() => {
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
});

describe("adding a contributor by ORCID iD", () => {
  it.each(["single", "batch"])(
    "keeps the registry's compound surname and all given names in a %s lookup",
    async (mode) => {
      vi.mocked(lookupOrcidPerson).mockResolvedValue({
        ok: true,
        firstName: "Josiah Quincy Albert",
        surname: "Carberry Lane",
        displayName: "Josiah Quincy Albert Carberry Lane",
      });
      renderList();
      if (mode === "single") addById(ROSALIND);
      else fireEvent.paste(addField(), { clipboardData: { getData: () => `${ROSALIND}, Ada Lovelace` } });
      await waitFor(() =>
        expect(authors()[0]).toMatchObject({
          firstName: "Josiah",
          middleName: "Quincy Albert",
          surname: "Carberry Lane",
        }),
      );
    },
  );

  it("drops the seeded row and restores the iD when the lookup fails", async () => {
    const resolve = deferLookups();
    renderList();
    addById(ROSALIND);
    expect(authors()).toHaveLength(1);

    await resolve(ROSALIND, NOT_FOUND);

    expect(authors()).toHaveLength(0);
    expect(addField().value).toBe(ROSALIND);
  });

  it("keeps a row the user renamed during the lookup, and what they typed next", async () => {
    const resolve = deferLookups();
    renderList();
    addById(ROSALIND);
    const id = authors()[0]?.id ?? "";
    act(() => {
      useContributionStore.getState().updateAuthorName(id, "Rosalind E. Franklin");
    });
    fireEvent.change(addField(), { target: { value: "Alan M. Turing" } });

    await resolve(ROSALIND, NOT_FOUND);

    expect(authors().map((a) => a.name)).toEqual(["Rosalind E. Franklin"]);
    expect(addField().value).toBe("Alan M. Turing");
  });

  it("keeps a name the user typed while the lookup ran", async () => {
    const resolve = deferLookups();
    renderList();
    addById(ROSALIND);
    act(() => {
      useContributionStore.getState().updateAuthorName(authors()[0]?.id ?? "", "Rosalind E. Franklin");
    });

    await resolve(ROSALIND, found("Josiah Carberry"));

    expect(authors().map((a) => a.name)).toEqual(["Rosalind E. Franklin"]);
  });

  it("keeps a row the user gave a role during the lookup", async () => {
    const resolve = deferLookups();
    renderList();
    addById(ROSALIND);
    act(() => {
      useContributionStore.getState().toggleContribution(authors()[0]?.id ?? "", 0);
    });

    await resolve(ROSALIND, NOT_FOUND);

    expect(authors()).toHaveLength(1);
  });

  it("says offline when the connection dropped during the request", async () => {
    const resolve = deferLookups();
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    renderList();
    addById(ROSALIND);

    onLine.mockReturnValue(false);
    await resolve(ROSALIND, UNAVAILABLE);

    expect(screen.getByText(english.errOffline)).toBeTruthy();
  });
});

describe("adding a contributor by name and ORCID iD", () => {
  it("keeps the typed name and looks nothing up", () => {
    renderList();
    addById(`Grace Hopper ${ROSALIND}`);

    expect(authors()).toMatchObject([{ name: "Grace Hopper", orcid: ROSALIND }]);
    expect(addField().value).toBe("");
    expect(lookupOrcidPerson).not.toHaveBeenCalled();
  });

  it("keeps the typed names in a pasted list, and looks up only the bare iDs", () => {
    deferLookups();
    renderList();
    fireEvent.paste(addField(), {
      clipboardData: { getData: () => `Grace Hopper (https://orcid.org/${ROSALIND}); ${ALAN}` },
    });

    expect(authors()).toMatchObject([
      { name: "Grace Hopper", orcid: ROSALIND },
      { name: ALAN, orcid: ALAN },
    ]);
    expect(vi.mocked(lookupOrcidPerson).mock.calls.map(([orcid]) => orcid)).toEqual([ALAN]);
  });

  it("gives back the whole link when a lookup for one fails", async () => {
    const resolve = deferLookups();
    renderList();
    addById(`https://orcid.org/${ROSALIND}`);

    await resolve(ROSALIND, NOT_FOUND);

    expect(addField().value).toBe(`https://orcid.org/${ROSALIND}`);
  });
});

describe("pasting a list of ORCID iDs", () => {
  it("keeps a name the user typed while the lookups ran", async () => {
    const resolve = deferLookups();
    renderList();
    fireEvent.paste(addField(), { clipboardData: { getData: () => `${ROSALIND}, ${ALAN}` } });
    act(() => {
      useContributionStore.getState().updateAuthorName(authors()[0]?.id ?? "", "Rosalind E. Franklin");
    });

    await resolve(ROSALIND, found("Josiah Carberry"));
    await resolve(ALAN, found("Alan M. Turing"));

    expect(authors().map((a) => a.name)).toEqual(["Rosalind E. Franklin", "Alan M. Turing"]);
  });

  it("reports lookups whose name could not be written as failed", async () => {
    const resolve = deferLookups();
    renderList();
    fireEvent.paste(addField(), { clipboardData: { getData: () => `${ROSALIND}, ${ALAN}` } });
    expect(authors()).toHaveLength(2);

    // A draft switch mid-lookup: the rows the names were meant for are gone.
    act(() => {
      useContributionStore.getState().createDraft();
    });
    await resolve(ROSALIND, found("Rosalind E. Franklin"));
    await resolve(ALAN, found("Alan M. Turing"));

    expect(vi.mocked(announce)).toHaveBeenLastCalledWith(expect.stringContaining("Could not look up 2 ORCID iDs"), {
      assertive: true,
    });
  });
});

describe("a row's ORCID lookup", () => {
  it("keeps the name of the latest iD when an older lookup finishes last", async () => {
    const resolve = deferLookups();
    useContributionStore.setState({ authors: [createAuthor("Someone", { orcid: ROSALIND })] });
    renderList();

    fireEvent.click(screen.getByRole("button", { name: english.lookupOrcidName }));
    fireEvent.paste(screen.getByLabelText(english.nameLabel), { clipboardData: { getData: () => ALAN } });
    await resolve(ALAN, found("Alan M. Turing"));
    await resolve(ROSALIND, found("Rosalind E. Franklin"));

    expect(authors()[0]).toMatchObject({ name: "Alan M. Turing", orcid: ALAN });
  });

  it("says why when the registry's name fails the name rules, and keeps the old one", async () => {
    const resolve = deferLookups();
    useContributionStore.setState({ authors: [createAuthor("Someone", { orcid: ROSALIND })] });
    renderList();

    fireEvent.click(screen.getByRole("button", { name: english.lookupOrcidName }));
    await resolve(ROSALIND, found("x".repeat(600)));

    expect(authors()[0]?.name).toBe("Someone");
    expect(announce).toHaveBeenCalledWith(english.errNameTooLong, { assertive: true });
    expect(announce).not.toHaveBeenCalledWith(expect.stringContaining("x".repeat(600)));
  });
});

describe("asking a contributor", () => {
  let writeText = vi.fn<(text: string) => Promise<void>>();
  function stubClipboard(impl: (text: string) => Promise<void>) {
    writeText = vi.fn(impl);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  }

  /** Click an ask item and wait out the link build and the clipboard write. */
  async function ask(item: string) {
    // The menu stays open after an item, so open it only the first time.
    if (!screen.queryByRole("button", { name: item })) {
      fireEvent.click(screen.getByRole("button", { name: "Actions for Grace Hopper" }));
    }
    fireEvent.click(screen.getByRole("button", { name: item }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    await act(async () => {
      await writeText.mock.results[0]?.value?.catch(() => undefined);
    });
  }

  it("records the ask only once the link reached the clipboard", async () => {
    useContributionStore.setState({ authors: [createAuthor("Grace Hopper")] });
    const id = authors()[0]?.id ?? "";
    renderList();

    stubClipboard(() => Promise.reject(new Error("denied")));
    await ask("Ask Grace Hopper what they did");
    expect(useContributionStore.getState().asks).toEqual({});

    let copied = "";
    stubClipboard((text) => {
      copied = text;
      return Promise.resolve();
    });
    await ask("Ask Grace Hopper what they did");
    const recorded = useContributionStore.getState().asks[id];
    expect(recorded).toMatchObject({ prefilled: false });

    // The link and the record agree on what was sent and when.
    const shared = await decodeShareHash(copied.slice(copied.indexOf("#")));
    expect(shared).toMatchObject({ blank: true, sentAt: recorded?.sentAt, claimId: id });
  });

  it("records a pre-filled ask as such", async () => {
    useContributionStore.setState({ authors: [createAuthor("Grace Hopper")] });
    renderList();
    stubClipboard(() => Promise.resolve());
    await ask("Ask Grace Hopper to check your guess");
    expect(Object.values(useContributionStore.getState().asks)).toEqual([
      { sentAt: expect.any(Number), prefilled: true },
    ]);
  });

  it("records nothing when the draft switched during the copy", async () => {
    useContributionStore.setState({ authors: [createAuthor("Grace Hopper")] });
    const asked = useContributionStore.getState().activeDraftId;
    renderList();
    stubClipboard(() => {
      useContributionStore.getState().createDraft();
      return Promise.resolve();
    });
    await ask("Ask Grace Hopper what they did");

    const state = useContributionStore.getState();
    expect(state.activeDraftId).not.toBe(asked);
    expect(state.asks).toEqual({});
    expect(state.drafts[asked]?.asks).toEqual({});
  });

  it("records nothing when the contributor was removed during the copy", async () => {
    useContributionStore.setState({ authors: [createAuthor("Grace Hopper")] });
    renderList();
    stubClipboard(() => {
      useContributionStore.setState({ authors: [] });
      return Promise.resolve();
    });
    await ask("Ask Grace Hopper what they did");

    expect(useContributionStore.getState().asks).toEqual({});
  });
});

describe("undoing a removal", () => {
  it("puts the contributor's ask back", () => {
    const katherine = createAuthor("Katherine Johnson");
    const ask = { sentAt: 1, prefilled: false } as Ask;
    useContributionStore.setState({ authors: [katherine], asks: { [katherine.id]: ask } });
    renderList();
    fireEvent.click(screen.getByRole("button", { name: /Remove Katherine Johnson/ }));
    expect(useContributionStore.getState().asks).toEqual({});

    fireEvent.click(screen.getByRole("button", { name: english.undo }));
    expect(useContributionStore.getState().asks).toEqual({ [katherine.id]: ask });
  });

  it("marks the row as you again", () => {
    const katherine = createAuthor("Katherine Johnson");
    useContributionStore.setState({ authors: [katherine], selfId: katherine.id });
    renderList();
    fireEvent.click(screen.getByRole("button", { name: /Remove Katherine Johnson/ }));
    expect(useContributionStore.getState().selfId).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: english.undo }));
    expect(useContributionStore.getState().selfId).toBe(katherine.id);
  });

  it("reports no limit when the contributor is already back", () => {
    const katherine = createAuthor("Katherine Johnson");
    useContributionStore.setState({ authors: [katherine] });
    renderList();
    fireEvent.click(screen.getByRole("button", { name: /Remove Katherine Johnson/ }));
    // The grid's bulk Undo puts the whole roster back first.
    act(() => useContributionStore.getState().loadAuthors([katherine]));

    fireEvent.click(screen.getByRole("button", { name: english.undo }));
    expect(announce).not.toHaveBeenCalledWith(expect.stringContaining("at most"), expect.anything());
    expect(screen.queryByRole("button", { name: english.undo })).toBeNull();
    expect(authors()).toHaveLength(1);
  });

  it.each(["reset", "deleteAllDrafts"] as const)("restores nothing after %s", (clear) => {
    useContributionStore.setState({ authors: [createAuthor("Katherine Johnson")] });
    renderList();
    fireEvent.click(screen.getByRole("button", { name: /Remove Katherine Johnson/ }));
    expect(screen.getByRole("button", { name: english.undo })).toBeTruthy();

    act(() => useContributionStore.getState()[clear]());

    expect(screen.queryByRole("button", { name: english.undo })).toBeNull();
    expect(authors()).toEqual([]);
  });
});

describe("editing a contributor's name", () => {
  it.each([
    ["a new row's lookup", () => addById(ROSALIND)],
    [
      "a row's lookup",
      () => {
        act(() => useContributionStore.setState({ authors: [createAuthor(ROSALIND, { orcid: ROSALIND })] }));
        fireEvent.click(screen.getByRole("button", { name: english.lookupOrcidName }));
      },
    ],
  ])("keeps what the user is typing when %s lands, and commits it on leaving", async (_, startLookup) => {
    const resolve = deferLookups();
    renderList();
    startLookup();
    const field = screen.getByLabelText<HTMLInputElement>(english.nameLabel);
    field.focus();
    fireEvent.change(field, { target: { value: `${ROSALIND} typed` } });

    await resolve(ROSALIND, found("Josiah Carberry"));
    expect(field.value).toBe(`${ROSALIND} typed`);

    fireEvent.blur(field);
    expect(authors()[0]?.name).toBe(`${ROSALIND} typed`);
  });

  it("discards the edit on Escape, also when the field is left afterwards", () => {
    useContributionStore.setState({ authors: [createAuthor("Ada Lovelace")] });
    renderList();
    const field = screen.getByLabelText<HTMLInputElement>(english.nameLabel);
    field.focus();
    fireEvent.change(field, { target: { value: "Zed Typo" } });
    fireEvent.keyDown(field, { key: "Escape" });
    fireEvent.blur(field);

    expect(authors()[0]?.name).toBe("Ada Lovelace");
    expect(field.value).toBe("Ada Lovelace");
  });
});

describe("moving a contributor from the menu", () => {
  it("keeps focus on Move up once the row reaches the top, and ignores further clicks", () => {
    useContributionStore.setState({ authors: [createAuthor("Katherine Johnson"), createAuthor("Ben Okoro")] });
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Actions for Ben Okoro" }));

    const moveUp = screen.getByRole("button", { name: english.moveUp });
    moveUp.focus();
    fireEvent.click(moveUp);
    expect(authors().map((a) => a.name)).toEqual(["Ben Okoro", "Katherine Johnson"]);

    // A disabled button would drop focus to the page body here.
    expect(moveUp).not.toHaveProperty("disabled", true);
    expect(moveUp.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(moveUp);

    fireEvent.click(moveUp);
    expect(authors().map((a) => a.name)).toEqual(["Ben Okoro", "Katherine Johnson"]);
  });
});

describe("collapsed rail", () => {
  it("links a person on hover and opens their menu from the initials chip", () => {
    const katherine = createAuthor("Katherine Johnson");
    act(() => useContributionStore.getState().loadAuthors([katherine]));
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Collapse contributor list" }));
    const chip = screen.getByRole("button", { name: "Katherine Johnson" });

    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    expect(useHoverStore.getState().statementLink).toEqual({ contributorId: katherine.id, from: "author" });
    fireEvent.pointerLeave(chip, { pointerType: "mouse" });
    expect(useHoverStore.getState().statementLink).toBeNull();

    // A link from the grid or statement marks the chip too.
    act(() => useContributionStore.getState().setStatementLink({ contributorId: katherine.id, from: "cell" }));
    expect(chip.dataset.linked).toBe("true");

    fireEvent.click(chip);
    expect(screen.getByRole("dialog", { name: "Actions for Katherine Johnson" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit in list" })).toBeTruthy();
  });

  it("keeps focus on the fold toggle as the list folds and opens", () => {
    act(() => useContributionStore.getState().loadAuthors([createAuthor("Katherine Johnson")]));
    renderList();
    const fold = screen.getByRole("button", { name: "Collapse contributor list" });
    fold.focus();
    fireEvent.click(fold);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Expand contributor list" }));
    fireEvent.click(document.activeElement as HTMLElement);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Collapse contributor list" }));
  });

  it("shows the full list, with its add field, once a folded roster is empty", () => {
    act(() => useContributionStore.getState().loadAuthors([createAuthor("Katherine Johnson")]));
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Collapse contributor list" }));
    expect(screen.queryByLabelText("New author names or ORCID iD")).toBeNull();
    act(() => useContributionStore.getState().loadAuthors([]));
    expect(screen.getByLabelText("New author names or ORCID iD")).toBeTruthy();
  });

  it("opens the list and focuses the person on Edit in list from a chip", () => {
    // jsdom has no layout, so no scrollIntoView.
    Element.prototype.scrollIntoView = vi.fn();
    const katherine = createAuthor("Katherine Johnson");
    act(() => useContributionStore.getState().loadAuthors([katherine]));
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Collapse contributor list" }));
    fireEvent.click(screen.getByRole("button", { name: "Katherine Johnson" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit in list" }));

    expect(screen.getByRole("button", { name: "Collapse contributor list" })).toBeTruthy();
    expect((document.activeElement as HTMLInputElement | null)?.value).toBe("Katherine Johnson");
    expect(useContributionStore.getState().listFocus).toBeNull();
  });

  it("drops an edit request for a person who is removed", () => {
    const katherine = createAuthor("Katherine Johnson");
    act(() => useContributionStore.getState().loadAuthors([katherine, createAuthor("Bo Kim")]));
    act(() => useContributionStore.getState().setListFocus({ authorId: katherine.id, orcid: false }));
    act(() => useContributionStore.getState().removeAuthor(katherine.id));
    expect(useContributionStore.getState().listFocus).toBeNull();
  });
});
