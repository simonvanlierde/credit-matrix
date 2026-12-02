import { act, render } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import { createAuthor } from "@/core";
import { IntlProvider } from "@/lib/translations";
import { messages as en } from "@/locales/en/messages";
import { useContributionStore } from "@/store/contribution-store";
import { PersonMenu } from "./PersonMenu";

const initial = useContributionStore.getState();
beforeEach(() => useContributionStore.setState(initial, true));

/** Contributor `id` reads while every menu sees `writes` hover-style store writes. */
function idReads(n: number, writes = 5): number {
  let reads = 0;
  const authors = Array.from({ length: n }, (_, i) => {
    const author = createAuthor(`Person ${i}`);
    const id = author.id;
    return Object.defineProperty(author, "id", {
      enumerable: true,
      get: () => {
        reads++;
        return id;
      },
    });
  });
  act(() => useContributionStore.setState({ authors }));
  const { unmount } = render(
    <IntlProvider locale="en" messages={en}>
      {authors.map((a) => (
        <PersonMenu key={a.id} authorId={a.id} surface="grid" trigger={<button type="button">{a.name}</button>} />
      ))}
    </IntlProvider>,
  );
  reads = 0;
  for (let k = 0; k < writes; k++) {
    act(() => useContributionStore.getState().setStatementLink({ contributorId: authors[k % n]?.id, from: "cell" }));
  }
  unmount();
  return reads;
}

it("keeps the menus' store selectors linear in contributors on a hover write", () => {
  const small = idReads(20);
  const large = idReads(200);
  // One menu per contributor: a per-menu scan of the authors array grows 100x here, a lookup 10x at most.
  expect(large).toBeLessThanOrEqual(10 * small);
});
