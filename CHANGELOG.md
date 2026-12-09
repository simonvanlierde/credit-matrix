# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

**Upgrade note:** `normalizeRoster`, `fromCsv`, `fromJats4rXml` and `fromCrossrefContributors`
now return `Contributor[]`, not `Author[]`. The `authors` field from `fromJson`, `importAny`
and `decodeShareHash` changes the same way.
Use `isPerson` before reading person-only fields such as `surname`. `fromTenzing` and
`parseAuthorText` still return only people (`Person[]`). If you build a typed `Person` object
by hand, add `kind: "person"` or use `createAuthor`. `Author` and `AuthorSchema` remain
deprecated aliases for `Person` and `PersonSchema`.
See [the contributor types](src/core/README.md#domain-model).

New JSON exports use version 2 and new share links use version 3. Upgrade older consumers before
sending either format to them. This release still reads version 1 JSON and version 2 links.
Saved drafts migrate to storage version 7. After deploying this release, [roll forward rather
than back](docs/deploy.md#roll-back).

### Added

- The shared name cases move to `conformance/names/people.json`, which adds the particles and suffixes the parser uses, display names a splitter must split, six ORCID forms people paste, and each name as a CSL-JSON name object. `real-names-v2.json` says where to find 2,376 real author names in the census's CC BY and CC0 articles, drawn seeded, without the names themselves; `fetch_real_names.py` rebuilds them from PubMed Central and checks each against its hash. The parser misses 30 of the 2,000 random ones, each listed by id. JSON Schemas describe both files, and `score.py` scores an outside splitter on them. Consumers pin a copy by its Git blob and SHA-256. See [the name cases](conformance/names/README.md).
- `score.py` also scores CRediT Matrix's parser, and scores both on OpenAlex's human name gold standard,
  fetched at a pinned commit; see [the name cases](conformance/names/README.md#openalex-gold-standard).
- A draft can hold a consortium, such as "The COVIDSurg Collaborative", as one contributor. The
  author list has an "Add a group" button; a group takes roles, an optional short name for chips
  and the heatmap, an optional ROR id, optional members and a contact person who answers review
  requests. It has no ORCID, sign-in or corresponding flag. Statements print its name as written
  ("The COVIDSurg Collaborative: Investigation."). The package exports `Contributor`, `Person`,
  `Group`, `createGroup`, `isGroup`, `isPerson` and `shortName`, and `PersonSchema`, `GroupSchema`
  and `ContributorSchema`.
- Group exports include JATS `<collab>` (1.3) or `<collab-wrap>` (1.4, `--jats-version 1.4`) with
  members as a `<contrib-group>` (nested in 1.4, linked by `<xref>` in 1.3), CodeMeta and RO-Crate `Organization` with `alternateName`
  and a ROR `@id`, Crossref `<organization>` (roles dropped), Tenzing with the whole name as the
  surname, and CSV rows of kind `group`. JATS imports read both forms. The Typst package reads
  `kind: "group"` entries and the app's JSON export.
- `credit-matrix roles` prints the 14 CRediT role names a contributors file uses, one per line.
  `--json` prints them with their NISO ids, descriptions and URLs under `schema_version` 1. See
  the [CLI reference](docs/cli.md#roles).
- [`contributors.schema.json`](src/core/contributors.schema.json) is the JSON Schema of the
  contributors file (versions 1 and 2), generated from the checks the CLI runs. It ships in
  the npm package, so `require.resolve("credit-matrix/contributors.schema.json")` finds it offline,
  and its `$id` is a fixed URL. The CLI reference shows how to start one from a list of names with
  `convert names.txt --to json`.
- The census's statement-reading model is on Hugging Face as
  [`simonvanlierde/credit-statement-reader`](https://huggingface.co/simonvanlierde/credit-statement-reader),
  under the MIT licence, with 8-bit-weight and fp32 ONNX copies. It reads statements written in
  CRediT terms and in the authors' own words. It reads contributors together and splits long
  bylines into batches. On 200 held-out statements, it scores F1 0.96 in prose and 0.97 in
  CRediT wording against labels from language models. See the [model card](census/MODEL_CARD.md). The census reads free-text
  statements with it too, and `census model publish` uploads it.
- A pasted statement can be checked with that model in the app: "Read with the model" in the review
  downloads it once (75 MB, from Hugging Face) and reads the statement in the browser, so the
  statement never leaves it. The rule parser's roles stay, and a role the model
  did not find is marked; roles only the model found are offered, and added only when picked. A
  statement in prose, where the rules find nothing, opens the review with the model on offer
  instead of an error. Choose the person before assigning a role to shared initials. The review
  warns when the model reads only part of a statement.
- Browsers that support [WebMCP](docs/interface.md#webmcp) can expose app actions to an agent
  in the same browser. Changes appear in the app and can be undone.
- A new census build can [trim bulk files as they download](census/README.md#every-open-access-article).
  It keeps the trimmed copy only after checking that it gives the same rows as the original.
- [Census exports](census/README.md#tables) now include `openalex_assignments.parquet` and
  an `openalex_agrees` flag in `articles.parquet`. The new file can be empty, and the flag is
  null for articles without usable OpenAlex roles. `census release` packages the export with
  column metadata, input hashes and file checksums.
- `census byline-audit` samples the cached comparison to check whether OpenAlex and the census
  put the same authors in the same positions. It reports aggregate results without changing the
  role cache or reconstructing historical bylines. See [Audit author order](census/README.md#audit-author-order).
- The site is cross-origin isolated (`Cross-Origin-Embedder-Policy: credentialless`), so the
  statement reader runs up to four threads. Safari ignores `credentialless` and reads with one.
- The CLI reference says [which statements OpenAlex reads](docs/cli.md#which-statements-openalex-reads):
  all four English formats, but not a French statement or one without a writing role.
- Figures can use a font file from your device: **Heatmap → Figure settings → Advanced → Font from
  this device** takes a `.ttf`, `.otf`, `.woff` or `.woff2` file. It stays in this browser's
  IndexedDB, never in drafts, JSON exports or share links, until **Remove custom font**; the Reset
  in Figure settings keeps it. The package's `FigureOptions.fontData` takes the same file as a
  `Uint8Array`, in Node or a browser, and wins over `font`. See
  [Use your own font](integrations/figures/README.md#use-your-own-font).
- WOFF and WOFF2 fonts embed in figures, from `fontData` or found in a font folder. The WOFF2
  decoder loads only for a WOFF2 file.
- `FigureFontFileError` has a `code`: `"variable-axis"` for a variable font that cannot reach upright
  weight 400, otherwise `"file"`.

### Changed

- The [CRediT census](https://credit.duinlab.nl/census) puts the charts first and explains the
  difference between explicit CRediT use, roles found in prose and overlap with OpenAlex.
- The census reads a tagged article's roles from the contributions statement it prints instead of
  the publisher's JATS role tags, and keeps the tags only where the rule parser finds fewer authors
  than they name. The two disagree in 62% of `jats4r` articles (75% at MDPI) and 18% of `plos_uri`
  ones, and in blind checks of those disagreements the printed text with that fallback was right
  more often than the tags. The dataset's `reader` column gains `text` for these articles. See
  [Who reads the roles](census/README.md#who-reads-the-roles).
- The Published practice tab reports 84.5% weighted exact agreement on 100 articles with a DOI
  and captured contribution text. A person reviewed proposed labels. This check covers the
  snapshot shown in the app, not the latest parser or the articles without captured text.
- On phones, the workspace keeps the team, grid and statement within reach without scrolling
  through the entire grid. The welcome dialog scrolls when it is taller than the screen.
- The census can count roles from free-text statements such as "A.B. designed the study".
  Those roles count separately from explicit CRediT use. The census dataset's `articles.parquet`
  gains a `reader` column with `tags`, `rules`, `encoder` or `text` for the method used, or
  null when no reader was used. See
  [Who reads the roles](census/README.md#who-reads-the-roles).
- The Published practice tab's field shares now count the roles the encoder reads too. Every field
  has more articles (Medicine 18% more). Mathematics and Veterinary now pass the 1,000-article
  minimum and are listed.
- The statement reader no longer uses transformers.js. Its worker runs the model on onnxruntime-web
  with its own tokenizer. The service worker deletes `transformers-cache`, the 70 MB Cache Storage
  entry the earlier reader kept, and so does the reader once its model loads.
- A variable font is drawn at weight 400 and upright (`ital` and `slnt` 0) where it has those axes,
  with its optical size at the label size in CSS px, rather than at its default instance. One whose
  axes cannot reach those values is refused with `FigureFontFileError`.
- `onFont` reports a `fontData` font's file as `"(memory)"`.

### Fixed

- The Japanese and Simplified Chinese translations now distinguish co-author review links from
  full-draft links more clearly and explain what data leaves the browser.
- The census can recover contribution statements from paragraphs that open with their own heading
  and from some prose sections without a dedicated contribution heading. To apply the new
  readers to older articles, [rebuild from the original full XML](census/README.md#every-open-access-article).
  An older trimmed cache can be missing the text they now read. Published snapshots stay unchanged.
- `IV` reads as a generational suffix, so "Josiah Carberry IV" and "Carberry, Josiah, IV" keep `Carberry` as the surname. `name-parts.json` and the shared name cases in `conformance/names/people.json` list it.
- The name parser reads "Ana de Sousa Santos" with the compound surname "de Sousa Santos", as publishers mark up such names. It does so only when the particle is written in lower case or the whole name is in capitals, so "Li Da Wei Zhang" keeps the surname "Zhang", and it keeps devotional given names whole ("Maria de Fátima Silva", "Juan de Dios Romero"). It reads "Junior" and "Júnior" as a suffix, so "José da Silva Júnior" has the surname "da Silva", not "Júnior", but "Santos, Junior, Silva, Ana" still reads as two inverted names. It splits run-together initials ("Curie, M.S." and "J.R.R. Tolkien" give the initials MSC and JRT) and keeps a credential at the end of a name whole ("M.D."). `people.json` now uses format version 4. Its `name_parts` gains `junior` and `given_name_ends`, which the package exports as `NAME_GIVEN_ENDS`, and the Typst package splits names the same way. `display_splits` gains "Fernando de Castro Rodríguez", three "Family, Given" names, one with a suffix after a second comma, and rows for the capital-particle, all-caps, devotional and Júnior cases. A share link that left out a contributor's name parts, because they matched the old parse, now opens with the new one: an old link for "J.R.R. Tolkien" opens with the first name "J". Names saved in a draft keep their parts.
- A CodeMeta person with a full `name` and only a `givenName` or only a `familyName` gets the other part from the name when the supplied part matches whole words at its start or end: "Ada Lovelace" with the given name "Ada" now has the surname "Lovelace", not an empty one. A family name may also lead ("Hua Luogeng"). A part that matches no whole words, such as "吳" in "吳健雄", leaves the name unsplit. `people.json` now uses format version 5, whose `codemeta_partial` cases hold this rule for CRediT Matrix, citesync and codemeta-drift.
- A family name written with a Unicode hyphen (U+2010 or U+2011), such as "Skłodowska‐Curie", keeps its hyphen; the parser used to drop it and join the two names.
- The statement parser keeps a role after initials followed by a lower-case word ("E.B. contributed
  to the writing of the original draft"), reads "(authors 5-48: R.A., ...)" as those authors, and
  reads "all of the authors" as all authors.
- Supervision after "under the supervision of X" or "supervised by X" goes to X, not to the
  statement's subject, and to no one when X is not an author. A supervisor named earlier no longer
  receives the roles of "All other authors:".
- Adjacent initials that match no author together ("R.L. H.W.") are split when each part is an
  author.
- "A.B. wrote the original draft and all other authors reviewed it" gives the draft to A.B. only.
- A supervisor list ends at a name followed by a lower-case word, so in "...supervision of A.B. and
  G.H. wrote the draft" G.H. stays the subject.
- "Reviewed and edited the manuscript" counts as Writing – review & editing, as "review and
  editing" already did.

## [0.13.0] - 2026-11-16

**Upgrade note:** the browser storage format moves from version 5 to 6, so that a build from before
the 420 cap cannot cut a stored draft back to 200 contributors. Do not roll back past this release.
See [deploying](docs/deploy.md).

### Added

- Quarto and Pandoc can write statements by role or as a role-by-contributor table, with optional
  contribution levels. See [statement formats](integrations/quarto/README.md).
- MyST and Jupyter Book can show contribution levels in a footnote for each contributor using
  `options.credit-matrix.levels`. See [contribution levels](integrations/myst/README.md#contribution-levels).
- The site has documentation at [/docs](https://credit.duinlab.nl/docs): a page for each writing tool
  (Quarto, Pandoc, Typst, MyST, Jupyter Book, Sphinx, RO-Crate) and reference pages for heatmap
  figures, figure fonts and the `<credit-matrix>` element, rendered from the same Markdown files
  GitHub shows. The pages are grouped into Writing tools, Data and exports, and Reference. Each
  writing-tool guide has installation, sample data and a build command. A docs page works offline
  once you have opened it; installing the app does not download the docs.
- Heatmap SVG and PDF exports draw names in Korean, Thai, Arabic, Hebrew, the Indic scripts
  (Devanagari, Bengali, Tamil and six more), Armenian, Georgian, Ethiopic, Khmer, Lao, Myanmar and
  Sinhala, and monochrome emoji, so these names now export to PDF. Serif figures draw these scripts
  in Noto Serif faces (Noto Naskh Arabic for Arabic), except Korean and emoji, which keep their one
  face. HarfBuzz shapes the complex
  scripts in PDF, and right-to-left names follow the Unicode bidi algorithm. Each face and the
  shaping engine load only for a figure that needs them. The app's CSP adds `'wasm-unsafe-eval'` to
  run HarfBuzz. HarfBuzz's subsetter (`harfbuzz-subset.wasm`, face key `harfbuzz-subset`) replaces
  fontkit's in SVG and PDF, so complex-script faces are subset too, SVG subsets keep their layout
  tables, and a face with odd glyph offsets no longer draws blank glyphs. See
  [Fonts and offline use](integrations/figures/README.md#fonts-and-offline-use).
- SVG and PDF figures can use an installed font family: `--font <family>` in the CLI, with
  repeatable `--font-path <dir>`, `--ignore-system-fonts` and `--font-fallback sans|serif`, and
  `font`, `fontPath`, `ignoreSystemFonts` and `fontFallback` in `createFigureRenderer`'s `svg()` and
  `pdf()` in Node. The family draws Latin and the other characters it has, the Noto faces draw the
  rest (serif ones for a serif family), and the CLI prints the file it used to standard error
  (`onFont` in the API). `.ttf`, `.otf` (CFF too) and collections work;
  WOFF files and a variable font whose default is not regular are refused, as is a missing family.
  See [Use your own font](integrations/figures/README.md#use-your-own-font). The MyST, Jupyter
  Book, Sphinx, Quarto and Pandoc plugins take `font`, `font-path`, `ignore-system-fonts` and
  `font-fallback` (Sphinx also `credit_matrix_font_path`). A relative `font-path` resolves against the
  document's folder in Quarto and Pandoc, the `conf.py` folder in Sphinx and the project (`myst.yml`)
  in MyST and Jupyter Book. A missing family stops the build. Typst's `font` takes a family name or
  an array, with Typst's own `--font-path`.
- The CLI, the MyST, Sphinx and Quarto plugins and Pandoc warn when a heatmap's labels would print
  under 6 pt on a full journal page, which happens from about 25 contributors. `heatmapPrintWarning`
  returns that warning. A strict build (`sphinx-build -W`, `myst build --strict`) now fails on it
  until you silence it. See [final-size readability checks](integrations/heatmap.md#final-size-readability-checks).
- `NAME_PARTICLES` and `NAME_SUFFIXES` export the name particles ("van", "de la") and generational
  suffixes ("Jr.") that the parser uses for initials, so another implementation can follow them.
- `MAX_AUTHORS`, `MAX_AUTHOR_NAME_LENGTH` and `MAX_IMPORT_BYTES` export the caps every reader enforces.
- The output step asks "I write in…" for Word, Markdown or plain text, LaTeX, Quarto, Typst, Pandoc,
  MyST or Jupyter Book, or Sphinx. It then shows the statement or data block for that tool with a
  link to its guide at [/docs](https://credit.duinlab.nl/docs), where the heatmap recipe, setup line
  and CLI command live. Other formats, including JATS4R XML, Crossref XML and tenzing, are under
  Export data. With no choice, the step looks as before.
- The draft keeps its writing tool (`toolchain` in JSON exports and share links), and the browser
  remembers the last choice for new drafts. `fromJson` and `importAny` drop a writing tool they do
  not know and return it in `warnings`, so a file from a newer version still imports.
- A copied heatmap pastes into Word with its alt text. In Firefox, where Word for the web keeps only
  the image, the heatmap menu shows the alt text with a button to copy it.
- A [CLI reference](docs/cli.md) covers every command, target, flag and exit code.
- The docs have a search box. It works offline after one online visit to the docs. Docs pages
  also show your current draft, or a sample, in each export they describe.
- `credit-matrix/figures` exports `createFigureRenderer`, `FigureOptions`, `FigureFace`,
  `FigureFontProvider`, `FigureFontFileError` and `FigureFontReport`, and the main entry exports
  `TOOLCHAINS` and `Toolchain`. The Sphinx extension takes `credit_matrix_ignore_system_fonts`.

### Changed

- The app uses one accent colour, light-theme text is softer, and colour choices survive forced-colors
  mode. The heatmap colour choice is five single hues plus a custom colour input, replacing the
  Okabe-Ito presets. The heatmap options and figure-export popovers are wider on desk screens.
- Undo bars and status messages stay until you act instead of expiring on a timer. The Undo bar
  for a bulk action goes away once you edit the roster, and otherwise stays until you switch drafts.
  A failed copy keeps its error label until the next attempt.
- The header navigation, the docs sidebar and the statement sidebar are more compact, and "Getting
  started" links to [/docs](https://credit.duinlab.nl/docs).
- The statement sidebar opens with the statement. The "I write in…" picker sits below the Copy and
  Export actions, directly above the panel it opens.
- The About panel no longer links to a plugin list, and the About page points to
  [/docs](https://credit.duinlab.nl/docs) for each writing tool's setup guide.
- CLI heatmap option errors name the allowed values, and `--help` shows `-h` and `-v`.
- **Breaking:** to export SVG or PDF offline, install both packages in one project
  (`npm i credit-matrix credit-matrix-fonts`) and run the local `npx credit-matrix`, or run
  `npx -p credit-matrix -p credit-matrix-fonts credit-matrix ...`. A bare `npx credit-matrix` cannot
  see a `credit-matrix-fonts` installed in your own project. The figure fonts moved out of
  `credit-matrix` into the new `credit-matrix-fonts` package, so `credit-matrix` is 2.5 MB unpacked
  instead of 43 MB. Without the fonts package, the CLI, the document plugins and
  `createFigureRenderer` download each face from jsDelivr on first use, check its SHA-256 hash and
  cache it on the machine. Offline with nothing cached, PDF stops with an error and SVG draws the
  text in system fonts with a warning. See [the CLI section](docs/cli.md#fonts-and-offline-use).
- **Breaking:** in `createFigureRenderer`, replace `fontFallback` with `fonts`, a function that
  returns a face's bytes. The old `fontFallback` option now throws `HeatmapOptionError` when the renderer is created. A bundled app
  passes `fonts` from `credit-matrix-fonts`. If you self-host the fonts, serve the `credit-matrix-fonts` package folder (for example at `/fonts/`) and import
  its loader, which fetches each face relative to its own URL:

  ```js
  import { fonts } from "/fonts/index.js";
  createFigureRenderer({ fonts });
  ```

  The `CREDIT_MATRIX_FIGURE_FONTS` variable of the MyST plugin is gone. To work offline, install
  `credit-matrix-fonts` next to the plugin, or run one online build to fill the plugin's cache.
- `pnpm check:bundle` fails when the npm package grows past 5 MB unpacked.
- The social card is `og.png` (was `opengraph-image.png`), and its URL carries a `?v=` hash of the file so
  link previews refresh when the card changes.
- The social card is a poster that reads in a small link preview: the heatmap on its side above a
  short statement, one cell and its phrase linked in the contributor's hue, and the site's address.
- The Typst package draws the top labels at regular weight instead of weight 500, as SVG and PDF
  do, so a Typst heatmap looks slightly lighter after you upgrade.
- The Sphinx extension's CLI timeout rises from 30 s to 300 s, so a first run that downloads faces
  does not time out.
- **Breaking:** the Typst package stops the build on a contributor name with no letter and no
  ORCID iD, such as "?", instead of drawing an empty label. Give each such contributor a name with
  a letter, or their ORCID iD.
- A draft holds up to 420 contributors, up from 200. Imports, share links and the element take
  files up to 2 MB, up from 1 MB, and a pasted statement can run to 120,000 characters, up from
  50,000, so a full draft's exports and by-author statement read back in.
- Pasting a long list of names adds them in one step: 400 names take milliseconds instead of
  seconds.
- The Typst package and the MyST plugin now label heatmaps with the app's initials. Particles
  such as "van" are skipped, and contributors who share initials get the next letters of their
  surname ("AL", "ALa") instead of their full names. See
  [app and document exports](integrations/heatmap.md#app-and-document-exports).
- The favicon, app icons and social card use the warm paper and charcoal ink of the 0.12.0 theme,
  and the mark draws each column in one contributor's hue, as the grid does.
- The header mark fills its cells at the grid's own heatmap tiers, light and dark, instead of
  approximate opacities.
- The favicon's cells sit 1 px apart at 16 px, so the grid stays sharp in a browser tab.
- The `<credit-matrix>` element draws its text, edge and focus ring in the charcoal ink.
- Search results and link previews describe asking co-authors to check their own row, and the
  preview image carries its full alt text and size.

### Fixed

- Japanese font-recipe wording and European Portuguese file and response hints use consistent terms.
- A saved draft with missing or malformed contributor name parts, initials or flags, repeated
  contributor ids or an incomplete role list now opens with safe values derived from each name
  instead of failing to render or export.
- ORCID iDs written with spaces, a lowercase x, `orcid.org/` without `https://` or a trailing slash
  are accepted and kept by CSV, JATS and tenzing import.
- A JSON file that lists a role twice for one contributor gives the same score in every export.
- Importing a roster again no longer gives a person with the same name but a different ORCID iD
  the existing contributor's place and open ask.
- Contributors whose initials collide are told apart by a letter of the surname, never an
  apostrophe or hyphen ("DOb", not "DO'"), in the app and the Typst package.
- tenzing import strips leading punctuation from name parts, so a cell like "=Evil" no longer
  gives "=" initials.
- Editing the pasted text, or choosing or dropping a file, while the import confirmation is open
  closes the confirmation, so Import reads the new text.
- On a slow connection, a page that has started loading is no longer cut off after 4 seconds.
- On the co-author page, a sign-in with ORCID that fails to start says so instead of doing nothing.
- The MyST plugin reads an empty front matter block.
- Importing a JATS file whose role URL ends in a long run of slashes no longer hangs; a 2 MB file
  now imports in well under a second.
- Reading a very long pasted statement no longer slows down on a long name before a colon.
- In a pasted statement, "A.B.: software. All other authors: validation." no longer gives A.B.
  validation too, and neither does a roles-only clause or a second "all other authors" after it.
- In a pasted statement, a semicolon between names keeps them in one list, so
  "Dunn, C.; All other authors: visualization." gives Dunn visualization too, and a role-first
  clause keeps the initials after its full stop ("Visualization. C.D.;"). Initials without accents
  match accented names ("N.N.A." for Nguyễn Ngọc Ánh). "All remaining authors", and "the remaining
  authors" heading a clause ("Remaining authors: validation"), read as "all other authors".
- In a pasted statement, names right after "all other authors" or "the remaining authors" ("The
  remaining authors (C.D., E.F.) ...") get its roles, not everyone. Role words typed with a Turkish
  dotless or dotted i ("ınvestigation") count, as they do in the census.
- Custom figure fonts use the first matching `--font-path` folder, so a later folder cannot
  replace an explicitly chosen family with a closer weight. See [custom fonts](integrations/figures/README.md#use-your-own-font).
- A stalled documentation download no longer holds a service-worker update open indefinitely.
- CSV import reads `yes`, `x`, `TRUE` and `✓` in a score cell as lead, `no`, `FALSE` and `-` as none, and
  `12,5` and `50%` as numbers. Any other cell that is not a number or a level stops the import with
  its row and column, where it used to import as 0 without a warning. See
  [import formats](docs/cli.md#input).
- A share link keeps a name's first name, middle name and surname when they differ from how the name
  splits, so "García López" comes back as one surname.
- A list of names with a serial comma, "Ada Lovelace, Charles Darwin, and Grace Hopper", gives three
  contributors, not one named "and Grace Hopper". The same holds for inverted names, "Lovelace, Ada,
  and Hopper, Grace".

### Security

- The release workflow rejects lightweight tags and tag signatures GitHub cannot verify before
  building or publishing a package. See [release signing](CONTRIBUTING.md#releases).
- The CLI checks an XML file's tags in one linear pass. A hostile file of a few thousand
  characters made the old check run for a minute or more, hanging the CLI and Sphinx builds.
- `importAny`, `fromCsv` and `fromTenzing` stop creating contributors one past the cap on a long
  name list, CSV, tenzing sheet or CodeMeta file, instead of building all of them before the file is refused. A 2 MB CSV now
  imports in 29 ms, down from 135 ms.
- `<credit-matrix src>` stops reading a response once it passes the size cap, also when the
  server sends no length.

## [0.12.0] - 2026-11-11

**Upgrade note:** the browser storage format moves from version 3 to 5, because statement options
are now saved per draft and the view settings are shared. Roll forward from this release and do not
roll back past it: an older build refuses to write over drafts saved in version 5. See
[deploying](docs/deploy.md).

### Added

- New entry point `credit-matrix/figures` exports `createFigureRenderer` for PDF and
  font-embedded SVG output, and `FigureFontError` for a missing font or an unsupported character.
- The grid colours each contributor in their own hue, shared by their chip, column, cells and
  statement phrase; turn it off under the grid's display options. In the app, the heatmap figure
  follows the grid's colour, so it is drawn per contributor by default; a figure saved as one colour
  before now follows the grid too. `buildHeatmapSvg` takes the same choice as
  `colorBy: "contributor"`; the library, the CLI and the plugins still draw one hue by default. See
  [the figure options](integrations/heatmap.md#figure-options).
- Download heatmaps as PDF with embedded fonts and selectable text. App, CLI and document-plugin
  SVG exports also embed their fonts. Both formats embed only the glyphs a figure uses: about 30 kB
  for a Latin figure and 35 kB for a Japanese or Chinese one. The app installs the default face
  (Noto Sans, 0.6 MB) with its offline cache, and fetches each other face (0.6-15 MB) on the first
  export that needs it; the MyST plugin file is 1.5 MB and fetches its fonts on first use. See the
  [figure font guide](integrations/figures/README.md) for coverage, offline use and editing limits.
- [Quarto/Pandoc](integrations/quarto/README.md#document-language) and
  [MyST/Jupyter Book](integrations/myst/README.md#document-language) statements and heatmaps follow
  the document's `lang`, using the app's nine languages. Quarto also translates the default heading.
- `credit-matrix/i18n` exports `resolveLocaleTag` for selecting an available language from a regional tag.
- Export an [RO-Crate 1.2 attribution fragment](integrations/ro-crate/README.md) from the app,
  `credit-matrix convert --to ro-crate` or `toRoCrateFragment`. Merge its people and CRediT roles into existing package metadata.
- Copy or download Quarto/Pandoc and MyST/Jupyter Book author YAML from Export data.
  The CLI has `convert --to quarto` and `--to myst`; the package exports `toQuarto` and `toMyst`.
  Quarto keeps contribution levels, MyST omits them, and both leave non-authors out of the byline.
- Import reads the Crossref `<contributors>` block the app exports, in the import box, with
  `importAny` and with the new `fromCrossrefContributors`. Names, ORCID iDs, corresponding and Acknowledgements-only people come back. The schema
  has no contribution levels, so every listed role comes back as lead.
- `credit-matrix convert --to tenzing`, `--to svg` and `--to pdf` print the Tenzing table and the
  contribution heatmap. The figure formats take `--locale`, `--yes-no` and the figure options as
  flags (`--color`, `--legend`, `--font` and the rest in the [heatmap guide](integrations/heatmap.md)).
- The `<credit-matrix>` element takes a `levels` attribute, which marks Equal and Supporting
  contributions in the statement. The heatmap always shows the levels.
- `importAnswers` sets `provenance.signedElsewhere` when a sign-in was given for a row with another
  id, name or iD; Review shows it as a warning, not as verified.
- Review shows the paper title a verified ORCID sign-in was given for when it differs from the
  draft's title.
- The import box reads `CITATION.cff` and `.zenodo.json` through citesync, in your browser. The
  converter is served from this site and works offline after its first use with that release.
  `importAny` takes a `convertCitation` callback for these formats, and `DetectedFormat` gains
  `codemeta`, `cff` and `zenodo`. The CLI asks you to convert them to `codemeta.json` first.
- CodeMeta import keeps the non-authors listed under `contributor`, unless they are already
  listed as authors, and skips a person whose name it cannot use instead of refusing the whole file.
- A DOI lookup previews the CRediT roles the publisher deposited and adds them after you confirm.
  `DoiAuthor` gains `roles`.
- Heatmap figures take the same options everywhere: `color`, `palette`, `shape`, `size`,
  `legend`, `labels`, `levels`, `horizontal` and `skipempty`. They work in `buildHeatmapSvg`,
  `credit-matrix convert --to svg`, the new MyST and Sphinx `credit-heatmap` directives, the
  Quarto and Pandoc `heatmap` key, and Typst's `credit-heatmap`. See
  [heatmap figures](integrations/heatmap.md). The Quarto and Pandoc filter runs `credit-matrix`
  from `PATH`, or the command line in the `CREDIT_MATRIX_COMMAND` environment variable.
- Pointing at a grid cell, or focusing it, marks its phrase in the statement, and pointing at a
  phrase rings its cell. `statementSpans` returns the plain-text statement as spans that name the
  contributor and role behind each phrase. Its spans hold `authorId` (a by-author name) and `role`
  (a by-role role label).
- Point at a person or role in the contributor list, the grid or the statement to mark them in all
  three. A click opens one person menu or role popover everywhere, now with set or clear all roles,
  assign a role to everyone and edit in list; a click on a statement phrase goes to its cell.
- A getting-started checklist above the grid ticks itself as roles are set, co-authors are asked
  and the statement is copied, and marks the next step's button. It ticks the ask step for a
  one-person draft too, and once closed it stays closed in that browser.
- Once every co-author but you has been asked and has answered, and nothing is left to review, the
  status strip says "Everyone agreed", and a screen reader hears it once.
- Importing into a draft that already has contributors offers "Add N new" beside "Replace
  workspace": it keeps the draft and adds only the people it lacks, matched by id, ORCID iD or
  name, with the file's co-author answers for them. A person the file lists twice joins once, and
  someone with the same name but another ORCID iD joins as a new contributor.
- Importing contributors from a file, a paste or a DOI ends with a message such as "Imported 2
  contributors." and an Undo, which also takes back a replaced workspace.

### Changed

- The heatmap SVG for 200 contributors builds in about 30% less time than in 0.11.0 (1.46 ms
  against 2.10 ms, median of three runs on one machine). Statements and the CSV and JATS exports
  take the same time as before.
- Colour, orientation and initials are stored once per draft and shared by the grid's Heatmap
  options and Figure settings, where they are marked as shared with the grid. Every settings panel
  uses the same controls. A new figure follows the grid, so it is coloured per contributor unless
  you pick one colour. Drafts saved before this release keep their figure orientation and initials.
- Statement options (initials, levels, separate acknowledgements) are saved per draft.
- The heatmap colour is now the accent of the wordmark, tabs and selected options, and body text is
  charcoal instead of black.
- Share opens with asking co-authors, then copying the draft link.
- The grid and its key centre on the window, as far as the space between the side panels allows. The key
  is drawn as cells and, as in exported figures, stands beside a tall, narrow grid.
- The add button sits inside the contributor name field.
- On a phone, the heatmap export sits with Copy statement and Export data, since the grid there is a
  list of roles with no figure on screen.
- The Yes / no and By author / By role switches are as tall as the settings buttons beside them on
  touch screens too; their tap area still reaches 44 px.
- The collapsed contributor rail's chips link to the person's cell and open the person menu. On a phone
  or a narrow window, the contributor list folds the same way, into one row of initials above the grid.
- A new look: warm paper tinted by the draft's heatmap colour, ink edges with hard offset shadows,
  sentence-case labels and Atkinson Hyperlegible for the interface. The panes share one page, empty
  grid cells are a faint dot, and the level key is one scale bar. Exported figures stay on white;
  the `<credit-matrix>` element's card takes the warm paper and ink border, and its figure is
  announced as one image (`role="img"`, was `group`) named by the heatmap's title.
- With no contributors yet, the add field sits right under the empty-state line instead of at the
  foot of the rail, and "Start fresh" puts the cursor in it. Its placeholder says it takes names, a
  DOI or an ORCID iD, and a disabled Add button is muted instead of faded.
- On a phone, the "Contributor to assign" picker is 44px tall, with the name at body size beside
  the contributor's initials.
- On a phone, the picker also shows that contributor's statement line, which links down to the
  full statement, and Figure settings end in a Back button to the preview.
- On a desktop the grid starts at the pane's left edge, under its toolbar and beside its key, and
  the heatmap preview shows the whole figure. Actual size still scrolls.
- A contributor without roles is shown as a note, no longer in error red: no note stops you from
  copying or exporting the statement.
- The status strip counts answers only once you have asked someone. Before that it offers only
  "Ask co-authors".
- The key hint under the grid legend is hidden on touch screens. It still describes the grid to a
  screen reader.
- `generateStatement` with `asHtml` escapes the catalog's separators, which it used to insert raw.
  This only changes the output of a custom `translateUi` whose separators contain `&`, `<`, `>` or
  `"`.
- `XmlParseError` has its own `name`, `"XmlParseError"`, instead of `"Error"`.
- `fromJson` and `toJson` refuse a file or roster that repeats a contributor id.
- Heatmaps look different by default: square cells with a thin gray rule on white, where cells
  were rounded on off-white. `shape: "rounded"` brings back the rounded cells.
- **Breaking:** the package needs Node 22.19 or later, because its new runtime dependency `@lingui/core`
  does.
- A contributor whose name or initials use a script the figure fonts lack (Hangul, Thai, Arabic,
  Hebrew, Devanagari, emoji) cannot download the heatmap as PDF; the app names the characters.
  Its preview, SVG and PNG draw them in system fonts, as 0.11.0 did, so that SVG can look different
  on another computer. The CLI and document plugins stop with `FigureFontError`;
  `createFigureRenderer().svg()` takes `fallback: "system"` for the app's behaviour.
- The CLI, the Sphinx extension and Typst render Traditional Chinese (`zh-TW`, `zh-HK`,
  `zh-Hant`) in English instead of Simplified Chinese. The `<credit-matrix>` element now maps
  `pt-BR` to Portuguese and `zh-CN` to Simplified Chinese, as the CLI already did.
- Import refuses text over 1 MB with "Use a file smaller than 1 MB." in the import
  box, the CLI and the package's import functions.
- `detectFormat` returns `"crossref"` for the Crossref `<contributors>` block and `"codemeta"` for
  CodeMeta JSON, where it used to return `"xml"` and `"json"`. Update any `switch` on its result.
- `buildHeatmapSvg` throws `HeatmapOptionError` for a colour that is not a hex colour or a size
  outside its range. Catch it where you pass user-supplied options.
- The npm package is about 24 MiB packed (a 25.9 MB tarball), because it bundles the figure fonts.
- The Sphinx extension reports a failed statement as "CRediT rendering failed".
- The import box leads with paste and upload, with the DOI lookup below as the other route. Its
  description is one line, and the list of formats sits under "Which formats work?". Progress
  shows beside the Import button, which reads "Converting…" or "Looking up…" with a spinner.
- The import box's drop zone lists every file type the picker takes, `.cff` included, and hides
  the drag-and-drop line on touch screens. Its border and the outline buttons stay visible in
  dark mode, and the Close button is larger with the app's focus ring.

### Deprecated

- The `buildHeatmapSvg` options `monoColor`, `transpose` and `showLevels`. Use `color`,
  `horizontal` and `levels`.

### Fixed

- On a narrow phone, a long inspector tab name (German, Dutch) hyphenates onto two lines instead
  of running off the screen.
- Clicking the logo on the main page no longer reloads the app, which lost an unsaved draft when the
  browser blocks site data.
- Heatmap SVG and PNG exports no longer have a wide empty margin on the left, and
  `buildHeatmapSvg` with `measureText` no longer pads for guessed glyph widths.
- After copying an ask message in Team, the confirmation and the row's "Copied" label clear after
  five seconds, so the row offers its copy again.
- The heatmap export buttons no longer break a label such as "Download SVG" over two lines; a
  narrow popover moves the whole button to the next row.
- On a first visit the welcome card shows with the page, before the scripts load, instead of after
  them. On a slow phone connection it appears in about 2 seconds rather than 4.
- With Windows high contrast (forced colours) on, focus has a visible outline, cells keep their
  edges, a Lead cell keeps its three dots, and the selected side of a choice such as Yes / no or
  Levels stays visible. On a touch screen the small controls take a 44px tap.
- A cut-off or damaged JSON export no longer imports its lines as contributor names; the import
  fails with the usual message instead.
- Import says plainly when a file repeats a contributor id: the import box shows its own message
  in every language, the CLI and the `<credit-matrix>` element say so in English. `fromJson`
  throws the new `RepeatedIdError` for it.
- Import refuses the Quarto/MyST author YAML and RO-Crate fragments the app exports, with a message
  that they are export-only, instead of reading their lines as contributor names. `importAny` throws
  `ExportOnlyError` for them.
- Import says "That XML could not be read" for XML that is not well formed, such as a truncated
  file, instead of the general failure message. The XML readers throw `XmlParseError` for it.
- On a phone, the import box stays on screen when its confirmation takes focus. It used to scroll
  away with the page.

## [0.11.0] - 2026-11-01

### Added

- Export the grid as input for the [latex-credits](https://github.com/Pseudomanifold/latex-credits) LaTeX
  package, from the Export data menu or with `credit-matrix convert --to latex-credits`. Lead, equal
  and supporting show as shades. The package exports it as `toLatexCredits`. See the
  [package docs](src/core/README.md#import--export).
- The [MyST plugin](integrations/myst/README.md) installs by URL: list
  `https://unpkg.com/credit-matrix@<version>/dist/myst-plugin.mjs` under `plugins` in `myst.yml`.
  The npm package ships it as one file, so there is nothing to copy or install.
- The [About page](https://credit.duinlab.nl/about#plugins) lists the plugins for MyST, Jupyter
  Book, Quarto, Pandoc, Typst and Sphinx, and links citesync and codemeta-drift for software metadata.
  The About menu and the Statement tab link to that list.
- The [About page](https://credit.duinlab.nl/about) shows how to cite CRediT Matrix in APA, BibTeX or CSL-JSON, to copy or download, built
  from the release metadata.
- The site has a sitemap, canonical page addresses and structured data, so search engines can
  list the app and the census.
- The [census counts](https://credit.duinlab.nl/data/census.json) are dedicated to the public domain
  under CC0.

### Changed

- The [CRediT census](https://credit.duinlab.nl/census) link shows in the header at every width,
  and the Published practice tab links to it.
- The [Typst package](https://github.com/simonvanlierde/credit-matrix/tree/main/integrations/typst) declares
  its role translations as CC BY 4.0 next to the MIT code, ready for Typst Universe.
- The welcome panel's About link opens the [About page](https://credit.duinlab.nl/about) instead of
  a panel over the welcome text.
- On a desktop the header's CRediT Matrix logo links home; the back link on other pages shows only on
  smaller screens, where the logo opens the menu. The About and accessibility pages are as wide as
  the census page.

### Fixed

- The [Pandoc filter](https://github.com/simonvanlierde/credit-matrix/tree/main/integrations/pandoc) no longer
  leaves "true" where the author names belong: Pandoc's default HTML, LaTeX/PDF, ConTeXt, ms and Word
  templates show the names, and templates that read `author.name`, and JATS, keep the full author data.

## [0.10.0] - 2026-11-01

When upgrading, read both `author` and `contributor` from the CodeMeta CLI output;
it now returns an object with linked people and roles instead of a role-only array.
Install `credit-matrix` alongside `yaml` when using the MyST plugin.

### Added

- A [Pandoc filter](integrations/pandoc/README.md) reads roles from manuscript front matter without
  Quarto. It shares the Quarto renderer and supports contribution levels and statement placement.
- A [Sphinx directive](integrations/sphinx/README.md) renders contributor exports through the CLI,
  with formats, contribution levels and the app's nine languages.
- [Jupyter Book 2 support](integrations/jupyter-book/README.md) through the MyST plugin, with a
  complete example and document-build checks in CI.

### Changed

- **Breaking:** [CodeMeta CLI output](src/core/README.md#codemeta-attribution) now contains linked
  Person and Role records in `author` and `contributor`, replacing the role-only array. Keep both
  lists when copying the output; people without ORCIDs use document-local links.

- [Release metadata updates](CONTRIBUTING.md#releases) use citesync to keep the citation files
  and published package version in step while preserving contributor roles and other metadata.

- The [MyST plugin](integrations/myst/README.md) now uses the `credit-matrix` package for role names
  and statement wording. Install `credit-matrix` alongside `yaml` when upgrading the plugin.

### Fixed

- [Structured family-first names](src/core/README.md#domain-model) keep their given-name order
  in CodeMeta, JATS, Crossref and tenzing exports when a given name repeats the surname.

- [Structured family-first names](src/core/README.md#domain-model) now keep their supplied name
  parts and initials when an imported roster is rebuilt, including CJK names without spaces.

## [0.9.0] - 2026-10-30

Upgrading the `credit-matrix` package: it needs Node 22 or later, and `detectFormat` can now
return `"statement"` (see Changed).

### Added

- A [Typst package](integrations/typst/README.md) that prints the CRediT statement, a role table
  and the heatmap in a Typst document, in the app's nine languages, from inline roles or the app's
  JSON export.
- Paste an existing author contribution statement into Import to fill in the grid. Names and
  initials are matched to the contributors in the draft, and you see each person's roles, and any
  name that matched no one, before you apply. The statement never leaves the browser.
- Co-authors can sign in with ORCID before they send their answer back. The Review tab then shows
  "Verified by ORCID" with their iD, or a warning when it is not the row's. The sign-in travels in
  the reply link and JSON exports; no server keeps it.
- A Published practice tab beside the grid shows how often published papers in your field give
  each CRediT role, for first, middle, last and sole authors, from about 1.7 million open-access
  articles. The roles were read automatically and are not yet checked by hand.
- A CRediT census page (`/census`) shows how 8.2 million open-access articles in Europe PMC use
  CRediT, by year, markup style, field, publisher and author position. The figures are
  preliminary; the counts are at `/data/census.json`.
- Export the contributors as a Crossref 5.5 `<contributors>` block with CRediT roles, from the
  Export data menu, with `credit-matrix convert --to crossref`, or with `toCrossrefContributors`.
  Crossref has no lead, equal or supporting, so the levels are left out.
- Export a draft as a tenzing contributor spreadsheet, from the Export data menu or with
  `toTenzing`, so a team can move between the two tools.
- `credit-matrix statement --format codemeta` prints CodeMeta 3.0 `Role` objects for a
  `codemeta.json`, for the authors with an ORCID iD.
- Downloaded heatmaps include the contribution statement as their text alternative, in the output
  language: the SVG in its description, the PNG in its Description field. `heatmapDescription`
  returns the same text.
- An About page (`/about`) with how to cite the app and what it sends where, and the
  [accessibility statement](docs/accessibility.md) at `/accessibility`, backed by a
  [WCAG 2.2 self-assessment](docs/accessibility-assessment.md).
- New exports in the `credit-matrix` package for pasted statements (`parseStatement` and friends)
  and for ORCID-signed replies (`recheckSignIns`, `fetchOrcidKeys`, `verifyOrcidToken`); the
  [package README](src/core/README.md) lists them.
- For people who run the census: `census model` trains, scores and exports a model that reads
  contribution statements, described in its [model card](census/MODEL_CARD.md), and
  `census label --set --sizes` draws a larger label set ([census README](census/README.md)).
- Project documents: [governance](GOVERNANCE.md), a [roadmap](docs/roadmap.md), a security model
  in [SECURITY.md](SECURITY.md), and the sign-off (DCO) in [CONTRIBUTING.md](CONTRIBUTING.md).

### Changed

- **Breaking:** the `credit-matrix` package needs Node 22 or later. Node 20 reached its end of life
  in April 2026.
- **Breaking:** `detectFormat` returns `"statement"` for a CRediT statement or prose about what the
  authors did, which used to come back as `"names"`, and `importAny` throws on it. A `switch` over
  `DetectedFormat` needs the new case; read such text with `parseStatement`.
- Primary buttons darken on hover instead of fading, so their text stays readable.

### Fixed

- "Martin Luther King Jr." no longer gets the surname "Jr": the suffix (Jr, Sr, II, III) stays out of
  the surname, and the JATS and Crossref exports write it as `<suffix>`, which the JATS import reads
  back. JATS XML export also keeps every word of a name that ends in punctuation: "Ann B. C. Smith."
  used to come back as "Ann B Smith".
- Inverted names with a suffix ("King Jr., Martin", "King, Martin Luther, Jr.") now get the right
  surname and given names. The suffix stays out of both, and JATS and Crossref write it as
  `<suffix>`. Pasted into the name list, each stays one contributor.
- A Japanese or Chinese statement used an ASCII colon and space after each role or name next to its
  full-width semicolon. It now uses "：", and a French statement puts a non-breaking space before
  its colons and semicolons. The Review tab's button labels for screen readers also read correctly
  in every language.
- `credit-matrix ask --contributor` finds a name typed with decomposed accents, as macOS
  and some keyboards produce.
- Names with a middle dot ("ジョン・スミス", "Gal·la") or a zero-width joiner keep them when
  parsed, instead of having them dropped.
- The privacy text in the About panel said the site ran Cloudflare's analytics script. It doesn't:
  Cloudflare counts page requests on its own servers, and the Content Security Policy no longer
  allows an analytics script.
- A heatmap downloaded at a larger size with no roles yet places its "no roles" message in the
  right spot. Its offset did not grow with the figure.
- Link previews of the app describe the social card to screen readers (it had no alt text).
- `credit-matrix convert --to jats` takes `--yes-no` for rosters ticked in yes/no mode. The JATS file
  then leaves out `degree-contribution`, as the app's own XML export does, instead of marking every
  role "lead".
- `credit-matrix convert --to md` takes `--locale`, so the Markdown table names the roles in that
  language, as the app's Markdown export does. It used to print English whatever the locale.
- Accessibility fixes from the WCAG 2.2 self-assessment:
  - Placeholder text, text-field edges, empty grid cells and the reorder handle now have enough
    contrast in both themes, and the contributor name field shows a focus ring.
  - At 200% zoom on a laptop the header no longer runs off the screen and hides Import.
  - Undo after a bulk change stays 60 seconds, like every other Undo, instead of 8.
  - Focus no longer goes under the sticky bar on a phone, or under a status message.
  - A dialog closes only when you press and release on the backdrop, so a stray press keeps your
    typed text.
  - An ORCID iD, name or co-author name that is refused now says why, and the message stays
    until you change the field. Screen readers hear it, and also hear which file was loaded in
    Import.
  - Every popover panel has a name for screen readers.
  - Screen readers hear a removed contributor and a bulk change once, through the same live
    region as every other message. Before, the removal could go unheard and the bulk change was
    said twice. Each Undo button now says what it undoes.
  - After Undo, focus goes to the contributor who came back, or to the bulk-assign button, instead
    of the top of the page. The same happens when an Undo you are on runs out of time.
  - A grid change is read out once, without the statement's contributor and role counts after it.
  - Screen readers no longer read a contributor's initials before their name.
  - On the co-author page each role name is a heading, so a screen reader can jump from role to
    role. The role headings sit under a "Your roles" heading, so the switches and the ORCID sign-in
    after the list no longer read as part of the last role.
- A file or link that was still loading when you closed Import no longer lands in the draft
  afterwards.
- "How it works" did nothing outside the main page. It now takes you there and opens the welcome
  panel, and closing the panel puts focus on the main content.
- Reading a JATS XML file no longer takes punctuation in a given name for a middle name. A
  contributor exported as "Smith & Co Lee" came back with the middle name "&" instead of "Co", and
  with the wrong initials.
- CSV export keeps a leading apostrophe in a name that starts with a line break or spaces. It used
  to come back without the apostrophe.

### Security

- JATS XML import, in the app and the CLI, refuses a file that declares entities (`<!ENTITY`). The
  browser expanded them and the CLI did not, so one file could import different names in each, and
  a file with nested entities could freeze the browser tab for several seconds. JATS exports from
  this app and other tools do not declare entities.
- Updated build and test tools past published advisories: `fast-uri`, `undici` and, in the census,
  `filelock` and `setuptools`. They are development dependencies only. The app and the
  `credit-matrix` package do not ship them.
- Updated `qs`, a test-tool dependency, past three published advisories. It is a development
  dependency only.

## [0.8.1] - 2026-10-13

### Fixed

- `credit-matrix` with no command now prints a one-line error naming the commands and exits with
  2, like any other mistake in the command line. It used to print the help and exit with 0, so a
  script could not tell it from success.
- The package's README on npm now says to install it with `npm install credit-matrix`. It still
  described the package as not yet published.

## [0.8.0] - 2026-10-13

### Added

- A [Quarto extension](integrations/quarto/README.md) that writes a CRediT authorship statement
  from the author `roles` in a document's front matter, with Equal and Supporting levels.
- A [MyST plugin](integrations/myst/README.md) with a `{credit-statement}` directive that does the
  same from the authors in `myst.yml` or the page's front matter.
- The `credit-matrix` npm package: the statements, file formats, heatmap and ask links behind the
  app, for your own scripts and sites, in Node or the browser. ORCID and DOI lookups are under
  `credit-matrix/lookup`, the role translations under `credit-matrix/i18n`.
- A `credit-matrix` command line tool, from the same package: `statement` prints the CRediT
  statement for a JSON, CSV, JATS4R XML or name-list file, in any of the nine languages; `convert`
  turns one format into another; `ask` prints an ask link for one contributor.
- A `<credit-matrix>` web element that shows the statement and the heatmap for a JSON export on any
  page, without a framework, in any of the nine languages (`locale`, or the page's `lang`). It
  stays readable on dark pages and in narrow columns, and screen readers get the levels as a
  table. [docs/element.md](docs/element.md) has a copy-paste example.
- Import a [tenzing](https://github.com/marton-balazs-kovacs/tenzing) contributor spreadsheet.
  Save it as CSV or TSV first; Excel files are not read. Sheets saved with semicolons, as Excel
  does in Dutch, German or French, work too. Names, author order, ORCID iDs, roles,
  corresponding authors and acknowledgees (as non-authors) come across. tenzing records a role as
  done or not, so each ticked role imports at Lead.
- A JATS conformance suite in [`conformance/`](conformance/README.md): contributor lists with the
  JATS XML CRediT Matrix writes for each, all checked against the JATS 1.3 DTD and the JATS4R
  rules. Other tools that write CRediT roles into JATS can test themselves against it.
- An [accessibility statement](docs/accessibility.md), linked from the About panel: what the app
  aims for (WCAG 2.2 AA), how it is checked, what is known not to work yet, and how to report a
  problem.

### Changed

- Surname particles stay with the surname however the name is written: "Anne van der Berg",
  "Anne Van der Berg" and "van der Berg, Anne" all have surname "van der Berg", and JATS XML writes
  `<given-names>Anne</given-names>`. Particles are recognised in any case, and dos, das, do, los,
  las, degli, dei, dalla, dal, zu, zur, af, bin, ibn, el, al and van't are now among them. This
  applies to the `credit-matrix` package too.
- Initials skip surname particles: "Anne van der Berg" is AB (was AVB) and "Leonardo da Vinci" is
  LV. Contributors already in a draft keep their initials until the contributor list next changes.

### Fixed

- Offline use: the app now always saves its offline copy. A cut-off file link in the page could
  make that step fail, so the app would not load without a network.
- Drafts open in two tabs: a tab you opened earlier no longer saves its old copy of a draft over
  the edits you made to it in another tab, and a draft created in another tab shows in this tab's
  list straight away. A draft deleted in another tab stays here until you reload.
- Opening a share link or a co-author's reply no longer switches you to another tab's draft or
  drops changes that had not been saved yet.
- When the browser stops saving, a notice under the header now says so, and stays until saving
  works again. Before, only screen readers heard it. The notice says whether storage is full or the
  browser blocks it for this site. When a newer version has saved your drafts in another tab, its
  notice also stays until you reload, instead of disappearing behind the next message.
- With site data blocked in the browser, the app now works (without saving) instead of leaving
  every field read-only.
- Import: screen readers now read the DOI hint and any error with the field they belong to, a file
  dropped beside the drop zone no longer replaces the page, and the dialog names the file it read.
- CSV import: a quote inside a name (`Ann O"Brien`) is read as part of the name. It used to swallow
  the rest of the file into that one contributor. A quoted cell after a space (`Name, "Smith, Jane"`)
  is still read as one cell.
- Importing a name with a very long run of spaces no longer freezes the page.
- Pasted names separated by Word's Shift+Enter line breaks now become separate contributors, and
  control characters in a name become a space, so JATS XML and heatmap SVG exports stay valid XML.
- CSV and JATS XML import match column headers and role names whatever their case or dash, as
  tenzing import already did: `name`, `conceptualization` and `Writing - original draft` are no
  longer refused or dropped, and a `Non-author` Type cell is read as a non-author. Full-width
  hyphens and decomposed accents match too. A CSV score cell may also hold a level word (`Lead`,
  `Equal`, `Supporting`, `None`); it used to read as 0.
- JATS XML import: members of a group author (`<collab>`) import once each instead of twice, and
  line breaks or extra spaces inside a name are dropped.
- DOI lookup: a DOI copied from the address bar with `%3C`-style escapes is now found; it used to
  come back as not found. A bare DOI that contains `%` is looked up as typed.
- JSON import: a contributor whose stored first name, middle name or surname is empty or no longer
  matches the name gets initials from the name itself, instead of the whole name or stale letters.
- CSV and tenzing import skip a row with no usable name (empty, or no letters) and keep the other
  rows, as JATS XML import does. One bad row used to stop the whole import. A CSV without a Name
  column is still refused.
- Statements: a contributor name containing `{level}` or `{names}` is printed as written.
- Pressing Escape in a contributor's name field now discards what you typed, instead of saving it.
- Adding a contributor as a name and an ORCID iD together ("Jane Smith 0000-0002-1825-0097"),
  typed or in a pasted list, keeps the name you typed. It was replaced by the name ORCID has on
  record, or lost when the lookup failed.
- A contributor you rename while their ORCID name is still being looked up keeps your name, also
  while you are still typing it.
- A name typed next to an ORCID iD drops full-width punctuation around it ("王小明：…" keeps
  "王小明").
- Undoing the removal of the contributor marked *This is me* marks them as you again.
- Undoing a contributor's removal after the grid's Undo already brought them back no longer
  claims the draft is at its 200-contributor limit.
- Import: clicking *Import* twice on a pasted share link no longer opens the draft a second time.
- Team: removing a contributor during *Ask everyone* skips them and goes on to the next person,
  instead of stopping the sequence, and the sequence ends when nobody is left in it.
- Dragging in the custom heatmap color picker no longer redraws and saves the grid at every step,
  which made it stutter on large teams. The grid takes the color once you pick it, also when the
  popover closes first. Screen readers name the color input by its visible label, *Custom*.
- On phones, the *Contributor to assign* picker stays in view while you scroll the role list.
- Keyboard: an option group with nothing selected can be reached with Tab, and Alt+Left (browser
  Back) works while an option has focus.

## [0.7.0] - 2026-10-13

After updating, reload any other tab that still has CRediT Matrix open. A tab opened before the
update does not know the new storage version and can overwrite changes made in the updated one.

### Added

- `codemeta.json`, so software registries can read the project metadata. `pnpm version` keeps its
  version and release date in step, as it does for `CITATION.cff`.
- Every CI run checks the JATS4R XML export against the official JATS 1.3 DTD and the JATS4R
  Schematron rules (`pnpm validate:jats`).
- A page of its own for co-authors. Opening an ask link now shows one column, made for a phone.
  It has the 14 roles, each with a short description and None · Supporting · Equal · Lead buttons
  (None · Contributed when you work in Yes/No). Below them are switches for shared first authorship
  and corresponding author, and a *Send back* button that opens the phone's share sheet or copies
  the reply link. Co-authors can still correct their name and ORCID iD under *Your details*, and
  *Keep as an ordinary draft* still opens the full workspace. Ask links from older versions open in
  levels.
- A blank ask. A contributor's menu now offers *Ask … what they did*, which sends their row with
  nothing ticked, beside *Ask … to check your guess*, which sends your guess as before. The co-author
  sees which one they got.
- Importing a JSON file from a newer version of CRediT Matrix says so, instead of a validation error.
- If you send a co-author a new request while they still have the old one open, opening the new
  link replaces their earlier answers and says so, with Undo. Opening the older link again just
  goes back to their draft.
- The JSON export includes your co-authors' answers, and importing the file into the same draft
  brings them back. Versions before this one ignore them.
- *Move up* and *Move down* in each contributor's menu, so the author order can be changed without
  dragging.
- Skip links to the grid and to the statement.
- The **Review** tab lists where each co-author's answer differs from your draft, per person, in
  the grid's dots: "Software: You ●● Equal → Ben ●●● Lead". For each difference choose
  *Use Ben's*, *Keep yours* or *Ask Ben about this*, which copies a message about that role with a
  link to check your guess. *Use all of Ben's* takes his whole answer. Each choice moves on to the
  next difference and animates the grid cell as it changes. Every decided line keeps its own Undo,
  also after *Use all*, and undoing *Use Ben's* puts your own level back.
- Grid cells where a co-author answered differently get a corner mark, and a screen reader hears
  what they said ("Ben says Lead"). The mark has an outline that stands out on every level, in every
  heatmap colour and both themes. A count under each column header opens Review on that person.
- *This is me* in a contributor's menu marks your own row. You are left out of the Team tab, of
  asks, and of the answered count, and your column says "You". The JSON export remembers it, and
  importing the file back into the same draft marks you again.
- The Statement tab says when contributions still differ and that the statement uses your version,
  with a link to Review. Copying and exporting are never blocked.
- The JSON row of the Export data menu has an *Include co-author answers and ask history* checkbox,
  ticked by default.
- The privacy note in About says that co-author asks and answers stay in this browser, that the JSON
  export includes them unless you untick that box, and that sending a reply hands its link to the
  app you pick.

### Changed

- A co-author's reply no longer overwrites your row. Their name and iD are taken over. Their
  roles and markers are kept beside your row, and the status strip says how many differ ("Ben's
  answer arrived: 3 differences"), with Undo and a *Review* button. If the answer matches yours, it
  says that instead. Until you choose, the statement uses your row.
- A reply older than the one you already have is ignored, and opening the same reply twice changes
  nothing. Undo on a reply restores the name and iD and leaves any edits you made since then alone.
- A new workspace layout. The contribution grid is now the main canvas, with the contributor list
  as a slim rail on the left (it folds to initials) and a panel on the right with three tabs:
  - **Statement**: the statement and *Copy statement*, plus one *Export data* menu where each format
    has its own Copy and Download.
  - **Team**: who you have asked and when, who answered, how much is left to review, and when
    each answer was settled. A *Copy message* button per person copies a text ready for an email,
    with their ask link. *Ask everyone not yet asked* copies one message per person in turn.
  - **Review**: co-authors' answers beside your draft (see Added).
- A strip above the grid shows how many co-authors answered and how many answers differ, with a
  *Review* button. It also holds the Yes/No vs Levels switch, bulk assign, display options, and
  heatmap export (copy, SVG, PNG).
- Column headers show full names at an angle, with a mark under each for not asked, asked, open
  differences or settled.
  Past 20 contributors, or with *Use initials* on, they show initials.
- Selecting a role name opens its description. The separate info buttons are gone. From the grid,
  press the Left arrow on the first column to reach the role name.
- In dark mode the heatmap gets brighter from Supporting to Lead, as it gets darker in light mode.
  Downloaded heatmaps keep the light colors.
- *Import* and *Share* in the header are secondary buttons, and disabled buttons look disabled.
- The ask menu says in plain text what the link contains: the title, and that person's name and iD.
- An open tab no longer saves over drafts that a newer version saved in another tab. It reloads
  into the newer version, or says that its edits are not being saved when it cannot.
- Saved drafts move to a new storage version. Open asks are kept. An older version opened later
  starts empty and leaves the newer drafts in place. After updating, reload any other tab that still
  has CRediT Matrix open: a tab opened before the update has no such guard and can overwrite changes
  made in the updated version.

### Fixed

- The JATS4R XML export writes ORCID iDs as full `https://orcid.org/...` links, as JATS4R
  recommends. Importing accepts both the full link and the bare iD, so older files still load.
- The JATS4R XML export marks shared first authorship only when at least two authors share it. A
  single marked author made the file break the JATS4R rules. The mark still travels in JSON and CSV.
- Resetting a draft clears its open asks, and removing a contributor drops theirs (undo restores it).
- After *Reset* or *Delete all drafts*, Undo for a removed contributor or a bulk change no longer
  brings the cleared work back. A bulk change's Undo also no longer follows you to another draft.
- Keyboard and touch fixes: the grid's key hint (0–3 set a level) is always visible, cells announce
  their shortcuts, a focused cell no longer hides under the sticky headers, and small buttons in the
  contributor rows, status messages and heatmap controls have visible focus and 24px targets.
- The JATS4R XML export no longer claims "© 2019 JATS4R" and a CC BY licence for your paper. That
  block was sample text and is gone.
- The JATS4R XML export keeps contribution levels. Each role has lead, equal, or supporting as
  JATS 1.3 `degree-contribution`, and importing the file restores them. Files without it import
  every role as lead, as before.
  In Yes/No mode the export leaves `degree-contribution` out, rather than call every role lead:
  you never chose a level. Such a file imports every role as contributed.

### Removed

- `/health.json`. It only served the post-deploy smoke test, which is gone too.

## [0.6.0] - 2026-09-30

### Added

- DOIs that Crossref does not know, such as arXiv and Zenodo records, are looked up in DataCite.
- *Delete all drafts* in the drafts menu clears every draft from this browser.
- A draft open in two tabs stays in step: an edit in one shows up in the other, with a note.
- *About* says which lookups leave your browser. The ask link says it contains names and iDs.

### Changed

- The site is now plain static files. The server it ran on failed about once an hour and showed an
  error page for a minute or two.
- ORCID and DOI lookups go straight from your browser to ORCID, Crossref and DataCite.
- The app loads less code, and long contributor lists respond faster.
- After an update, an open tab reloads once instead of switching to English.
- `/health` is now `/health.json`.

### Removed

- The `/api/orcid` and `/api/doi` endpoints.

### Fixed

- A DOI lookup that finished after you closed the dialog could replace your contributors.
- Two quick ORCID lookups on one row could pair one person's name with another's iD.
- A contributor you edited while their ORCID lookup failed was deleted.
- Going back to an older version deleted drafts saved by the newer one.

## [0.5.0] - 2026-08-27

### Added

- Below `lg` the lockup opens a menu with the *How it works* and *About* links the header has no
  room for. *About* is reachable from the welcome card too.
- Attribution for the CC BY 4.0 work the app redistributes. The role translations and NISO's badge
  image now link to the licence deed, and the notice travels with the badge.
- A copyright and licence line in *About*.

### Changed

- *About* is one panel shared by the header link, the lockup menu, and the welcome card. Its
  acknowledgements and the NISO disclaimer are shorter.

### Removed

- The *Saved in this browser* line, which never changed. The drafts menu and the welcome card
  already say it, and a failed save announces itself.

### Fixed

- The matrix controls sit beside their heading from `xl` instead of wrapping below it: *Bulk assign*
  is the icon alone, the step headings are a size smaller, and the statement column gives back width
  its 75ch prose never used.
- The wordmark no longer wraps out of the fixed header. It appears only from `27rem`; below that the
  mark shows the brand alone, and the name is still announced.
- The header nav moved from `md` to `lg`, where it stopped overrunning the row.
- Links inside a sentence are underlined, not only recoloured.

## [0.4.0] - 2026-08-27

### Changed

- The sample opens in Levels: its graded scores are the point, and yes/no hid them.
- No page-width cap: the workflow row is content-sized and centered, so a large roster gives the
  matrix the whole screen and every visible column is one it does not scroll, while a small roster
  leaves symmetric gutters instead of stretched cells. The contributors and statement columns are
  clamped.
- Both output panes organize the same way: the mode control stays visible, and the display options
  (the statement's wording toggles; the heatmap's color, transpose, and initials, now on one line)
  live behind an icon-only gear that never wraps away from its mode control. The CRediT badge gets
  its own line under the export controls instead of dangling off their right edge.
- The Levels legend hint is shorter and capped to one line, so toggling modes no longer bounces the
  heatmap export buttons. Their visible "Heatmap" label folded into the group's accessible name,
  keeping the whole footer on one line.

### Removed

- The in-pane "Clear local draft" flow and the pane's stays-in-this-browser footer note. Deleting
  a paper is the Drafts menu's job, and that menu already says drafts stay in this browser, right
  where deleting them lives.

### Fixed

- On narrow screens in Levels, a role button's label no longer sits on the dynamic fill, where a
  mid-tone preset had no readable text color at all; a small swatch shows the color instead.

## [0.3.0] - 2026-08-27

### Added

- Offline support: a service worker caches the app's own files, so a draft survives a lost
  connection, and a web app manifest makes it installable. The ORCID and DOI lookups are the only
  paths that still need a network, and now say so.
- DOI import: paste a DOI to fill the contributor list, their ORCID iDs, and the work's title from
  the published record, through a new `/api/doi` proxy to Crossref. Roles stay empty, because
  published records do not include them.
- Drafts, one per paper. A picker in the header switches, renames, duplicates, and deletes them, up
  to fifty. They live in this browser, as everything else does.
- Collecting contributions from co-authors. A contributor's row menu copies a link addressed to
  that person, and an *Asked* chip tracks the open request. Opening the link locks the draft to
  the recipient's own row; a banner explains the lock, builds the reply link, and can release the
  draft into an ordinary one. The lock survives a refresh, and re-opening the same request resumes
  it instead of forking a duplicate.
- Replies merge on open. Clicking the returned link (or pasting it into Import) lands that one row
  on the paper it was asked about, confirmed by a visible banner with an Undo and an *Updated*
  mark on the row. On their own row the co-author is the authority: the name, iD, and author
  status they set on themselves ship back with their roles.
- A visible status strip for share and merge outcomes. These previously reached only screen
  readers, so a merge, a refusal, or a broken link looked like nothing happened.
- Shared first authorship and corresponding authors, which CRediT has no term for. They are noted
  under the statement and the Markdown table, added as columns in CSV, and written as JATS4R
  `equal-contrib` and `corresp` attributes.
- Rich-text copy: the statement now goes to the clipboard as HTML alongside plain text, so pasting
  into a word processor keeps the emphasis on each label. Editors that want plain text still get it.
- A unit test layer for the app itself (Vitest on jsdom), covering the store and the `src/lib`
  helpers. The domain package and the Playwright suite already had their own.
- Bulk assignment: set or clear every role for one contributor, or one role across every
  contributor, from a popover in the contribution step.
- Undo for a removed contributor, and an explicit "Clear local draft" action with a confirmation.
- Rate limiting and stricter input validation on the upstream proxies. Both share one Worker
  binding, `API_RATE_LIMITER`; without it they fail open, unthrottled, and say so once in the
  invocation log.
- End-to-end coverage of the critical workflows, and release verification in CI. The whole
  Playwright suite now runs on every pull request; it previously ran only the accessibility scans,
  so a regression in import, undo, ORCID lookup, persistence, or export could merge green.
- `PRODUCT.md` and `DESIGN.md`, documenting the product brief and the design system.
- Arrow-key navigation in the contribution grid: the matrix is one tab stop, and Arrow, Home, and
  End move between cells, so crossing it no longer takes a tab press per cell.

### Changed

- Share links hold everything in one compressed fragment: the roster with stable contributor
  ids, the draft title, and, on requests and replies, whom the link addresses and which draft
  it came from. A ten-author link is roughly 1.4 kB instead of 18 kB, which is the difference
  between a link that survives an email client and one that does not. **Links built by earlier
  versions no longer open**; they fail with a visible message and leave the open draft untouched.
- UI copy: device-neutral *Select* for grid interactions, *Non-author* for the non-author
  contributor type, one neutral copy-failure announcement, and a localizable detected-format
  label.
- The persisted draft is stored as a map of drafts rather than a single workspace.
- The desktop workspace fits one viewport: the page no longer scrolls, and each of the three panes
  scrolls its own content. Short, zoomed, and narrow windows keep ordinary document flow.
- First-run guidance is a modal over the workspace instead of a band above it, so dismissing it no
  longer reflows the page.
- Heatmap controls (color, transpose, initials) moved into a popover beside the grid.
- The Content-Security-Policy now restricts scripts, connections, and form submissions. It
  previously set only `base-uri`, `frame-ancestors`, and `object-src`, which left everything else
  unrestricted.
- The ORCID proxy checks its rate limit before reading the request body, and gives up on an
  unresponsive upstream after five seconds instead of holding the request open.

### Fixed

- A share link no longer overwrites the paper you are working on: a whole draft someone sent opens
  as a new draft beside your own, and a reply whose draft is not in this browser is refused with a
  message instead of merging into whichever paper happened to be open.
- The title and the add-contributor field are read-only until the persisted draft has been restored.
  The store rehydrates from a mount effect, so there was a window in which the interface was live
  but still empty, and anything typed into it was overwritten the moment the draft landed.
- Renaming a contributor no longer clears the authorship markers set on them. Every mutation
  rebuilds the contributor through `createAuthor`, and two rebuild sites were dropping the fields.
- An ORCID iD attached to a contributor gets its own line, instead of pushing the contributor row
  onto a second line.
- Responsive and accessibility fixes across the contributor row, grid, and export controls.
- Hardened contributor data handling in `core`, and the lookup and response boundaries of the
  ORCID proxy.
- A multi-word surname survives a JATS round trip. Exporting and re-importing "van der Berg, Anne"
  returned middle name "van" with surname "Berg", which also changed the generated initials.
- The check mark in an assigned grid cell picks its color by measured contrast, so it stays legible
  on light grid colors. On several palette choices it was previously white on a pale fill.
- Keyboard focus survives removing a contributor, clearing the draft, and removing an ORCID iD.
  Each of those unmounted the button being pressed, dropping focus to the top of the page.
- Screen readers announce the contributor list as a list, with a count and a position per row.
- The statement and export controls stay reachable on short desktop windows, at high zoom, and with
  a larger minimum font size, instead of being clipped with no way to scroll to them.
- A share link with an unusable contributor shows an error and keeps the current draft, rather
  than failing to render the page.
- Editing one contributor's name is no longer overwritten when another contributor's ORCID lookup
  finishes.
- Drafts saved before the 500-character name limit keep working; over-long names are trimmed on
  load instead of breaking every later edit.
- Pasting an ORCID iD with a bad check digit says so, instead of reporting it as a name with no
  letters. At the 200-contributor limit, adding one more explains the limit.
- Correcting an ORCID iD after a checksum error and clicking away now saves the correction.

## [0.2.0] - 2026-07-14

### Added

- Editable contribution grid: roles and contributors in one matrix, where a click
  assigns a role or cycles its level. It doubles as the live heatmap, and its
  transpose, full-name, and color controls apply to the SVG/PNG downloads too.
- Bulk contributor entry: paste an author list (commas, newlines, semicolons, or
  ORCID iDs) and each name gets a row. Inverted names (`Smith, J. A.`) stay whole.
- First-run welcome card, re-openable from the header, and numbered step headings.
- Contribution levels in by-role statements, annotating contributors the way
  by-author statements already annotated roles.
- A link to each role's full NISO definition in its info popover.

### Changed

- The workspace fits one desktop screen: contributors beside the grid, statement
  full-width below.
- Exported heatmaps drop the baked-in image title and fit their label bands to
  their content.
- The About popover shows the version and source link; the header nav is down
  to two items.
- Copying an export format confirms on its own button.

### Fixed

- Comma-separated lists are split per line rather than per comma, so a name with
  multiple initials or a compound given name survives a paste intact.
- An entry with no name in it no longer aborts the rest of a pasted list; it is
  skipped and reported.

### Removed

- `@nivo/heatmap`, and the per-author role checklist beside it. The grid is a
  plain table, so cells are keyboard-reachable rather than an `aria-hidden` SVG.

Persisted local drafts migrate automatically.

## [0.1.1] - 2026-07-06

### Added

- Accessibility pass over the UI: skip link, page heading and landmark regions,
  keyboard-operable segmented controls, keyboard drag-to-reorder, and a live
  region announcing copy, ORCID-lookup, and import status.
- axe-core accessibility scans of the main screens in the Playwright suite.
- `CITATION.cff`, a `CONTRIBUTING.md` guide, and the first architecture decision
  record (`docs/adr`).
- Zenodo archival with a citable DOI
  ([10.5281/zenodo.21213659](https://doi.org/10.5281/zenodo.21213659)).

### Fixed

- Domain-logic bugs in author parsing, export, and validation.
- Hardened client-side runtime paths.

### Changed

- Pinned `@types/node` to the Node 26 runtime and declared an `engines` field.
- Dropped unused dependencies, dead exports, and speculative code.

## [0.1.0] - 2026-06-29

### Added

- Initial release: client-side CRediT contribution-statement generator with a
  contribution heatmap, JATS4R XML / CSV / JSON / Markdown exports, ORCID lookup,
  share links, and a framework-agnostic `@credit-generator/core` domain package.

[Unreleased]: https://github.com/simonvanlierde/credit-matrix/compare/v0.13.0...HEAD
[0.13.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/simonvanlierde/credit-matrix/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/simonvanlierde/credit-matrix/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/simonvanlierde/credit-matrix/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/simonvanlierde/credit-matrix/releases/tag/v0.1.0
