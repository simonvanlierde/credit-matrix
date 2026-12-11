import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type Contributor, createAuthor, MAX_STATEMENT_LENGTH, normalizeRoster, toJson } from "@/core";
import { MAX_AUTHORS } from "@/core/author";
import { type DoiLookupResult, lookupDoiWork } from "@/core/lookup";
import { fetchOrcidKeys, type OrcidKey } from "@/core/orcid-proof";
import { ConverterUnavailableError, convertCitation } from "@/lib/citation-import";
import { readStatement } from "@/lib/statement-reader";
import { english } from "@/lib/test-messages";
import { IntlProvider } from "@/lib/translations";
import { messages as en } from "@/locales/en/messages";
import { ImportModal } from "./ImportModal";

vi.mock("@/lib/citation-import", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/citation-import")>()),
  convertCitation: vi.fn(),
}));
vi.mock("@/lib/announce", () => ({ announce: vi.fn() }));
vi.mock("@/lib/statement-reader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/statement-reader")>()),
  readStatement: vi.fn(),
}));
vi.mock("@/core/orcid-proof", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/orcid-proof")>()),
  fetchOrcidKeys: vi.fn(),
}));
vi.mock("@/core/lookup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/lookup")>()),
  lookupDoiWork: vi.fn(),
}));

const DOI = "10.1234/abcd";
const WORK: DoiLookupResult = { ok: true, title: "A paper", authors: [{ name: "Grace Hopper" }] };

// jsdom has no modal dialog API; stand in for the two calls useModalDialog makes.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  // The candidate picker's list scrolls its selected option into view on open.
  Element.prototype.scrollIntoView ??= () => undefined;
});

/** A lookup that resolves only when the test says so. */
function deferLookup() {
  const { promise, resolve } = Promise.withResolvers<DoiLookupResult>();
  vi.mocked(lookupDoiWork).mockReturnValue(promise);
  return (result: DoiLookupResult) => act(async () => resolve(result));
}

function renderModal(
  existingContributorCount = 0,
  onLink: (url: string, current: () => boolean) => Promise<null> = async () => null,
  { authors = [], graded = false }: { authors?: Contributor[]; graded?: boolean } = {},
) {
  const onImport = vi.fn();
  const onApplyStatement = vi.fn();
  const view = render(
    <IntlProvider locale="en" messages={en}>
      <ImportModal
        open
        existingContributorCount={existingContributorCount}
        authors={authors}
        graded={graded}
        onImport={onImport}
        onLink={onLink}
        onApplyStatement={onApplyStatement}
        onClose={vi.fn()}
      />
    </IntlProvider>,
  );
  const input = screen.getByLabelText(english.importFromDoi);
  fireEvent.change(input, { target: { value: DOI } });
  return { ...view, onImport, onApplyStatement, input };
}

describe("DOI lookup", () => {
  it("drops a result that lands after the dialog closed", async () => {
    const resolve = deferLookup();
    const { container, onImport } = renderModal(0);
    fireEvent.click(screen.getByRole("button", { name: english.doiLookUp }));

    const dialog = container.ownerDocument.querySelector("dialog");
    act(() => {
      dialog?.dispatchEvent(new Event("close"));
    });
    await resolve(WORK);

    expect(onImport).not.toHaveBeenCalled();
  });

  it("does not stage a replace confirmation in a dialog that closed", async () => {
    const resolve = deferLookup();
    const { container } = renderModal(3);
    fireEvent.click(screen.getByRole("button", { name: english.doiLookUp }));

    act(() => {
      container.ownerDocument.querySelector("dialog")?.dispatchEvent(new Event("close"));
    });
    await resolve(WORK);

    expect(screen.queryByText(english.importChoiceTitle)).toBeNull();
  });

  it("ignores Enter while a lookup is already running", async () => {
    const resolve = deferLookup();
    const { input } = renderModal(0);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(lookupDoiWork).toHaveBeenCalledTimes(1);
    await resolve(WORK);
  });

  it("says offline when the connection dropped during the request", async () => {
    const resolve = deferLookup();
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    renderModal(0);
    fireEvent.click(screen.getByRole("button", { name: english.doiLookUp }));

    onLine.mockReturnValue(false);
    await resolve({ ok: false, status: 502, code: "UNAVAILABLE", error: "" });

    expect(screen.getByText(english.errDoiOFFLINE)).toBeTruthy();
  });
});

describe("a pasted share link", () => {
  it("imports once when Import is clicked again while the link decodes", async () => {
    const { promise, resolve } = Promise.withResolvers<null>();
    const onLink = vi.fn(() => promise);
    renderModal(0, onLink);
    fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: "#s=abc" } });
    const button = screen.getByRole("button", { name: english.importData });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(onLink).toHaveBeenCalledTimes(1);
    await act(async () => resolve(null));
  });
});

describe("closing the dialog while ORCID's keys load", () => {
  const close = () =>
    act(() => {
      document.querySelector("dialog")?.dispatchEvent(new Event("close"));
    });
  /** A JSON export whose answer includes a sign-in, so importing it fetches ORCID's keys. */
  function signedFile() {
    const charles = createAuthor("Charles Darwin", { id: "charles" });
    const orcid = { orcid: "0000-0002-1825-0097", issuedAt: 1, token: "t", payload: "p" };
    const reply = { ...charles, sentAt: 1, receivedAt: 2, provenance: { orcid }, decisions: {} };
    return toJson([charles], { asks: { charles: { sentAt: 1, prefilled: true, reply } } });
  }

  it.each([0, 3])("imports nothing and stages no prompt (%i contributors already)", async (existing) => {
    const { promise, resolve } = Promise.withResolvers<OrcidKey[] | null>();
    vi.mocked(fetchOrcidKeys).mockReturnValue(promise);
    const { onImport } = renderModal(existing);
    fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: signedFile() } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    expect(fetchOrcidKeys).toHaveBeenCalled();
    close();
    await act(async () => resolve(null));

    expect(onImport).not.toHaveBeenCalled();
    expect(screen.queryByText(english.importChoiceTitle)).toBeNull();
  });

  it("keeps a DOI lookup and an import from running at once, so neither lands over the other", async () => {
    const { promise, resolve } = Promise.withResolvers<OrcidKey[] | null>();
    vi.mocked(fetchOrcidKeys).mockReturnValue(promise);
    renderModal(0);
    fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: signedFile() } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    expect((screen.getByRole("button", { name: english.doiLookUp }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => resolve(null));
  });

  it("lets the dialog import again after it closes while the keys load", async () => {
    const { promise, resolve } = Promise.withResolvers<OrcidKey[] | null>();
    vi.mocked(fetchOrcidKeys).mockReturnValue(promise);
    renderModal(0);
    fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: signedFile() } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    close();
    fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: signedFile() } });
    expect((screen.getByRole("button", { name: english.importData }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => resolve(null));
  });

  it("imports nothing when the dialog unmounts while the keys load", async () => {
    const { promise, resolve } = Promise.withResolvers<OrcidKey[] | null>();
    vi.mocked(fetchOrcidKeys).mockReturnValue(promise);
    const { onImport, unmount } = renderModal(0);
    fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: signedFile() } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    unmount();
    await act(async () => resolve(null));

    expect(onImport).not.toHaveBeenCalled();
  });

  it("tells a pasted link it no longer belongs to an open dialog", async () => {
    const { promise, resolve } = Promise.withResolvers<null>();
    const onLink = vi.fn((_url: string, _current: () => boolean) => promise);
    renderModal(0, onLink);
    fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: "#s=abc" } });
    fireEvent.click(screen.getByRole("button", { name: english.importData }));
    const current = onLink.mock.calls[0]?.[1];
    expect(current?.()).toBe(true);
    close();
    expect(current?.()).toBe(false);
    await act(async () => resolve(null));
  });
});

describe("a JSON export from a newer version", () => {
  it("says so, instead of failing validation", async () => {
    const { onImport } = renderModal(0);
    fireEvent.change(screen.getByLabelText(english.pasteRawData), {
      target: { value: JSON.stringify({ version: 3, authors: [{ name: "Grace Hopper", future: true }] }) },
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));

    expect(screen.getByText(english.errImportNewerVersion)).toBeTruthy();
    expect(onImport).not.toHaveBeenCalled();
  });
});

describe("a JSON export that repeats a contributor id", () => {
  it("says so, instead of the catch-all failure", async () => {
    const { onImport } = renderModal(0);
    const grace = createAuthor("Grace Hopper");
    fireEvent.change(screen.getByLabelText(english.pasteRawData), {
      target: { value: JSON.stringify({ version: 1, authors: [grace, grace] }) },
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));

    expect(screen.getByText(english.errImportRepeatedId)).toBeTruthy();
    expect(onImport).not.toHaveBeenCalled();
  });
});

describe("a CSV with a cell that is not a score", () => {
  it("names the row, column and cell", async () => {
    const { onImport } = renderModal(0);
    fireEvent.change(screen.getByLabelText(english.pasteRawData), {
      target: { value: "Name,Software\nGrace Hopper,maybe" },
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));

    const message = english.errImportScoreCell
      .replace("{row}", "2")
      .replace("{column}", "Software")
      .replace("{value}", "maybe");
    expect(screen.getByText(message)).toBeTruthy();
    expect(onImport).not.toHaveBeenCalled();
  });
});

describe("accessibility and drops", () => {
  it("ties the form error to the textarea", async () => {
    renderModal(0);
    const text = screen.getByLabelText(english.pasteRawData);
    fireEvent.change(text, { target: { value: JSON.stringify({ version: 3, authors: [] }) } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));

    expect(text.getAttribute("aria-invalid")).toBe("true");
    const id = text.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(id)?.textContent).toBe(english.errImportNewerVersion);
  });

  it("ties the DOI hint and error to the DOI input", () => {
    const { input } = renderModal(0);
    const id = input.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(id)?.textContent).toBe(english.doiHint);
    expect(input.getAttribute("aria-invalid")).toBeNull();

    fireEvent.change(input, { target: { value: "nope" } });
    fireEvent.click(screen.getByRole("button", { name: english.doiLookUp }));
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(id)?.textContent).toBe(english.errDoiINVALID_DOI);
  });

  it("stops a file dropped outside the zone from navigating away", () => {
    renderModal(0);
    const dialog = document.querySelector("dialog") as HTMLDialogElement;
    expect(fireEvent.drop(dialog)).toBe(false);
    expect(fireEvent.dragOver(dialog)).toBe(false);
  });

  it("names the file that replaced the textarea", async () => {
    renderModal(0);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["Grace Hopper"], "authors.csv");
    await act(async () => fireEvent.change(input, { target: { files: [file] } }));
    expect(screen.getByText(english.fileLoaded.replace("{name}", "authors.csv"))).toBeTruthy();
  });

  it("imports a file chosen while an earlier paste waits for confirmation", async () => {
    const { onImport } = renderModal(1);
    fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: "Ada Lovelace" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => fireEvent.change(input, { target: { files: [new File(["Grace Hopper"], "authors.csv")] } }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    fireEvent.click(screen.getByRole("button", { name: english.replaceWorkspace }));
    expect(onImport.mock.calls[0]?.[0].authors.map((author: Contributor) => author.name)).toEqual(["Grace Hopper"]);
  });

  it("drops a file whose read settles after the dialog closed", async () => {
    const { container } = renderModal(0);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    let finish: (text: string) => void = () => undefined;
    const file = new File(["Grace Hopper"], "authors.csv");
    file.text = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    fireEvent.change(input, { target: { files: [file] } });
    act(() => {
      container.ownerDocument.querySelector("dialog")?.dispatchEvent(new Event("close"));
    });
    await act(async () => finish("Grace Hopper"));
    expect(screen.queryByText(english.fileLoaded.replace("{name}", "authors.csv"))).toBeNull();
    expect((screen.getByLabelText(english.pasteRawData) as HTMLTextAreaElement).value).toBe("");
  });

  it("keeps a newer file when an earlier read finishes last", async () => {
    renderModal(0);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    let finish: (text: string) => void = () => undefined;
    const slow = new File(["Ada Lovelace"], "slow.csv");
    slow.text = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    fireEvent.change(input, { target: { files: [slow] } });
    await act(async () => fireEvent.change(input, { target: { files: [new File(["Grace Hopper"], "new.csv")] } }));
    await act(async () => finish("Ada Lovelace"));
    expect((screen.getByLabelText(english.pasteRawData) as HTMLTextAreaElement).value).toBe("Grace Hopper");
    expect(screen.getByText(english.fileLoaded.replace("{name}", "new.csv"))).toBeTruthy();
  });
});

describe("a pasted CRediT statement", () => {
  const paste = (value: string) => fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value } });
  const review = () => act(async () => fireEvent.click(screen.getByRole("button", { name: english.statementReview })));
  const roster = () => [
    createAuthor("Ada Lovelace", { contributions: [{ role: "Software", score: 33 }] }),
    createAuthor("Charles Darwin"),
    createAuthor("Yibo Lu"),
    createAuthor("Yang Lin"),
  ];
  // The first match is the contributor's row; a picker can show the same name further down.
  const listOf = (name: string) => screen.getAllByText(name)[0]?.nextElementSibling?.textContent;
  const noRolesLine = () => screen.queryByText(/^No roles found for: /)?.textContent;
  /** Choose `option` in the picker labelled `token`, by keyboard: jsdom has no pointer capture. */
  const pick = async (token: string, option: string) => {
    await act(async () => fireEvent.keyDown(screen.getByRole("combobox", { name: token }), { key: "Enter" }));
    await act(async () => fireEvent.keyDown(screen.getByRole("option", { name: option }), { key: "Enter" }));
  };

  it("asks for contributors first when the draft is empty", async () => {
    renderModal(0);
    paste("AL: conceptualization.");
    await review();
    expect(screen.getByText(english.errStatementNoContributors)).toBeTruthy();
  });

  it("shows what matched and what did not, and applies only on request", async () => {
    const { onApplyStatement } = renderModal(4, undefined, { authors: roster() });
    paste("AL: conceptualization, software, review & editing. YL: data curation.");
    await review();

    const heading = screen.getByRole("heading", { name: english.statementReviewTitle });
    expect(heading).toBe(document.activeElement);
    expect(document.getElementById(heading.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "2 roles to add for 1 contributor. Roles already in the grid stay as they are.",
    );
    // Commas only, and the role already set says so in words.
    expect(listOf("Ada Lovelace")).toBe("Conceptualization, Software (already set), Writing – review & editing");
    // Nobody without roles gets a row; one muted line names them, with the hint for the ambiguous token.
    expect(screen.queryByText("Charles Darwin")).toBeNull();
    expect(noRolesLine()).toBe("No roles found for: Charles Darwin, Yibo Lu (could be YL), Yang Lin (could be YL)");
    // An ambiguous token gets a picker that leaves its roles out until someone is chosen.
    expect(screen.getByRole("combobox", { name: "YL" }).textContent).toBe(english.statementLeaveOut);
    // The review's Apply is the only primary action on screen.
    expect(screen.queryByRole("button", { name: english.statementReview })).toBeNull();
    expect(onApplyStatement).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: english.statementApply }));
    const [next, added, level] = onApplyStatement.mock.calls[0] ?? [];
    expect([added, level]).toEqual([2, undefined]);
    const scores = next[0].contributions.filter((c: { score: number }) => c.score > 0);
    // The level already set stays; the new roles are set.
    expect(scores).toEqual([
      { role: "Conceptualization", score: 100 },
      { role: "Software", score: 33 },
      { role: "Writing – review & editing", score: 100 },
    ]);
  });

  it("gives an ambiguous token's roles to the contributor picked for it", async () => {
    const { onApplyStatement } = renderModal(4, undefined, { authors: roster() });
    paste("AL: conceptualization. YL: data curation, software.");
    await review();
    await pick("YL", "Yang Lin");

    expect(
      screen.getByText("3 roles to add for 2 contributors. Roles already in the grid stay as they are."),
    ).toBeTruthy();
    expect(listOf("Yang Lin")).toBe("Data curation, Software");
    expect(screen.queryByText("Yibo Lu")).toBeNull();
    expect(noRolesLine()).toBe("No roles found for: Charles Darwin, Yibo Lu (could be YL)");
    fireEvent.click(screen.getByRole("button", { name: english.statementApply }));
    const [next, added] = onApplyStatement.mock.calls[0] ?? [];
    expect(added).toBe(3);
    const roles = (author: Contributor) => author.contributions.filter((c) => c.score > 0).map((c) => c.role);
    expect(roles(next[3])).toEqual(["Data curation", "Software"]);
    expect(roles(next[2])).toEqual([]);
  });

  it("leaves an ambiguous token's roles out when switched back to Leave out", async () => {
    const { onApplyStatement } = renderModal(4, undefined, { authors: roster() });
    paste("AL: conceptualization. YL: data curation.");
    await review();
    await pick("YL", "Yibo Lu");
    expect(listOf("Yibo Lu")).toBe("Data curation");
    await pick("YL", english.statementLeaveOut);
    expect(noRolesLine()).toContain("Yibo Lu (could be YL)");
    fireEvent.click(screen.getByRole("button", { name: english.statementApply }));
    const [next, added] = onApplyStatement.mock.calls[0] ?? [];
    expect(added).toBe(1);
    expect(next[2].contributions.every((c: { score: number }) => c.score === 0)).toBe(true);
  });

  it("forgets the choices when the text changes", async () => {
    renderModal(4, undefined, { authors: roster() });
    paste("AL: conceptualization. YL: data curation.");
    await review();
    await pick("YL", "Yibo Lu");
    paste("AL: conceptualization. YL: data curation. ");
    await review();
    expect(screen.getByRole("combobox", { name: "YL" }).textContent).toBe(english.statementLeaveOut);
    expect(noRolesLine()).toContain("Yibo Lu (could be YL)");
  });

  it.each(["AL", "Ada Lovelace"])(
    "distinguishes contributors with the same name when %s is ambiguous",
    async (token) => {
      const authors = normalizeRoster([createAuthor("Ada Lovelace"), createAuthor("Ada Lovelace")]);
      const { onApplyStatement } = renderModal(2, undefined, { authors });
      paste(`${token}: conceptualization, software.`);
      await review();
      await pick(token, "Ada Lovelace (ALo)");

      expect(listOf("Ada Lovelace (ALo)")).toBe("Conceptualization, Software");
      expect(noRolesLine()).toContain("Ada Lovelace (AL)");
      fireEvent.click(screen.getByRole("button", { name: english.statementApply }));
      const [next] = onApplyStatement.mock.calls[0] ?? [];
      expect(next.map((a: Contributor) => a.contributions.find((c) => c.role === "Software")?.score)).toEqual([0, 100]);
    },
  );

  it("adds roles at Equal in a Levels draft, and names the level", async () => {
    const { onApplyStatement } = renderModal(4, undefined, { authors: roster(), graded: true });
    paste("CD: conceptualization. XY: funding acquisition.");
    await review();

    expect(
      screen.getByText("1 role to add as Equal for 1 contributor. Roles already in the grid stay as they are."),
    ).toBeTruthy();
    expect(screen.getByText("XY: no contributor — left out: Funding acquisition")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: english.statementApply }));
    const [next, added, level] = onApplyStatement.mock.calls[0] ?? [];
    expect([added, level]).toEqual([1, "Equal"]);
    expect(next[1].contributions.find((c: { role: string }) => c.role === "Conceptualization").score).toBe(66);
  });

  it("reads a line break as the end of a contributor's roles", async () => {
    const { onApplyStatement } = renderModal(2, undefined, {
      authors: [createAuthor("Ada Lovelace"), createAuthor("Charles Darwin")],
    });
    paste("A.L. - conceptualization\nC.D. - writing - original draft");
    await review();
    expect(listOf("Ada Lovelace")).toBe("Conceptualization");
    expect(listOf("Charles Darwin")).toBe("Writing – original draft");
    fireEvent.click(screen.getByRole("button", { name: english.statementApply }));
    expect(onApplyStatement.mock.calls[0]?.[1]).toBe(2);
  });

  it.each([
    [
      "Conceptualization, A.L. and C.D.; Formal\nanalysis, C.D.",
      "Conceptualization",
      "Conceptualization, Formal analysis",
    ],
    ["Conceptualization, A.L.\nand C.D.; Data curation, A.L.", "Conceptualization, Data curation", "Conceptualization"],
    [
      "A.L.: conceptualization, writing - original\ndraft; C.D.: software.",
      "Conceptualization, Writing – original draft",
      "Software",
    ],
    ["Conceptualization: A.L.\nSoftware: C.D.", "Conceptualization", "Software"],
  ])("joins a line that runs on, and splits one that starts a new entry: %j", async (text, ada, charles) => {
    renderModal(2, undefined, { authors: [createAuthor("Ada Lovelace"), createAuthor("Charles Darwin")] });
    paste(text);
    await review();
    expect(listOf("Ada Lovelace")).toBe(ada);
    expect(listOf("Charles Darwin")).toBe(charles);
  });

  it("says so when nothing matches the draft", async () => {
    renderModal(1, undefined, { authors: [createAuthor("Ada Lovelace")] });
    paste("XY: conceptualization.");
    await review();
    expect(screen.getByText(english.errStatementNoRoles)).toBeTruthy();
  });

  it("explains that the rules skip prose, offers the model, and never offers to replace the workspace", async () => {
    renderModal(1, undefined, { authors: [createAuthor("Ada Lovelace")] });
    paste("A.L. conceived the study. A.L. wrote the paper and analysed the data.");
    await review();
    expect(screen.getByText(`${english.errStatementNoRoles} ${english.statementOnlyCredit}`)).toBeTruthy();
    expect(screen.getByRole("button", { name: english.statementReaderRead })).toBeTruthy();
    expect(screen.queryByText(english.importChoiceTitle)).toBeNull();
  });

  const readButton = () => screen.getByRole("button", { name: english.statementReaderRead });
  /** A reading that waits for `resolve`, and rejects as the real one does when aborted. */
  const deferReading = (progress?: Parameters<Parameters<typeof readStatement>[2]>[0]) => {
    const reading = Promise.withResolvers<Awaited<ReturnType<typeof readStatement>>>();
    vi.mocked(readStatement).mockImplementation((_statement, _names, onProgress, signal) => {
      if (progress) onProgress(progress);
      signal?.addEventListener("abort", () => reading.reject(new DOMException("stopped", "AbortError")));
      return reading.promise;
    });
    return reading;
  };

  it("adds only selected model roles and warns when the statement is cut", async () => {
    const reading = deferReading({ phase: "read", done: 1, of: 2 });
    const { onApplyStatement } = renderModal(2, undefined, {
      authors: [createAuthor("Lovelace, Ada"), createAuthor("Charles Darwin")],
    });
    paste("A.L. conceived the study and wrote the code. C.D. analysed the data.");
    await review();
    readButton().focus();
    await act(async () => fireEvent.click(readButton()));
    expect(vi.mocked(readStatement).mock.calls[0]?.[1]).toEqual(["Ada Lovelace", "Charles Darwin"]);
    // The words stay the same while it reads, so a screen reader says them once; the number is aria-hidden.
    const status = screen.getByText(english.statementReaderReading);
    expect(status.textContent).toBe(`${english.statementReaderReading} 50%`);
    expect(status.querySelector("[aria-hidden=true]")?.textContent).toBe(" 50%");
    // Still focusable while busy, and a second click starts nothing.
    expect(readButton().getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(readButton());
    fireEvent.click(readButton());
    expect(readStatement).toHaveBeenCalledTimes(1);

    const labels = ["conceptualization", "formal-analysis", "software"];
    const probabilities = [
      [0.98, 0.1, 0.5],
      [0.05, 0.97, 0.3],
    ];
    await act(async () => reading.resolve({ labels, probabilities, threshold: 0.4, truncated: true }));
    expect(screen.getByText(english.statementReaderUsed).getAttribute("role")).toBe("status");
    expect(document.activeElement?.id).toBe("statement-review-title");
    expect(screen.getByText(english.statementReaderPartial)).toBeTruthy();
    expect(screen.getByText(english.statementReviewSuggestions)).toBeTruthy();
    expect(listOf("Lovelace, Ada")).toBe("Suggested rolesConceptualizationSoftware (check this)");
    expect(listOf("Charles Darwin")).toBe("Suggested rolesFormal analysisCheck this, not added: Software");

    const apply = screen.getByRole<HTMLButtonElement>("button", { name: english.statementApply });
    expect(apply.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Conceptualization" }));
    const software = screen.getByRole("button", { name: "Software (check this)" });
    fireEvent.click(software);
    fireEvent.click(software);
    fireEvent.click(screen.getByRole("button", { name: "Formal analysis" }));
    fireEvent.click(apply);
    const [next, added] = onApplyStatement.mock.calls[0] ?? [];
    expect(added).toBe(2);
    const roles = (author: Contributor) => author.contributions.filter((c) => c.score > 0).map((c) => c.role);
    expect(next.map(roles)).toEqual([["Conceptualization"], ["Formal analysis"]]);
  });

  it("checks the rules' roles with the model, and adds a suggestion only when taken", async () => {
    vi.mocked(readStatement).mockResolvedValue({
      labels: ["conceptualization", "software", "validation"],
      probabilities: [
        [0.98, 0.1, 0.9],
        [0.1, 0.95, 0.1],
      ],
      threshold: 0.4,
    });
    const { onApplyStatement } = renderModal(2, undefined, {
      authors: [createAuthor("Ada Lovelace"), createAuthor("Charles Darwin")],
    });
    paste("A.L.: conceptualization, software. C.D.: software.");
    await review();
    await act(async () => fireEvent.click(readButton()));
    expect(screen.getByText(english.statementReaderChecked)).toBeTruthy();
    expect(listOf("Ada Lovelace")).toBe(
      `Conceptualization, Software (not found by the model)${english.statementSuggested}Validation`,
    );
    expect(listOf("Charles Darwin")).toBe("Software");
    const validation = screen.getByRole("button", { name: "Validation" });
    expect(validation.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(validation);
    expect(validation.getAttribute("aria-pressed")).toBe("true");
    expect(listOf("Ada Lovelace")).toBe(
      `Conceptualization, Software (not found by the model), Validation${english.statementSuggested}Validation`,
    );

    fireEvent.click(screen.getByRole("button", { name: english.statementApply }));
    const [next, added] = onApplyStatement.mock.calls[0] ?? [];
    expect(added).toBe(4);
    const roles = (author: Contributor) => author.contributions.filter((c) => c.score > 0).map((c) => c.role);
    expect(next.map(roles)).toEqual([["Conceptualization", "Software", "Validation"], ["Software"]]);
  });

  it("keeps the same reading when a contributor is picked for an ambiguous token", async () => {
    vi.mocked(readStatement).mockResolvedValue({
      labels: ["conceptualization", "data-curation"],
      probabilities: [
        [0.1, 0.1],
        [0.1, 0.1],
        [0.1, 0.1],
        [0.95, 0.1],
      ],
      threshold: 0.4,
    });
    renderModal(4, undefined, { authors: roster() });
    paste("YL: data curation.");
    await review();
    await act(async () => fireEvent.click(readButton()));
    const suggestion = () => screen.getByRole("button", { name: "Conceptualization" });
    // The rules read roles for YL, so the model checks them rather than standing alone, before and after a pick.
    expect(screen.getByText(english.statementReaderChecked)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Conceptualization" })).toBeNull();
    await pick("YL", "Yang Lin");
    expect(screen.getByText(english.statementReaderChecked)).toBeTruthy();
    expect(suggestion().getAttribute("aria-pressed")).toBe("false");
    expect(listOf("Yang Lin")).toBe(
      `Data curation (not found by the model)${english.statementSuggested}Conceptualization`,
    );
  });

  it("requires a choice for shared initials in prose and clears suggestions when that choice changes", async () => {
    vi.mocked(readStatement).mockResolvedValue({
      labels: ["software"],
      probabilities: [[0.98], [0.97]],
      threshold: 0.4,
    });
    const { onApplyStatement } = renderModal(2, undefined, {
      authors: [createAuthor("Ada Lovelace"), createAuthor("Avery Lane")],
    });
    paste("A.L. wrote the analysis code.");
    await review();
    await act(async () => fireEvent.click(readButton()));

    const apply = screen.getByRole<HTMLButtonElement>("button", { name: english.statementApply });
    const suggestion = () => screen.getByRole("button", { name: "Software" });
    expect(apply.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Software" })).toBeNull();
    expect(screen.getByText(english.statementReviewPickAuthor)).toBeTruthy();

    await pick("A.L.", "Ada Lovelace");
    expect(listOf("Ada Lovelace")).toContain("Software");
    fireEvent.click(suggestion());
    expect(apply.disabled).toBe(false);
    await pick("A.L.", "Avery Lane");
    expect(listOf("Avery Lane")).toContain("Software");
    expect(apply.disabled).toBe(true);
    await pick("A.L.", "Ada Lovelace");
    expect(suggestion().getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(suggestion());
    fireEvent.click(apply);

    const [next] = onApplyStatement.mock.calls[0] ?? [];
    const roles = (author: Contributor) => author.contributions.filter((c) => c.score > 0).map((c) => c.role);
    expect(next.map(roles)).toEqual([["Software"], []]);
  });

  it("asks about an ambiguous token next to a second set of initials", async () => {
    vi.mocked(readStatement).mockResolvedValue({
      labels: ["methodology"],
      probabilities: [[0.98], [0.97], [0.96]],
      threshold: 0.4,
    });
    renderModal(3, undefined, {
      authors: [createAuthor("Ada Lovelace"), createAuthor("Avery Lane"), createAuthor("Charles Darwin")],
    });
    paste("A.L. C.D. designed the study.");
    await review();
    await act(async () => fireEvent.click(readButton()));

    expect(screen.getAllByRole("button", { name: "Methodology" })).toHaveLength(1);
    expect(listOf("Charles Darwin")).toContain("Methodology");
    await pick("A.L.", "Ada Lovelace");
    expect(screen.getAllByRole("button", { name: "Methodology" })).toHaveLength(2);
    expect(
      screen.getByRole("button", { name: "Methodology", description: "Ada Lovelace Suggested roles" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Methodology", description: "Charles Darwin Suggested roles" }),
    ).toBeTruthy();
    expect(listOf("Ada Lovelace")).toContain("Methodology");
    expect(noRolesLine()).toContain("Avery Lane (could be A.L.)");
  });

  it("offers roles for both contributors chosen from overlapping initials", async () => {
    vi.mocked(readStatement).mockResolvedValue({
      labels: ["methodology", "software"],
      probabilities: [
        [0.98, 0.1],
        [0.1, 0.97],
      ],
      threshold: 0.4,
    });
    const { onApplyStatement } = renderModal(2, undefined, {
      authors: [createAuthor("Ada Lovelace"), createAuthor("Avery Lane")],
    });
    paste("A.L. designed the study; AL wrote the code.");
    await review();
    await act(async () => fireEvent.click(readButton()));

    await pick("A.L.", "Ada Lovelace");
    expect(screen.queryByRole("button", { name: "Methodology" })).toBeNull();
    await pick("AL", english.statementLeaveOut);
    expect(listOf("Ada Lovelace")).toContain("Methodology");
    expect(screen.queryByRole("button", { name: "Software" })).toBeNull();
    await pick("AL", "Avery Lane");
    expect(listOf("Ada Lovelace")).toContain("Methodology");
    expect(listOf("Avery Lane")).toContain("Software");
    fireEvent.click(screen.getByRole("button", { name: "Methodology" }));
    fireEvent.click(screen.getByRole("button", { name: "Software" }));
    fireEvent.click(screen.getByRole("button", { name: english.statementApply }));

    const [next] = onApplyStatement.mock.calls[0] ?? [];
    const roles = (author: Contributor) => author.contributions.filter((c) => c.score > 0).map((c) => c.role);
    expect(next.map(roles)).toEqual([["Methodology"], ["Software"]]);
  });

  it("keeps the rules' roles and says so when the model cannot load", async () => {
    vi.mocked(readStatement).mockRejectedValue(new Error("offline"));
    renderModal(1, undefined, { authors: [createAuthor("Ada Lovelace")] });
    paste("AL: conceptualization.");
    await review();
    await act(async () => fireEvent.click(readButton()));
    expect(screen.getByRole("alert").textContent).toBe(english.statementReaderFailed);
    expect(listOf("Ada Lovelace")).toBe("Conceptualization");
    vi.mocked(readStatement).mockResolvedValue({
      labels: ["conceptualization"],
      probabilities: [[0.9]],
      threshold: 0.4,
    });
    await act(async () => fireEvent.click(readButton()));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(english.statementReaderChecked)).toBeTruthy();
  });

  it("stops a reading on Back, and reads the same statement afresh after", async () => {
    deferReading();
    renderModal(1, undefined, { authors: [createAuthor("Ada Lovelace")] });
    paste("AL: conceptualization.");
    await review();
    await act(async () => fireEvent.click(readButton()));
    const [, , , signal] = vi.mocked(readStatement).mock.calls[0] ?? [];
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.statementBack })));
    expect(signal?.aborted).toBe(true);
    await review();
    expect(readButton().getAttribute("aria-disabled")).toBe("false");
    expect(screen.queryByText(english.statementReaderLoading)).toBeNull();
  });

  it("drops a reading once the roster changes, so roles never land on the wrong contributor", async () => {
    vi.mocked(readStatement).mockResolvedValue({ labels: ["software"], probabilities: [[0.9]], threshold: 0.4 });
    const ada = createAuthor("Ada Lovelace");
    const view = renderModal(1, undefined, { authors: [ada] });
    paste("AL: conceptualization.");
    await review();
    await act(async () => fireEvent.click(readButton()));
    expect(screen.getByRole("button", { name: "Software" })).toBeTruthy();
    view.rerender(
      <IntlProvider locale="en" messages={en}>
        <ImportModal
          open
          existingContributorCount={2}
          authors={[createAuthor("Charles Darwin"), ada]}
          graded={false}
          onImport={vi.fn()}
          onLink={async () => null}
          onApplyStatement={vi.fn()}
          onClose={vi.fn()}
        />
      </IntlProvider>,
    );
    expect(screen.queryByRole("button", { name: "Software" })).toBeNull();
    expect(readButton()).toBeTruthy();
  });

  it("refuses a statement over the length cap", async () => {
    renderModal(1, undefined, { authors: [createAuthor("Ada Lovelace")] });
    paste(`AL: conceptualization. ${"x".repeat(MAX_STATEMENT_LENGTH)}`);
    await review();
    expect(screen.getByText(english.errStatementTooLong.replace("{limit}", "120,000"))).toBeTruthy();
  });

  it("refuses a long statement of short lines without rescanning it per line", async () => {
    renderModal(1, undefined, { authors: [createAuthor("Ada Lovelace")] });
    // 400 kB of one-letter lines took 18 s when each line rescanned everything joined so far.
    paste(`AL: conceptualization.\n${"A\n".repeat(200_000)}`);
    const start = performance.now();
    await review();
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(screen.getByText(english.errStatementTooLong.replace("{limit}", "120,000"))).toBeTruthy();
  });
});

describe("deposited DOI roles", () => {
  it("keeps publisher name parts when confirming a DOI import", async () => {
    const parts = { firstName: "Josiah", middleName: "Quincy Albert", surname: "Carberry Lane" };
    vi.mocked(lookupDoiWork).mockResolvedValue({
      ok: true,
      title: "A paper",
      authors: [{ name: "Josiah Quincy Albert Carberry Lane", ...parts }],
    });
    const { onImport } = renderModal();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.doiLookUp })));
    fireEvent.click(screen.getByRole("button", { name: english.doiConfirm }));
    expect(onImport.mock.calls[0]?.[0].authors[0]).toMatchObject(parts);
  });

  it("marks and previews imported roles, and waits for confirmation", async () => {
    vi.mocked(lookupDoiWork).mockResolvedValue({
      ok: true,
      title: "A paper",
      authors: [{ name: "Hua Luogeng", roles: ["Software"] }],
    });
    const { onImport } = renderModal();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.doiLookUp })));
    expect(onImport).not.toHaveBeenCalled();
    expect(screen.getByText(english.doiRolesImported)).toBeTruthy();
    expect(screen.getByText("Hua Luogeng: Software")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: english.doiConfirm }));
    expect(onImport.mock.calls[0]?.[0].authors[0].contributions).toContainEqual({ role: "Software", score: 100 });
  });

  it("says when roles are absent, and imports an empty matrix after confirmation", async () => {
    vi.mocked(lookupDoiWork).mockResolvedValue(WORK);
    const { onImport } = renderModal();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.doiLookUp })));
    expect(screen.getByText(english.doiNoRoles)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: english.doiConfirm }));
    expect(onImport.mock.calls[0]?.[0].authors[0].contributions.every((c: { score: number }) => c.score === 0)).toBe(
      true,
    );
  });
});

describe("a citation converter completing after close", () => {
  it.each(["failure", "empty"])("ignores the stale %s result", async (outcome) => {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    vi.mocked(convertCitation).mockReturnValue(promise);
    const { container, input, onImport } = renderModal();
    fireEvent.change(screen.getByLabelText(english.pasteRawData), {
      target: { value: "cff-version: 1.2.0\ntitle: Example" },
    });
    fireEvent.click(screen.getByRole("button", { name: english.importData }));
    expect(screen.getByText(english.citationConverting)).toBeTruthy();
    act(() => {
      container.ownerDocument.querySelector("dialog")?.dispatchEvent(new Event("close"));
    });
    fireEvent.change(input, { target: { value: "invalid" } });
    fireEvent.click(screen.getByRole("button", { name: english.doiLookUp }));
    await act(async () => {
      if (outcome === "failure") reject(new Error("No runtime"));
      else resolve(JSON.stringify({ author: [] }));
      await Promise.resolve();
    });
    expect(screen.getByText(english.errDoiINVALID_DOI)).toBeTruthy();
    expect(screen.queryByText(english.errCitationConverter)).toBeNull();
    expect(screen.queryByText(english.errImportNoCitationAuthors)).toBeNull();
    expect(onImport).not.toHaveBeenCalled();
  });
});

describe("citation converter", () => {
  const cff = "cff-version: 1.2.0\ntitle: Example";
  const paste = () => fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: cff } });

  it("names the converter only when it rejected; other failures use their own message", async () => {
    const many = JSON.stringify({
      author: Array.from({ length: MAX_AUTHORS + 1 }, (_, i) => ({ name: `Person ${i} Name` })),
    });
    vi.mocked(convertCitation).mockResolvedValue(many);
    renderModal();
    paste();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    expect(await screen.findByText(new RegExp(String(MAX_AUTHORS)))).toBeTruthy();
    expect(screen.queryByText(english.errCitationConverter)).toBeNull();
  });

  it.each([
    ["an unavailable converter", new ConverterUnavailableError("offline"), english.errCitationConverter],
    ["a file the converter rejects", new Error("Bad CFF"), english.errImportFailed],
  ])("names %s plainly", async (_, failure, message) => {
    vi.mocked(convertCitation).mockRejectedValue(failure);
    renderModal();
    paste();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    expect(await screen.findByText(message)).toBeTruthy();
  });

  it("aborts the converter on close and announces progress inside the dialog", () => {
    vi.mocked(convertCitation).mockReturnValue(Promise.withResolvers<string>().promise);
    const { container } = renderModal();
    paste();
    fireEvent.click(screen.getByRole("button", { name: english.importData }));
    const progress = screen.getByText(english.citationConverting);
    expect(progress.closest("[role=status]")?.closest("dialog")).toBeTruthy();
    const signal = vi.mocked(convertCitation).mock.calls.at(-1)?.[2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    act(() => {
      container.ownerDocument.querySelector("dialog")?.dispatchEvent(new Event("close"));
    });
    expect(signal.aborted).toBe(true);
  });

  it("puts form and DOI errors in alerts inside the dialog", () => {
    const { input } = renderModal();
    fireEvent.change(input, { target: { value: "invalid" } });
    fireEvent.click(screen.getByRole("button", { name: english.doiLookUp }));
    const doiAlert = screen.getByText(english.errDoiINVALID_DOI);
    expect(doiAlert.getAttribute("role")).toBe("alert");
    expect(doiAlert.closest("dialog")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value: "cff-version: 1.2.0" } });
    vi.mocked(convertCitation).mockRejectedValue(new Error("x"));
  });
});

describe("import progress and outcome", () => {
  const paste = (value: string) => fireEvent.change(screen.getByLabelText(english.pasteRawData), { target: { value } });

  it("says Converting on the Import button and keeps the progress line beside it", () => {
    vi.mocked(convertCitation).mockReturnValue(Promise.withResolvers<string>().promise);
    renderModal();
    paste("cff-version: 1.2.0\ntitle: Example");
    fireEvent.click(screen.getByRole("button", { name: english.importData }));
    const button = screen.getByRole("button", { name: english.importConverting });
    expect(button.parentElement?.parentElement?.contains(screen.getByText(english.citationConverting))).toBe(true);
  });

  it("offers to add only the contributors the draft lacks, without a second Cancel", async () => {
    const ada = createAuthor("Ada Lovelace");
    const { onImport } = renderModal(1, undefined, { authors: [ada] });
    paste("Ada Lovelace\nGrace Hopper");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    expect(screen.getByText(english.importChoiceTitle)).toBeTruthy();
    expect(screen.queryByText(/cannot be undone/)).toBeNull();
    expect(screen.queryByRole("button", { name: english.cancel })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: english.importAddNew.replace("{count}", "1") }));
    expect(onImport.mock.calls[0]?.[1]).toBe("add");
  });

  it("drops a staged confirmation when the text changes, so Import parses the new text", async () => {
    const ada = createAuthor("Ada Lovelace");
    const { onImport } = renderModal(1, undefined, { authors: [ada] });
    paste("Grace Hopper");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    expect(screen.getByText(english.importChoiceTitle)).toBeTruthy();
    screen.getByLabelText(english.pasteRawData).focus();
    paste("Katherine Johnson");
    expect(screen.queryByText(english.importChoiceTitle)).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText(english.pasteRawData));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    fireEvent.click(screen.getByRole("button", { name: english.replaceWorkspace }));
    expect(onImport.mock.calls[0]?.[0].authors.map((author: Contributor) => author.name)).toEqual([
      "Katherine Johnson",
    ]);
  });

  it("says plainly when XML cannot be read", async () => {
    renderModal();
    paste("<article><contrib-group><contrib>");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    expect(screen.getByText(english.errImportXmlUnreadable)).toBeTruthy();
  });

  it("says plainly when the pasted text is an export-only format", async () => {
    renderModal();
    paste('# Keep native JSON for scores.\nauthors:\n  - name: "Ada Lovelace"\n    roles: []');
    await act(async () => fireEvent.click(screen.getByRole("button", { name: english.importData })));
    expect(screen.getByText(english.errImportExportOnly)).toBeTruthy();
  });

  it("lists every file type the picker accepts", () => {
    renderModal();
    const accept = (document.querySelector('input[type="file"]') as HTMLInputElement).accept.split(",");
    expect(accept).toContain(".cff");
    const listed = screen.getByText(/^Accepts /).textContent ?? "";
    for (const type of accept) expect(listed).toContain(type);
  });
});
