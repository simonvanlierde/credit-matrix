# CRediT Matrix

[![CI](https://github.com/simonvanlierde/credit-matrix/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/simonvanlierde/credit-matrix/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/simonvanlierde/credit-matrix/branch/main/graph/badge.svg)](https://codecov.io/gh/simonvanlierde/credit-matrix)
[![Website](https://img.shields.io/website?url=https%3A%2F%2Fcredit.duinlab.nl)](https://credit.duinlab.nl)
[![npm](https://img.shields.io/npm/v/credit-matrix)](https://www.npmjs.com/package/credit-matrix)
[![DOI](https://img.shields.io/badge/DOI-10.5281%2Fzenodo.21213659-blue.svg)](https://doi.org/10.5281/zenodo.21213659)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Contributions welcome](https://img.shields.io/badge/contributions-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/simonvanlierde/credit-matrix/badge)](https://scorecard.dev/viewer/?uri=github.com/simonvanlierde/credit-matrix)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/15968/badge)](https://www.bestpractices.dev/projects/15968)

Write the “who did what” statement for your paper using the 14 roles in
[CRediT (Contributor Roles Taxonomy)](https://credit.niso.org/). Add your co-authors, assign roles,
and send each person a link to check their own row. Copy the statement into your manuscript or
export the contribution heatmap. The [writing and submission guides](https://credit.duinlab.nl/docs)
show which export to use.

[**Open CRediT Matrix**](https://credit.duinlab.nl) · [See how published papers report contributions](https://credit.duinlab.nl/census)

Drafts stay in your browser. The app makes external requests for ORCID and DOI lookups,
ORCID reply verification, and the optional model download. It reads statements and citation
files locally. CRediT Matrix (formerly CRediT Generator) is independent of NISO and is not
endorsed by it.

![Sample draft with three contributors, a grid of their roles and contribution levels, and a Team panel for asking each person to check their row.](docs/screenshots/hero.png)

## Quick start

Run it yourself (Node ≥ 26, pnpm 12):

```bash
git clone https://github.com/simonvanlierde/credit-matrix
cd credit-matrix
pnpm install
pnpm dev            # → http://localhost:5173
```

Or use the same logic elsewhere:

- the [`credit-matrix` package and CLI](src/core/README.md), for Node and the browser
- the [`<credit-matrix>` element](docs/element.md), to show a statement and heatmap on any web page
- the [Pandoc filter](integrations/pandoc/README.md), [Quarto extension](integrations/quarto/README.md)
  and [MyST plugin](integrations/myst/README.md), to write the statement from manuscript front matter
- [Jupyter Book 2](integrations/jupyter-book/README.md) support through the MyST plugin, and a
  [Sphinx directive](integrations/sphinx/README.md) for contributor exports in software documentation
- the [Typst package](integrations/typst/README.md), to print the statement, a role table and the
  heatmap in a Typst document, from inline roles or the app's JSON export

## CRediT census

[Explore the census](https://credit.duinlab.nl/census) to see how Europe PMC papers report roles
by year, field, publisher and author position. The [census docs](census/README.md) explain what
these counts cover, how to rerun the analysis and what the dataset contains.

## Docs

[Guides for each writing tool](https://credit.duinlab.nl/docs) · [Architecture](docs/architecture.md) ·
[CLI reference](docs/cli.md) · [Interfaces](docs/interface.md) · [Deploying](docs/deploy.md) ·
[Accessibility statement](docs/accessibility.md) · [JATS conformance suite](conformance/README.md) ·
[Design decisions](docs/adr/) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

## Acknowledgements

- The original
  [Python/Dash CRediT Generator](https://github.com/IPHYS-Bioinformatics/CRediT-Generator), which
  inspired this app.
- Role translations from
  [credit-translation](https://github.com/contributorshipcollaboration/credit-translation).
- The **contribution matrix** proposed by Nick Steinmetz (2019), which this app's heatmap descends
  from. *Nature Index* surveys it in
  ["Researchers are embracing visual tools to give fair credit…"](https://www.nature.com/nature-index/news/researchers-embracing-visual-tools-contribution-matrix-give-fair-credit-authors-scientific-papers).

[docs/related-work.md](docs/related-work.md) lists the research this app builds on.

## Citing this software

If you use CRediT Matrix in your work, please cite it. [CITATION.cff](CITATION.cff) has the
details, and GitHub's "Cite this repository" button turns them into APA and BibTeX. The archived
releases are on Zenodo: [doi:10.5281/zenodo.21213659](https://doi.org/10.5281/zenodo.21213659).

> van Lierde, S. *CRediT Matrix* [Computer software]. Zenodo.
> <https://doi.org/10.5281/zenodo.21213659>

## License

[MIT](LICENSE) © Simon van Lierde. The bundled fonts, Atkinson Hyperlegible, IBM Plex, Newsreader
and Noto, are under the SIL Open Font License:
[Atkinson Hyperlegible Next](public/fonts/OFL-atkinson-hyperlegible-next.txt),
[Atkinson Hyperlegible Mono](public/fonts/OFL-atkinson-hyperlegible-mono.txt),
[IBM Plex](public/fonts/OFL-ibm-plex.txt), [Newsreader](public/fonts/OFL-newsreader.txt),
[Noto figure fonts](src/fonts/README.md#redistribution).
