import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { CREDIT_ROLES, createAuthor } from "@/core";
import { IntlProvider } from "@/lib/translations";
import { messages as en } from "@/locales/en/messages";
import { useContributionStore } from "@/store/contribution-store";
import { ContributionGrid } from "./ContributionGrid";
import { StatementOutput } from "./StatementOutput";

vi.mock("@/lib/announce", () => ({ announce: vi.fn() }));
vi.mock("@/lib/use-settled", () => ({ useSettled: () => true }));

const store = () => useContributionStore.getState();
const initial = store();

const grace = createAuthor("Grace Hopper", {
  contributions: [
    { role: "Conceptualization", score: 100 },
    { role: "Software", score: 50 },
  ],
});
const charles = createAuthor("Charles Darwin", { contributions: [{ role: "Conceptualization", score: 20 }] });

const renderBoth = () =>
  render(
    <IntlProvider locale="en" messages={en}>
      <ContributionGrid />
      <StatementOutput />
    </IntlProvider>,
  );

const softwareIndex = CREDIT_ROLES.findIndex((r) => r.name === "Software");

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  useContributionStore.setState(initial, true);
  act(() => store().loadAuthors([grace, charles]));
});

const menuItems = () =>
  within(screen.getByRole("dialog"))
    .getAllByRole("button")
    .map((button) => button.textContent);
const scoreOf = (id: string, role: string) =>
  store()
    .authors.find((a) => a.id === id)
    ?.contributions.find((c) => c.role === role)?.score;

it("opens the same person menu from the grid's name header and from the name in the statement", async () => {
  const { container } = renderBoth();
  const header = container.querySelector<HTMLElement>("[data-name-head='0']");
  const name = container.querySelector<HTMLElement>("section [data-author]:not([data-role])");
  if (!(header && name)) throw new Error("expected a name header and a statement name");

  fireEvent.click(header);
  const fromGrid = menuItems();
  expect(screen.getByRole("dialog", { name: "Actions for Grace Hopper" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  fireEvent.click(name);
  const fromStatement = menuItems();

  expect(fromStatement).toEqual(fromGrid);
  expect(fromGrid).toEqual(expect.arrayContaining(["Edit in list", "Clear every role", "Assign every role"]));
});

it("clears a person's roles from the menu", () => {
  const { container } = renderBoth();
  const header = container.querySelector<HTMLElement>("[data-name-head='0']");
  if (!header) throw new Error("expected a name header");
  fireEvent.click(header);
  fireEvent.click(screen.getByRole("button", { name: "Clear every role" }));
  expect(store().authors[0]?.contributions.every((c) => c.score === 0)).toBe(true);
});

it("asks for a level before assigning a role to everyone", () => {
  act(() => store().setInputMode("levels"));
  const { container } = renderBoth();
  const role = container.querySelector<HTMLElement>(`[data-role-head='${softwareIndex}']`);
  if (!role) throw new Error("expected a role label");

  fireEvent.click(role);
  fireEvent.click(screen.getByRole("button", { name: "Assign to everyone…" }));
  // Nothing is assigned until a level is chosen.
  expect(scoreOf(charles.id, "Software")).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Equal" }));

  expect(scoreOf(charles.id, "Software")).toBe(66);
  expect(scoreOf(grace.id, "Software")).toBe(66);
});

it("jumps to the cell when a phrase in the statement is clicked", () => {
  const { container } = renderBoth();
  const phrase = container.querySelector<HTMLElement>(`[data-author="${grace.id}"][data-role="Software"]`);
  if (!phrase) throw new Error("expected the phrase");
  fireEvent.click(phrase);
  expect(document.activeElement?.getAttribute("data-cell-key")).toBe(`${grace.id}:${softwareIndex}`);
});

it("in a claimed draft, offers another person's bulk edits only as disabled items", () => {
  act(() => useContributionStore.setState({ claim: { contributorId: charles.id, sourceDraftId: "source" } }));
  const { container } = renderBoth();
  const header = container.querySelector<HTMLElement>("[data-name-head='0']");
  if (!header) throw new Error("expected a name header");
  fireEvent.click(header);
  const clear = screen.getByRole("button", { name: "Clear every role" });
  expect(clear.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(clear);
  expect(scoreOf(grace.id, "Conceptualization")).toBe(100);
});

it("in a claimed draft, offers no bulk edit on the claimed person's own row, as Undo could not restore it", () => {
  act(() => useContributionStore.setState({ claim: { contributorId: charles.id, sourceDraftId: "source" } }));
  const { container } = renderBoth();
  const header = container.querySelector<HTMLElement>("[data-name-head='1']");
  if (!header) throw new Error("expected Charles's name header");
  fireEvent.click(header);
  const clear = screen.getByRole("button", { name: "Clear every role" });
  expect(clear.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(clear);
  expect(scoreOf(charles.id, "Conceptualization")).toBe(20);
});

const statementName = (container: HTMLElement) => {
  const name = container.querySelector<HTMLElement>("section [data-author]:not([data-role])");
  if (!name) throw new Error("expected a statement name");
  return name;
};

it("closes a statement name's menu on a second click, and gives focus back to the name", async () => {
  const { container } = renderBoth();
  const name = statementName(container);
  fireEvent.click(name);
  expect(screen.getByRole("dialog")).toBeTruthy();
  // Radix registers its outside-pointerdown listener a tick after opening.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

  // Radix treats the press as an outside interaction. The click must not reopen the menu.
  fireEvent.pointerDown(name);
  fireEvent.click(name);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  fireEvent.click(name);
  fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(name);
  });
});

it("leaves the menu shut when a click ends a text selection over a name", () => {
  const { container } = renderBoth();
  const selection = vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
  fireEvent.click(statementName(container));
  expect(screen.queryByRole("dialog")).toBeNull();
  selection.mockRestore();
});
