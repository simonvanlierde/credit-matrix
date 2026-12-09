import type { Contributor } from "@/core";

/** Match duplicate names to their unique chips in the contributor list. */
export function makeContributorLabel(authors: readonly Contributor[]) {
  const names = new Map<string, number>();
  for (const { name } of authors) names.set(name, (names.get(name) ?? 0) + 1);
  return ({ name, initials }: Contributor) => (names.get(name) === 1 ? name : `${name} (${initials})`);
}
