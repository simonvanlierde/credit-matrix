import { render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { IntlProvider } from "@/lib/translations";
import type { ModelContext, ModelContextTool } from "@/lib/webmcp";
import * as webmcp from "@/lib/webmcp";
import { messages as en } from "@/locales/en/messages";
import { WebMcpRegistrar } from "./WebMcpRegistrar";

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "modelContext");
});

function installStandIn() {
  const tools = new Map<string, ModelContextTool>();
  const refused: string[] = [];
  const modelContext: ModelContext = {
    registerTool: vi.fn((tool: ModelContextTool, { signal }: { signal?: AbortSignal } = {}) => {
      if (signal?.aborted || tools.has(tool.name)) {
        refused.push(tool.name);
        return Promise.reject(new DOMException(`refused ${tool.name}`, "InvalidStateError"));
      }
      tools.set(tool.name, tool);
      signal?.addEventListener("abort", () => tools.delete(tool.name));
      return Promise.resolve();
    }),
  };
  Object.defineProperty(document, "modelContext", { value: modelContext, configurable: true });
  return { tools, refused, modelContext };
}

const mount = () =>
  render(
    <IntlProvider locale="en" messages={en}>
      <WebMcpRegistrar />
    </IntlProvider>,
  );

it("registers tools on mount, unregisters on unmount, and re-registers cleanly", async () => {
  const { tools, refused } = installStandIn();

  const first = mount();
  await waitFor(() => expect(tools.size).toBe(5));
  expect(refused).toEqual([]);

  first.unmount();
  expect(tools.size).toBe(0);

  const second = mount();
  await waitFor(() => expect(tools.size).toBe(5));
  expect(refused).toEqual([]);
  second.unmount();
});

it("registers nothing when unmounted before the tools load", async () => {
  const { modelContext } = installStandIn();
  const loaded = vi.spyOn(webmcp, "registerWebMcpTools");
  mount().unmount();
  await import("@/lib/webmcp");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(loaded).not.toHaveBeenCalled();
  expect(modelContext.registerTool).not.toHaveBeenCalled();
});

it("keeps the page running when registration throws", async () => {
  installStandIn();
  const failing = vi.spyOn(webmcp, "registerWebMcpTools").mockImplementation(() => {
    throw new Error("refused");
  });
  const view = mount();
  await waitFor(() => expect(failing).toHaveBeenCalled());
  view.unmount();
});

it("loads no tools when the page has no model context", async () => {
  const loaded = vi.spyOn(webmcp, "registerWebMcpTools");
  mount().unmount();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(loaded).not.toHaveBeenCalled();
});
