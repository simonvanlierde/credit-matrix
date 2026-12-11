import type { Contributor } from "@/core";

/** Match duplicate names to their chips, even when a literal name matches a chip label. */
export function makeContributorLabel(authors: readonly Contributor[]) {
  const names = new Map<string, number>();
  for (const { name } of authors) names.set(name, (names.get(name) ?? 0) + 1);
  const label = ({ name, initials }: Contributor) => (names.get(name) === 1 ? name : `${name} (${initials})`);
  const labels = authors.map(label);
  if (new Set(labels).size === labels.length) return label;

  const positions = new Map(authors.map(({ id }, index) => [id, index + 1]));
  return (author: Contributor) => {
    const position = positions.get(author.id);
    return position === undefined ? label(author) : `${position}. ${label(author)}`;
  };
}
