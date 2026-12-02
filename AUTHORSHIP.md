# Software authorship

This policy covers authorship of CRediT Matrix itself, not of papers or datasets
made with it. A CRediT role on a paper does not make someone a software author.
This policy does not change copyright, licensing, or institutional rules.

## What qualifies

Software authorship requires a substantial contribution in at least one of these
areas:

- **Design.** Define a core workflow, architecture, or set of requirements that
  shapes how the software works.
- **Implementation.** Build a main feature, or write a substantial body of code,
  tests, docs, translations, metadata, or release tooling.
- **Maintenance.** Keep the software working over time through code review,
  releases, compatibility work, or fixes.
- **Continuity.** Set up arrangements that keep the project running if a
  maintainer steps back, such as a working handover.

A contribution can qualify without a code commit, and a series of smaller
changes can qualify together. Commit counts, titles, funding alone, and routine
dependency updates do not qualify someone as an author. I still acknowledge
useful work below this bar.

## Recording credit

I review authorship for each release. A contribution stays on the author list in
later releases as long as the release still depends on it. If a later release no
longer depends on that work, I update the author list for future releases.
Archived releases keep their original author lists.

Before a release, I check proposed credit against the criteria above and confirm
with each author how they want to be listed. The release's
[CITATION.cff](CITATION.cff) and its Zenodo archive list the authors. With their
agreement, I acknowledge other contributors in the release notes or
[README](README.md#acknowledgements), and cite upstream work separately.

To propose or correct credit, open an issue or contact me privately through
[GitHub](https://github.com/simonvanlierde). Describe the contribution and link
to the work where you can. I explain each decision. If someone disputes my own
credit, I ask an uninvolved reviewer for a second opinion.

This policy adapts the [ReSA research software authorship recommendations](https://www.researchsoft.org/tf-authorship-contribution/authorship/).
