import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { type ComponentType, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_HEATMAP_SETTINGS, type HeatmapFigureSettings } from "@/lib/heatmap-settings";
import { IntlProvider } from "@/lib/translations";
import { messages as en } from "@/locales/en/messages";
import { messages as ja } from "@/locales/ja/messages";

const announce = vi.hoisted(() => vi.fn());
const inspect = vi.hoisted(() => vi.fn());
vi.mock("@/lib/announce", () => ({ announce }));
vi.mock("@/core/font-search", () => ({ inspectFigureFont: inspect }));

let Settings: ComponentType<{ value: HeatmapFigureSettings; onChange: (value: HeatmapFigureSettings) => void }>;

function Panel() {
  const [value, setValue] = useState<HeatmapFigureSettings>({ ...DEFAULT_HEATMAP_SETTINGS, labels: "short" });
  return <Settings value={value} onChange={setValue} />;
}

function file(name = "regular.ttf") {
  const value = new File([new Uint8Array([1, 2, 3])], name);
  Object.defineProperty(value, "arrayBuffer", { value: async () => new Uint8Array([1, 2, 3]).buffer });
  return value;
}

async function choose(locale = "en") {
  render(
    <IntlProvider locale={locale} messages={locale === "ja" ? ja : en}>
      <Panel />
    </IntlProvider>,
  );
  const input = screen.getByLabelText(locale === "ja" ? "この端末のフォント" : "Font from this device");
  await waitFor(() => expect(input.getAttribute("aria-disabled")).toBeNull());
  fireEvent.change(input, { target: { files: [file()] } });
  return input;
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
  announce.mockReset();
  inspect.mockReset().mockResolvedValue({ family: "Figure Test", restriction: "preview-print" });
  ({ HeatmapFigureSettings: Settings } = await import("./HeatmapFigureSettings"));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the device font in figure settings", () => {
  it("keeps the font through Reset while the figure settings go back to their defaults", async () => {
    await choose();
    await screen.findByText("Using Figure Test for this figure.");
    expect(screen.getByRole("radio", { name: "Short labels" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByRole("radio", { name: "Full labels" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Using Figure Test for this figure.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove custom font" })).toBeTruthy();
  });

  it("announces the chosen font and its license limit, then focuses the file input after Remove", async () => {
    const input = await choose();
    await screen.findByText("Using Figure Test for this figure.");
    expect(announce).toHaveBeenCalledWith("Checking and saving the font…");
    expect(announce).toHaveBeenLastCalledWith(
      "Using Figure Test for this figure. This font’s license restricts embedding. It is embedded anyway: check that the license lets you share the figure.",
    );
    const remove = screen.getByRole("button", { name: "Remove custom font" });
    remove.focus();
    fireEvent.click(remove);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove custom font" })).toBeNull());
    expect(document.activeElement).toBe(input);
  });

  it("keeps focus on the file input while a font is checked", async () => {
    let finish!: (value: unknown) => void;
    inspect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const input = await choose();
    input.focus();
    await waitFor(() => expect(input.getAttribute("aria-disabled")).toBe("true"));
    expect((input as HTMLInputElement).disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    await act(async () => finish({ family: "Figure Test" }));
    await waitFor(() => expect(input.getAttribute("aria-disabled")).toBeNull());
  });

  it("words the license limit and errors in the interface language", async () => {
    await choose("ja");
    expect(await screen.findByText(String(ja.heatmapCustomFontRestricted))).toBeTruthy();
    inspect.mockRejectedValueOnce(Object.assign(new Error("Heavy"), { code: "variable-axis" }));
    fireEvent.change(screen.getByLabelText("この端末のフォント"), { target: { files: [file("heavy.ttf")] } });
    expect((await screen.findByRole("alert")).textContent).toBe(String(ja.heatmapCustomFontAxis));
  });
});
