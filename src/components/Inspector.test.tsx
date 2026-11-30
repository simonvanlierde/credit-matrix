import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { english } from "@/lib/test-messages";
import { IntlProvider } from "@/lib/translations";
import { messages as en } from "@/locales/en/messages";
import { useContributionStore } from "@/store/contribution-store";
import { Inspector } from "./Inspector";

const initial = useContributionStore.getState();
beforeEach(() => {
  useContributionStore.setState(initial, true);
  // jsdom has no layout, so no scrollIntoView.
  Element.prototype.scrollIntoView ??= () => undefined;
});
afterEach(() => {
  document.body.replaceChildren();
});

function renderInspector() {
  render(
    <IntlProvider locale="en" messages={en}>
      <input aria-label="Title" />
      <Inspector />
    </IntlProvider>,
  );
  const toggle = screen.getByRole("button", { name: english.a11yInspectorToggle });
  fireEvent.click(toggle);
  if (toggle.getAttribute("aria-expanded") !== "true") throw new Error("expected the sheet open");
  return toggle;
}

it("leaves Alt+Left to the browser as Back, and moves between tabs on a bare arrow", () => {
  render(
    <IntlProvider locale="en" messages={en}>
      <Inspector />
    </IntlProvider>,
  );
  const statement = screen.getByRole("tab", { name: english.stepStatement });
  expect(fireEvent.keyDown(statement, { key: "ArrowLeft", altKey: true })).toBe(true);
  expect(useContributionStore.getState().inspectorTab).toBe("statement");
  fireEvent.keyDown(statement, { key: "ArrowLeft" });
  expect(useContributionStore.getState().inspectorTab).toBe("norms");
});

it("toggles the phone inspector sheet and closes it on Escape", () => {
  render(
    <IntlProvider locale="en" messages={en}>
      <Inspector />
    </IntlProvider>,
  );
  const toggle = screen.getByRole("button", { name: english.a11yInspectorToggle });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it("hands focus to the toggle when Escape closes the sheet from inside it", () => {
  const toggle = renderInspector();
  const copy = screen.getByRole("button", { name: english.copyStatement });
  copy.focus();
  fireEvent.keyDown(copy, { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle);
});

it("leaves Escape in a field on the page to that field", () => {
  const toggle = renderInspector();
  const title = screen.getByRole("textbox", { name: "Title" });
  fireEvent.keyDown(title, { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
});

it("leaves Escape to an open dialog", () => {
  const toggle = renderInspector();
  const dialog = document.body.appendChild(document.createElement("dialog"));
  dialog.open = true;
  fireEvent.keyDown(window, { key: "Escape" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
});

it("closes the sheet when focus moves to the page, not when it moves inside the sheet or to a dialog", () => {
  const toggle = renderInspector();
  screen.getByRole("tab", { name: english.tabTeam }).focus();
  const dialog = document.body.appendChild(document.createElement("dialog"));
  dialog.open = true;
  dialog.appendChild(document.createElement("button")).focus();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  act(() => screen.getByRole("textbox", { name: "Title" }).focus());
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it("rings the toggle for the guide's Copy step only while the sheet hides Copy statement", () => {
  const toggle = renderInspector();
  expect(toggle.dataset.guideTarget).toBeUndefined();
  fireEvent.click(toggle);
  expect(toggle.dataset.guideTarget).toBe("copy");
  expect(document.activeElement).toBe(toggle);
  fireEvent.click(toggle);
  act(() => useContributionStore.setState({ inspectorTab: "team" }));
  expect(toggle.dataset.guideTarget).toBe("copy");
});
