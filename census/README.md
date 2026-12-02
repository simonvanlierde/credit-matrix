# CRediT census

How published papers use CRediT roles, read from open-access JATS XML (the article format of PubMed
Central and Europe PMC). It feeds the field norms and the "paste a statement" import in CRediT
Matrix, and a public dataset of per-author role facts.

A Python project, separate from the web app. You need [uv](https://docs.astral.sh/uv/) 0.13 or
newer (it fetches Python 3.14 itself) and outbound HTTPS. The examples run from `census/`. From the
repo root, write `uv run --project census census <command>`: data and snapshots are always read from
and written to `census/`.

The order of use is the one `uv run census --help` prints: `run` or `bulk`, then `fields`, then
`report`, `export`, `aggregate`, `norms`, `label` or `score`.

## Run it on a sample

```sh
cd census
uv run census run       # read the pinned sample from the PMC bucket into data/sample-2026-10.duckdb
uv run census fields    # add a research field per journal, from OpenAlex
uv run census report    # markup styles, adoption per year, roles by author position, fields
```

The sample is 720 articles; the first `run` downloads the bucket inventory (about 50 MB) and the
articles (about 20 MB, kept gzipped in `data/xml-cache/`), in under two minutes. A correct run
ends with `inventory 2026-10-12T01-00Z: 80 contrib_text, 49 jats4r, 375 none, 84 plos_uri, 132
statement_text`; the counts change when the parser does.

`run` and `snapshot` default to `--snapshot sample-2026-10`. Every other command defaults to
`--snapshot oa-2026-10`, so add `--snapshot sample-2026-10` to run `fields`, `report` or `export` on
the sample. All of them take `--db <path>` (default `data/<snapshot>.duckdb`).
`uv run census <command> --help` lists the rest.

### Every open-access article

This downloads 169 GB into `data/bulk/`. The first run takes about 2.5 hours, downloads included;
a re-parse from the downloaded files takes about 36 minutes with 16 processes.

```sh
uv run census bulk      # all of Europe PMC's open-access subset into data/oa-2026-10.duckdb
uv run census fields    # research field per journal; reads OpenAlex's public Parquet from S3, no login
uv run census export    # the public dataset; refuses an incomplete database or one without fields
uv run census report
```

`bulk` reads Europe PMC's bulk files (`ftp.ebi.ac.uk/pub/databases/pmc/oa/`, 1,308 files of
about 9,000 articles), 16 files at a time, each downloaded once and parsed as it streams in (about
480 articles a second a process). Unlike Europe PMC's REST API, the files keep the role markup.
`--limit 2` reads just two files to try it. `export` takes `--partial` to write an incomplete
database or one without fields.

`uv run census trim` copies the bulk files into `data/bulk-trim/` (about 28 GB), keeping only what the
parser reads: front matter, back matter without references, and the body sections the statement search
can pick. It keeps a copy only when it parses to the same rows as its original, and lists each copy in
`data/bulk-trim/trimmed.csv` with its original's size and sha256, so `census bulk --cache data/bulk-trim`
and `census release --cache data/bulk-trim` (with or without `--verify`) still check the pinned originals. It never writes to
`data/bulk/`. A rerun checks the requested snapshot's pins and rebuilds missing or damaged copies
from the pinned originals. If `census bulk` fills in a missing copy with the exact original, the cache
can hold both kinds of file. After a parser change, rerun `census trim`. It parses each copy again
beside its original and adds the parser to `trimmed.csv`. `census bulk` warns about copies the current
parser never matched. A parser that reads more of the body needs the originals, and Europe PMC keeps no old files.

### Interrupted or changed parser

- **Interrupted run:** repeat the same command without `--fresh`. Finished files are kept and the
  rest are read again.
- **Changed parser or schema:** a command that writes refuses the database and tells you to rerun
  with `--fresh`. That deletes the database and re-parses; downloaded files are reused (about 36
  minutes for the full dataset). Commands that only read (`report`, `export`, ...) warn instead.
- **Exit codes:** 1 for a mistake you can fix, or a pin that does not match. 2 for an unfinished
  run: it stopped, files are unfinished, or a file's sha256 differs from the one committed in
  `snapshots/<name>.files.csv`.

### What makes a run reproducible

- **The manifest:** `snapshots/<name>.csv` lists the PMCIDs. `census snapshot` draws a new one,
  stratified by publisher and year from Europe PMC's search, and never overwrites one that exists.
- **The inventory:** `run` reads each article's newest version as of one daily inventory of the
  [PMC Open Access Subset on AWS](https://pmc.ncbi.nlm.nih.gov/tools/pmcaws/). The date is pinned
  in `snapshots/<name>.inventory` and in the database. A pinned snapshot refuses any other date, so
  `--inventory latest` works only for a snapshot without that file, read into a new database (or
  with `--fresh`). Its first run that does not stop writes the file.
- **The parser:** the database records a hash of the parsing code (`roles.py`, `statement.py`,
  `jats.py` and `rows.py`, without comments and docstrings, so rewording them keeps the database
  valid) and a schema version derived from the table definitions. A run refuses a
  database built by other code; `--fresh` deletes it and re-parses from the cache.
- **The bulk listing:** the first `bulk` run writes the file list it reads (names and listed dates)
  to `snapshots/<name>.files.csv` and fills in each file's sha256 as it is read. A hash already
  committed is checked, never overwritten. Europe PMC replaces the files weekly and keeps no old
  versions, so the hashes are what pins the content.
- **The files:** a bucket article's sha256 is in `articles.xml_sha256`; a bulk article names its
  file in `articles.source_unit`. The OpenAlex snapshot date the fields came from is in `meta`.

Both commands work in units (a bulk file, or 200 manifest articles) and record each in the `units`
table. A rerun skips finished units and reads unfinished ones again, so an interrupted run picks up
where it stopped and failed downloads are retried. A run stops by itself when several units in a
row could not be downloaded.

## What it reads

Publishers mark roles up in four ways. The extractor takes the strongest one an article has:

| Style | Markup | Seen at |
| --- | --- | --- |
| `jats4r` | `<role vocab="credit" vocab-term-identifier="https://credit.niso.org/...">` | Frontiers since late 2025, MDPI |
| `plos_uri` | `<role content-type="http://credit.niso.org/...">` | PLOS, Frontiers |
| `contrib_text` | free text per author: `<role>` lists, or `<fn fn-type="con">` footnotes (linked to the author, or in author order) | older Frontiers, eLife |
| `statement_text` | one statement naming authors by initials or name | MDPI, Elsevier, Springer Nature, BMJ |

A role URL that is malformed ("contributor-roles/formal analysis/") is read from its term or text
and keeps its tagged style. Members of a consortium author are not counted as authors.

Statements are parsed by rules (`src/census/statement.py`). The parser splits a statement into
clauses and pairs authors with roles inside each, so a clause with no CRediT wording ("C.D. drew the
figures") cannot shift the rest. Initials are resolved against the author list, including
non-ASCII initials, initials without the name's accents ("A.A.-A." for Ángel Arias-Arias), particles
("F.d.S.N."), given names written as one word ("Q.M. Li" for Qinming Li), Frontiers' extra letters
("YiL") and Vancouver style ("Nam KC"). Initials that fit no author or several are listed in
`articles.unresolved`, never guessed. Only CRediT wording counts, and its verb form "reviewed and
edited", so prose such as "A.B. conceived the study" yields no roles, and a statement needs at least one term prose
rarely uses (conceptualization, data curation, original draft, ...). Writing wordings without a dash
count too: "writing, review, and editing" is review & editing, and original draft as well when the
statement names no one else for it; "writing" alone as a role in a CRediT list is original draft,
or review & editing when the statement also names an original draft.
"Under the supervision of
B.J." or an ICMJE list with "Supervision" stays `none`, its text kept. Text that Europe PMC's bulk files
store double-encoded ("â\x80\x94" for an em dash) is repaired before parsing.

The web app's paste-a-statement import runs a TypeScript port of `roles.py` and `statement.py`
(`src/core/statement.ts`). A test there runs it over `tests/corpus.jsonl` and requires the same
output as `expected` here, so a change to one parser needs the same change in the other.

## Who reads the roles

`assignments` holds the publisher's tags for tagged articles and the rule parser's reading for every
other article; `paired` holds the rule parser's reading of a tagged article's printed statement. The
census's figures take the roles from the source that suits each style, defined once in
`src/census/readers.py` as the temporary views `census_roles` and `census_articles` that `report`,
`export`, `aggregate` and `norms` read:

| Style | Roles come from | `reader` |
| --- | --- | --- |
| `jats4r`, `plos_uri`, with a printed statement | the rule parser on the printed statement (`paired`) | `text` |
| `jats4r`, `plos_uri`, without one, or where the parser finds fewer authors than the tags | the publisher's tags | `tags` |
| `contrib_text` | the rule parser (per-author text) | `rules` |
| `statement_text`, and `none` with a statement (narrative) | the encoder | `encoder` |
| `none` without a statement | no roles | null |

`census model apply --name RUN` replaces the table `encoder_assignments` with the Parquet parts of
`census model predict --name RUN --corpus` and records the run in `meta` as `encoder`. It checks
the parts against the run's checkpoint, tokenizer, settings and the database's statements and bylines. Until a run is applied, `statement_text`
falls back to the rules and a narrative statement has no roles. `census_articles` holds the
`articles` columns with `n_authors_with_roles` counted from `census_roles`, so the articles with roles
and the roles per author agree. The `articles.n_authors_with_roles` column and `assignments` keep the
first reading (tags or rules), which the tag agreement scores and the label scoring measure.

Tagged articles read the printed statement because the tags and the statement often disagree, and
readers see the statement. Among tagged articles whose statement the parser read, the two differ in
62% of `jats4r` articles (75% at MDPI, 15% at Frontiers) and 18% of `plos_uri` ones. A language
model compared both readings with the printed text on samples of these disagreements, shown as
unlabelled sides A and B: an earlier sample of 29, almost all MDPI, where A was always the tags (not
the 20 MDPI disagreements under Validation), and two of 30 drawn with seed 20261202, where the side
was random (sheets, key and verdicts in `data/labels/printed-reader/`):

| Sample | Tags right | Parser right | Parser, else tags when it finds fewer authors |
| --- | --- | --- | --- |
| `jats4r`, mostly MDPI (29, 1 unclear) | 2 | 20 | 22 |
| `jats4r`, other publishers (30) | 17 | 10 | 23 |
| `plos_uri` (30, 23 of them Frontiers) | 19 | 9 | 26 |

The parser's errors are almost all omissions. In the two samples of 30, where it found fewer
authors than the tags it was wrong in 33 of 34 articles. The tags' errors include roles on authors
the statement never names, validation tagged as visualization, and authors with the same surname
swapped. No publisher's sample
differed clearly enough for its own rule; at Oxford University Press (9 judged) the tags and the
chosen reading were right about equally often.

## Tables

- `articles`: one row per article: stratum, PMC version and the XML's sha256, article type, DOI,
  journal, ISSNs, publisher, year, licence, style, author names and ORCIDs (bare, in author
  order), author counts, the text the roles were read from, unresolved initials. Style is `error`
  when the XML does not parse and `missing` when the bucket has no XML for it.
- `assignments`: one row per author and role: PMCID, author position, role slug. Tags for tagged
  styles, the rule parser's pairs otherwise.
- `encoder_assignments` (after `census model apply`): the encoder's pairs for free-text statements;
  an article it found no role in has one row with a null position and role. Replacing an article
  drops its encoder rows if its statement, ordered byline or eligibility changed. The `encoder`
  metadata names the last applied run. Check `census_articles.reader` for current coverage.
- `openalex_assignments` (after `census openalex`): OpenAlex's CRediT roles for the articles fetched,
  mapped to author positions by byline order.
- `journals`, `journal_keys` and the `article_fields` view (after `fields`): the field holding the
  largest share of each journal's OpenAlex topic counts, matched by ISSN or by a title only one
  journal has. A journal whose top field holds under 45% (PLOS ONE, Scientific Reports) counts as
  multidisciplinary. OpenAlex has no free bulk route to topics per article, so fields are per
  journal.
- `paired`: for articles whose roles are tagged and that also print a statement, what the statement
  parser reads from it. The `paired_scores` view gives its agreement with the tags per publisher. It
  is not the parser's accuracy: where the two differ, either side can be wrong (see Who reads the
  roles).
- `units`: each bulk file or manifest chunk read, with its sha256, article count and whether it is
  finished.
- `meta`: the source, schema version, parser hash, the applied encoder run, inventory date, the OpenAlex snapshot date
  and code hash the fields came from, and the oldest fetch date, request count and SHA-256 of the
  cache read by the latest `census openalex` write.

The database is local working data with author names in it. `census export` writes the public
dataset to `data/export/<snapshot>/`:

- `articles.parquet` and `assignments.parquet`: role facts and bare ORCIDs, CC0. These hold no
  author names.
- `openalex_assignments.parquet`: OpenAlex's own CRediT roles (CC0) for the articles fetched with
  `census openalex`, by author position, counted only where OpenAlex's author count equals
  `n_authors`. `articles.parquet` has an `openalex_agrees` column: true when OpenAlex's pairs equal the
  census's, false when any differ, null when OpenAlex has no usable roles. The export skips older
  OpenAlex rows without cache fingerprints, and a full export refuses a database where every row
  lacks one. If the rows come from different caches, or none has a fingerprint, export asks you to
  rerun `census openalex --all` with the full cache. When the file contains rows, `meta.json`
  records the cache's oldest fetch date, request count and SHA-256 (`openalex_roles_*`).
- `articles.parquet` has a `reader` column (`text`, `tags`, `rules`, `encoder` or null) saying who read an
  article's roles.
- `statements.parquet`: the statement text (markup removed, per-author notes joined) of CC BY and CC0 articles only, each with its
  source licence and style. The text names authors as the source does.
- `meta.json`: dataset and file-schema versions, export date, code commit and hashes, whether the
  run was complete, counts, licences per file, and the pins from `meta`.
- `README.md`: a column table for each file, the licences, and how to ask for an ORCID's or a name's removal.

Bare ORCIDs and the author names in statement text are personal data under the GDPR; they are published for
research on contribution practices. Export refuses a database with unfinished units or no fields unless told it is partial,
and replaces the previous export only once the new one is written.

`census release` writes the same export as a [sourceledger](https://github.com/simonvanlierde/sourceledger)
release folder (`data/release/<snapshot>`): the export's files under `data/`, with `datapackage.json`
(with a title, description, homepage and the licences the files carry) and `SHA256SUMS`, plus `inputs.csv` (each Europe PMC bulk file's name, size and sha256, and the size and sha256 of
the `census trim` copy when the release read one) and
`attribution.md`. The bulk files stay in `--cache`, either `data/bulk` or its `census trim` copies in
`data/bulk-trim`. SourceLedger records the byte count and SHA-256 hash of each file it read in
`datapackage.json` and writes only the export files to the release. Keep the cache stable until the
release finishes. Statement text stays limited to CC BY and CC0 articles.

When the export contains OpenAlex roles, the release records `--openalex-cache` as an external input
too. Its SHA-256 must match the database. The default is `census/data/openalex-roles.jsonl`; retain
that cache for `census release --verify`. Pass `--openalex-cache` again if it moves.
The response cache is not shipped.

Install the release dependencies with `uv sync --group release`. Use a new `--out` for each release.
`--work` holds SourceLedger's log, receipts and export workspace. It accepts one release at a time.
If another release holds the workspace, rerun after it finishes or use a different `--work`.
Upload only `--out`. A killed run can leave a `.<snapshot>.part` folder next to the output or a
`build-*` folder in `--work`, which you can remove once the run has stopped.

`census release --verify` checks the shipped files and the bulk files in `--cache`. It exits 1 when
a file differs from its recorded checksum. It checks bulk files against the originals' hashes in
`inputs.csv`, so a release built from either cache verifies against the other.

`census aggregate` writes the counts the app's census page shows to `public/data/census.json` (about
10 KB, committed). Each year has a research-article total, the number with any census roles
(`with_roles`), and the number with tags or CRediT wording the rules link to an author (`explicit_credit`).
For a year where the encoder read all captured statements without distinctive CRediT terms,
`narrative_roles` counts how many of those articles had roles. The key is absent when the encoder
has not been applied or any of that year's captured prose has yet to be read. CRediT-worded statements with no rule match can still
contribute to `with_roles` through the encoder. Older JSON contains the explicit style counts, so the
dashboard can reconstruct explicit use. The narrative count requires the statements and encoder
results. The file also has roles per author, styles per year, fields and the 20 largest publishers
in the last full year, and the share of authors with roles holding each role by byline place. The file compares sources only when the OpenAlex cache
holds a response for every research article in the displayed years that has census roles and a
queryable DOI. Both lines use all research articles as the denominator. The second counts articles
with roles in both sources and matching author counts. Use `--openalex-cache` to read a different
local cache. Groups under 1,000 articles are left out, and the years start
at the first with 1,000 articles with explicit CRediT use. The last full year is the one before the newest year
with 1,000 articles. It is CC0, holds no names and no article rows, and records the snapshot,
dataset version, code commit, parser hash, encoder run and OpenAlex sources date. Like `export`,
it refuses an incomplete database unless given `--partial`.

### Statement licences

`LicenseRef-CC-BY-CC0-as-published` describes the licences of the rows in `statements.parquet`.
Each row retains its source licence: CC BY (all versions and ports, as published) or CC0.
Read the row's `license` column for its terms and cite its article by PMCID.
The collection does not replace those terms with a single licence.

## Field norms for the app

`census norms` writes `src/data/field-norms.json`, which the app's Published practice tab reads.
For each field and author position (single author, first, middle, last) it holds the share of
authors given each role, with the article and author counts behind it. It counts research
articles with roles and a field, and only authors with at least one role, so an author whose
initials the parser could not resolve does not count as holding none. Fields with fewer than 1,000
such articles are left out (`--min-articles`), and a position with fewer than 50 authors in a field gets no shares. The file
names the snapshot, dataset version, code commit and the date of the newest bulk file. With
`--labelled` it also holds the share of a hand check's articles the census reads exactly right,
weighted by the key beside the label file, and how many articles it has (see Human check). Without
it the app shows no accuracy note. It holds no names and no per-article rows. Rerun it after
`fields` and commit the file:

```sh
uv run census norms --labelled data/labels/oa-2026-11-human-a.csv
```

With a human check, the norms JSON records the applied encoder as `checked_encoder`. When the
label file and weighting key match the November Part A sample, `checked_sample` identifies that
sample so the app can report its scope.

## Measuring accuracy

`census report` includes the rule parser's agreement with publisher tags (`paired_scores`). To
measure accuracy, hand labels:

```sh
uv run census label --per-style 50   # blind sample to data/labels/<snapshot>.csv
# fill the gold column, e.g. "1: conceptualization, software; 2: writing - review & editing; all: validation"
uv run census score data/labels/sample-2026-10.csv
```

`label` samples articles whose roles were read from free text and leaves the parser's output out of
the file, so a label is not anchored to its guess. It also leaves out the style (the parser's verdict
on the text) and shuffles the rows. `score` prints precision, recall and F1 over
(author, role) pairs, and the share of articles exactly right with a 95% interval, per style. It
takes the style from the database, not the CSV.

OpenAlex publishes per-author CRediT roles (CC0). To score them beside the census:

```sh
uv run census openalex   # the gold sets' articles; --all for every article with census roles and a DOI
uv run census score data/labels/gold500b-gold.jsonl data/labels/test200b-gold.jsonl
```

`openalex` asks the works API for 50 DOIs a request, one request a second, and appends what it needs
of each answer (per work: the DOI, the author count and the (position, role) pairs) to
`data/openalex-roles.jsonl`, so a rerun sends only the DOIs not yet asked. That is about 400 bytes a
DOI on the gold sets, where most works have roles. On HTTP 429 it waits for Retry-After (60 s,
doubling, when the header is missing) up to 5 times in a row, then stops with exit code 2; so does
any other refusal, such as 401 for a bad key, and a database another process holds. Rerun to resume;
for `--all`, `while uv run census openalex --all; [ $? -eq 2 ]; do sleep 3600; done` reruns an hour
after each exit 2 and ends on success or any other error. A DOI the filter refuses (400 or 414) is
asked alone and, if still refused, recorded as not in OpenAlex. OpenAlex may answer a DOI with
another version's work (`.1` with `.2`); when that work is the only one with the same base, its
roles count, on purpose. `--all` asks about 2.4 million DOIs in about 47,000 requests: at least 13
hours at one request a second, and a cache of up to about 1 GB. A request costs $0.0001 of
OpenAlex's daily budget: $0.10 (1,000 requests) without a key, shared by everyone on the IP, or $1
(10,000) with a free key. So `--all` needs `OPENALEX_API_KEY` and, on the free key, about five days
of reruns; a 429 that says the budget is spent stops the run at once and says when it resets. It
sends only DOIs, with no email. It needs no `--fresh`: like `model apply`, it writes only
`openalex_assignments` and the `openalex_roles_*` keys in `meta`. New rows keep OpenAlex's author
count and the cache SHA-256. A label run checks the author count against its label sheet.
`--all` refreshes the set of rows eligible for export from one cache. The comparison table keeps
rows from earlier label runs for `score`.

Given definition-B gold files (JSON Lines of `pmcid` and `label`, see Checked labels), `score` prints
pair precision, recall and F1 for OpenAlex, the rule parser (`assignments`) and the census as
published (`census_roles`), on all articles and on those where OpenAlex has roles, each set and
pooled. Each system's F1 minus OpenAlex's comes with a 95% interval from 1,000 paired resamples of
the articles. `--predictions` adds a model's file; for a set not in the database (`ood200b`) it and OpenAlex are
the only systems, and the other sets keep theirs. Pooled with such a set, the pooled table has only
OpenAlex and `--predictions` too. The reference is model-made, so these figures are
agreement with it, not accuracy. On the 66 test200b articles where OpenAlex has roles, F1 is 0.932
for OpenAlex, 0.943 for the rules and 0.991 for the census as published (+0.059, +0.025 to +0.114).
gold500b chose the census's encoder, so its rows flatter the census. OpenAlex has roles for 31% of
the 700 gold500b and test200b articles and almost none of the narrative ones.

### Human check

`oa-2026-11-human` is 150 articles that a person labelled blind, by the definition-B rules, from
the statement each article prints. An agent proposed each label and the person confirmed or
corrected it, so the labels share the agent's reading where the person agreed. The draw and the
steps are in `data/labels/oa-2026-11-human-README.md`.

Part A is 20 articles per style from 2022 to 2026 with a DOI and captured contribution text.
The draw excludes articles already in label sets and excludes encoder training articles from the
`statement_text` and `none` styles.
Exact is the share of articles with every (author, role) pair right. The census columns are the
census as it reads now (tagged articles from their printed text, see Who reads the roles), with the
encoder the check was drawn with (`ettin-68m-both-s1`):

| Style | Census exact | Census F1 | Rules exact | OpenAlex exact | OpenAlex F1 |
| --- | --- | --- | --- | --- | --- |
| `jats4r` | 1.00 | 1.000 | 1.00 | 0.60 | 0.922 |
| `plos_uri` | 0.95 | 0.993 | 0.80 | 0.90 | 0.990 |
| `contrib_text` | 0.85 | 0.994 | 0.85 | 0.20 | 0.517 |
| `statement_text` | 0.85 | 0.989 | 0.45 | 0.45 | 0.673 |
| `none` | 0.80 | 0.983 | 0.05 | 0.10 | 0.026 |
| Weighted by pool | 0.89 | | 0.56 | 0.48 | |

Each style has only 20 articles, so an exact of 0.80 has a 95% interval of about 0.58 to 0.92.

When the check was drawn, the census read the role tags for `jats4r` and `plos_uri`: exact 0.60
and 0.90 (F1 0.922 and 0.990), 0.79 weighted. In 8 of the 20 `jats4r` articles the publisher's
tags disagree with the printed statement, which is what the labels follow, so the census missed
there and the rules did not. OpenAlex reads the same tags and has the same misses. On the 20 MDPI
disagreements under Validation, a language model judged the tags wrong in 18. Reading the printed
text and keeping the tags where the parser finds fewer authors gets `plos_uri` one article more
than either source alone.

With the encoder applied to `oa-2026-10.duckdb` now (`ettin-68m-onepass-b8-s2`), `statement_text`
scores 0.80 and `none` 0.70, so the weighted exact is 0.845. That is the figure
`census norms --labelled` writes for the app, since the app's shares come from that database.

OpenAlex never added a pair the labels lack on free text. It misses statements instead: it has no
roles for 18 of the 20 `none` articles and 10 of the 20 `statement_text` ones, and 8 `contrib_text`
articles are not in OpenAlex at all.

Part B is 50 gold500b and test200b articles where OpenAlex and the census disagree, so it shows
what goes wrong rather than how often. The census is exactly right on 33, the rules on 15 and
OpenAlex on 1.

The census as drawn (reading tags) missed 37 articles across both parts; reading the printed text
removes the 9 tag misses:

| Cause | Articles |
| --- | --- |
| Writing wording the rules do not map, such as bare "writing", "writing review editing" without commas, or "interpretation of data" | 16 |
| The publisher's tags disagree with the printed statement | 9 |
| Initials that fit several authors, initials in the wrong order, or a blank byline | 5 |
| Prose read another way, such as "implementation of the study protocol" as methodology | 5 |
| One role missed in a long list | 2 |

Most of the 16 wording misses come from rules the labeller set for this check. One example is the
first author getting original draft when a statement names "Writing, Review, and Editing". A
stricter reading would score the census higher.

## Validation

The tag agreement scores cover only publishers with 1,000 or more tagged articles that also print a
statement (MDPI, Frontiers, OUP, SAGE, The Royal Society, AAAS and Pensoft). `census label --set`
(seed 20261013) writes the hand-label set for the rest. `--sizes 700 150 150` draws a larger set
with that many `statement_text`, `contrib_text` and `none` rows; the default is 100, 30 and 30.
`--exclude <csv>...` leaves out articles earlier label files hold, so a second set with another
seed adds new ones; its weights then stand for the articles left:

- `data/labels/oa-2026-10-set.csv`, 160 articles for the labeller: `pmcid`, `overlap`, `authors`,
  `text` and `gold`, shuffled, blind like the `label` sample. Each article's stratum and weight are
  in `data/labels/oa-2026-10-set-key.csv`, which the labeller does not open: a stratum or weight
  would give away the style. Within each style, publishers get rows by the square root of their
  article count; publishers under 0.5% of a style share an "(other)" stratum.
  - 100 `statement_text` articles (about 707,000 in the pool). Springer Nature gets 27 rows over
    its BMC (11), Nature Publishing Group (11) and Springer (5) strata; Elsevier and articles with
    no publisher get 12 each, "(other)" 11, Wiley 10 and Wolters Kluwer 7, then 2 to 4 each for
    RSC, ACS, ASBMB, BMJ, KeAi, Taylor & Francis and the Company of Biologists.
  - 30 `contrib_text` articles (about 22,400 in the pool, two thirds of them eLife). eLife gets 7
    rows; 13 of the other 23 go to Brazilian society journals, one each.
  - 30 `none` articles from every publisher: a contributions text was found but no CRediT roles
    were read from it. A gold label other than `none` is a missed statement. Only 255,341 of the
    6.1 million `none` articles keep such a text; misses in the other 5.9 million are not measured.
  - A key file's `weight` is a stratum's article count over its rows. Square-root allocation draws
    small publishers more often than their size, so `score` counts each row by its weight; the
    article counts it prints are unweighted. `score` reads `<labels>-key.csv` beside the labels, or
    the file given with `--key`; without one, every row weighs 1 under the database's publisher.
  - 25 rows marked `overlap` for a second labeller. Copy the blank file before anyone labels it;
    the second labeller fills only the overlap rows of the copy, and
    `census score <first.csv> --second <copy.csv>` prints their agreement on those rows.
- `data/labels/oa-2026-10-set-disagreements.csv`: 20 MDPI articles where the parser and the tags
  disagree, with both shown, drawn with their own seed so the label set can change without changing
  them. Fill `wrong` with `tag`, `parser`, `both` or `neither`, and `notes`; `census score` on that
  file counts the answers. The tags were often the wrong ones, so tag agreement is not the parser's
  accuracy.

Two language-model runs labelled the set, and a third settled where they differed
(`oa-2026-10-set-opus-adj-defb.csv`; `oa-2026-10-set.csv` is the blank sheet, which scores as empty
tables). The rule parser on those labels
(`census score data/labels/oa-2026-10-set-opus-adj-defb.csv --key data/labels/oa-2026-10-set-key.csv`):

| Style | Articles | Precision | Recall | F1 | Exact (95% interval) |
| --- | --- | --- | --- | --- | --- |
| `statement_text` | 100 | 0.971 | 0.898 | 0.933 | 0.652 (0.547 to 0.745) |
| `contrib_text` | 30 | 0.998 | 0.995 | 0.997 | 0.938 (0.699 to 0.990) |
| `none` | 30 | - | 0.0 | 0.0 | 0.868 (0.686 to 0.952) |

For `none`, exact is the share of articles the labels also give no roles; the recall of 0.0 means the
parser found none of the roles in the rest. These are pooled, weighted figures per style. `score` also prints a table per style and publisher,
but with 1 to 12 rows per stratum it is for spotting failure patterns, not for accuracy per
publisher. A third table goes per style and role, counting for each role only the articles where it
was predicted or labelled. It shows which roles the parser or a model gets wrong: on `oa-2026-10`,
visualization and writing – review & editing. On the 25 overlap rows the two labelling runs agree
at F1 0.993, with 22 of 25 articles exactly the same (`--second`, run B against run A). On the 20
MDPI disagreements, a language model judged the tag wrong in 18 and both wrong in 2
(`oa-2026-10-set-disagreements-opus.csv`); it found the parser alone wrong in none.

### Checked labels

`gold500b` is 500 articles from `set2000`. Three runs of a large language model labelled them under definition B, with an
adjudication where they differed: 261 are `credit` (statements that mostly use CRediT role names)
and 239 `narrative`. To check the labels, 40 rows were drawn (20 per stratum, seed 20261117). An
agent read all 40 and passed 36 as clearly right. A person ruled on the other 4, all `narrative`
and all wrong as labelled by a few pairs each. So `credit` is 20 of 20 exact and `narrative` 16 of
20.

Pair-level scores, general view (any wording that names a role). The rule parser is the one the
census ran (parser hash `0246f5bf4117`, before the parser fixes in #357 and #358, which change about
1% of statements). The encoder is `ettin-68m-mixnarr7k`, seed 1:

| Label | Parser P | Parser R | Parser F1 | Encoder P | Encoder R | Encoder F1 |
| --- | --- | --- | --- | --- | --- | --- |
| `credit` | 0.988 | 0.832 | 0.903 | 0.953 | 0.984 | 0.968 |
| `narrative` | 0.866 | 0.036 | 0.069 | 0.879 | 0.958 | 0.917 |
| `credit`, strict view (CRediT terms only) | 0.964 | 0.934 | 0.949 | 0.836 | 0.993 | 0.908 |

Over five encoder seeds, `narrative` F1 is 0.917 to 0.923 and `credit` 0.968 to 0.972.

On statements that use CRediT wording, the parser is precise but misses about a sixth of the pairs,
so the census role counts are low by about that much. It reads no roles from prose. The census page
quotes the 261, 0.832 and 0.988 above.

## Training a statement parser

Articles with tagged roles that also print a statement are free training pairs: the statement is the
input, the tags are the answer.

```sh
uv run census model split     # pin the held-out 5% in data/model/<snapshot>/split.csv; prints its sha256
uv run census model dataset   # train.jsonl and held_out.jsonl: statement, authors, gold pairs, licence
uv run census model score     # the rule parser on the held-out set, per style and publisher
uv run census model score preds.jsonl           # other predictions on the articles they cover
uv run census model score preds.jsonl --rules   # the rule parser on those same articles
uv run census model zero-shot --model Qwen/Qwen3.5-9B --limit 200   # an open model, zero-shot
uv run census model zero-shot --model Qwen/Qwen3.5-9B --labels data/labels/oa-2026-10-set.csv
uv run census score data/labels/oa-2026-10-set.csv --predictions preds.jsonl   # against the hand labels
```

The split holds out every twentieth group of identical statements, in publisher and year order, so
each publisher and year gets its share and no statement text sits on both sides. A pinned split is
never redrawn. The `oa-2026-10` split has sha256
`fe3b1264b06d3fe98a9373cda8f9f46408f98b2ac4cf462f458f16f37683e43a`. Only rows with `publishable`
true (CC BY or CC0) may be shared; the files name authors and stay in `data/`. Predictions are
JSONL lines `{"pmcid": ..., "pairs": [[position, slug], ...]}`. Both scorers count them the way
`census score` counts the parser: precision, recall and F1 over (author, role) pairs pooled across
articles (F1 is twice the right pairs over twice the right pairs plus the wrong and missed ones), the share
of articles exactly right with a 95% interval, and `-` for a rate with nothing to count. An article without a prediction predicts nothing. `model score` weighs every
held-out article 1; `census score --predictions` uses the label set's key-file weights.

`zero-shot` asks any chat-completions server (`--base-url`, default `http://localhost:8000/v1`) for
JSON that fits a schema, 32 requests at a time (`--workers`) so the server can batch them. It writes
to `data/model/<snapshot>/predictions/`, one file per model and set, and skips articles already
there, so a stopped run resumes; a line it left half written, and a reply with no answer in it, are
asked again. On one 24 GB GPU, vLLM serves Qwen3.5-9B quantized to FP8 when
loading (the first start downloads about 19 GB to the Hugging Face cache):

```sh
docker run -d --name vllm-census --gpus all --ipc=host -p 127.0.0.1:8000:8000 \
  -v ~/.cache/huggingface:/root/.cache/huggingface \
  vllm/vllm-openai:v0.31.0 Qwen/Qwen3.5-9B \
  --quantization fp8 --max-model-len 8192 --gpu-memory-utilization 0.90 \
  --limit-mm-per-prompt '{"image": 0, "video": 0}'
```

The requests turn the model's reasoning block off (`chat_template_kwargs`, a vLLM extension).

### A fine-tuned encoder

The smallest model to compare: an encoder (ModernBERT-base, 150M parameters, by default) fine-tuned on
the training pairs. Its packages are in the optional `train` group, so the base install stays light:

```sh
uv sync --group train
uv run census model train --name my-run   # a run in data/model/<snapshot>/runs/<name>/
uv run census model predict --name my-run  # held-out predictions, scored like zero-shot's
uv run census model score data/model/oa-2026-10/predictions/encoder-my-run-held_out.jsonl
```

CI installs neither the `train` nor the `browser` group, so it skips the end-to-end
train, predict and export test and the check of the browser build against torch. Run both locally with
`uv run --group train --group browser pytest tests/test_onepass.py`. CI also runs `ty check`
without those groups, so with them installed ty checks types CI never sees. To check as CI does,
sync as CI does first: `uv sync --locked --group tracking`, then `uv run --no-sync ty check`.

Each example is one article: a marker token before each author's name, initials ("N.-G.R.", "NGR",
"Ryu NG") and place in the byline, then the statement. The model reads the whole byline with the
statement, and answers yes or no for each of the 14 roles at each marker, so its answers are the
(author, role) pairs the scorers count. A byline too long for `--max-length` is read in chunks that
each repeat the statement (`onepass.chunks`). Training draws 120,000
articles from `train.jsonl`, each publisher and style in proportion to the square root of its size
(MDPI and Frontiers still lead; the small publishers, whose layouts differ, get more than their raw
share). One statement group in 50 is kept out of training as a dev set, 2,000 articles of it; after
each epoch the run scores dev at thresholds 0.3 to 0.7 and keeps the best epoch's model and
threshold. The held-out set is never looked at while training. Statements longer than `--max-length`
(512 by default) are cut, and the run counts how many. Every setting is in `onepass.Config` and the run's
`config.json`; `metrics.jsonl` has the loss and the dev scores per epoch. `--train-articles`,
`--epochs`, `--batch-size`, `--learning-rate` and `--device cpu` change a run; on CPU, a run of 100
articles takes about 15 minutes.

`train` and `predict` each record an MLflow run in the experiment `census-<snapshot>`, in the SQLite
store `data/mlflow.db` (set `MLFLOW_TRACKING_URI` to use another). A run holds the git commit and
whether `census/` had uncommitted changes, the hash of `uv.lock`, the container image digest (from
`CENSUS_IMAGE_DIGEST`, when set), the config and seed, the base model's repo, revision and weights hash,
each dataset file as a run input with its SHA-256, the split rule, the dev F1 after each epoch, the best
epoch's scores, the hash of the trained weights, and the energy. Weights are not stored in MLflow; they
stay in the run directory.

Energy comes from CodeCarbon in offline mode (country NLD, Our World in Data
grid average, power sampled every second): kWh for the CPU, GPU and memory as metrics, and tags that say
how each was got. The CPU is `rapl` when the host lets CodeCarbon read `/sys/class/powercap`, else an
`estimate` from the chip's TDP; the GPU is `nvml`; memory is always an `estimate`. Without CodeCarbon the
run is tagged `energy_tracked=False`.

Without MLflow the command still runs and says tracking was skipped. MLflow is in the `train` group;
`uv sync --group tracking` installs it without the training stack. Failed runs keep their energy
figures when CodeCarbon can measure them. Tracking errors from an installed MLflow store stop the
command. To browse the runs:

```sh
uvx --python 3.14 --from 'mlflow==3.18.0' mlflow ui --backend-store-uri sqlite:///data/mlflow.db --host 127.0.0.1
```

The UI listens on 127.0.0.1:5000 only. Without `--python 3.14`, uvx picks the newest Python, where pyarrow
has no wheel yet. Keep the version equal to `mlflow-skinny` in `uv.lock`: a newer UI migrates the store,
and the locked client then refuses it. Runs made before tracking existed come in with
`uv run --group tracking census model backfill`, which reads every directory in
`data/model/<snapshot>/runs/` (config as params, the manifest line of `metrics.jsonl` as `manifest.*`
tags, the dev F1 per epoch, and the best epoch's scores as `best_*` metrics). A run is tagged
`run_dir`, so a rerun adds only new directories. Back up first: `cp data/mlflow.db data/mlflow.db.bak`.
To undo a backfill, restore the copy. Runs that logged fewer epochs than `config.epochs` are tagged
`finished=False`. Dev sets differ between runs (the open-licence runs have 299 articles), so when
comparing `best_f1` check `manifest.dev_articles`.

To compare dev F1 across configs, open the experiment `census-oa-2026-10`, tick all runs, press Compare, and
pick the parallel-coordinates or scatter plot with `config.model`, `config.learning_rate`,
`config.epochs` or `config.batch_size` against the metric `best_f1`. Or sort the run table by `best_f1`.

On `oa-2026-10`, the first run (814,249 examples, 2 epochs at batch 32, learning rate 5e-5) took 84
minutes on one 24 GB GPU and used 12.7 GB of its memory; predicting the held-out set took under 4
minutes. The first epoch scored best on dev (F1 0.903 at threshold 0.4); the second added nothing.
1,176 training and 203 held-out statements were cut at 512 tokens. On the 27,874 held-out
articles:

| | precision | recall | F1 | exact |
| --- | --- | --- | --- | --- |
| rule parser | 0.878 | 0.875 | 0.877 | 0.488 |
| Qwen3.5-9B, zero-shot | 0.854 | 0.871 | 0.862 | 0.425 |
| ModernBERT-base, fine-tuned | 0.874 | 0.927 | **0.899** | **0.539** |

The encoder gains on recall and holds the rule parser's precision. By publisher, F1 is 0.826 on MDPI
(rules 0.798, zero-shot 0.761), 0.992 on Frontiers (0.980, 0.986) and 0.947 on Oxford University
Press (0.776, 0.938). MDPI stays lowest for every method. Part of the reason: its tags can name
roles its statement does not give (PMC10000114 tags an author with investigation and resources
that the statement never mentions), which no reader of the statement can recover.

The 203 held-out articles whose statements were cut score far lower: F1 0.850 and exact 0.049,
against 0.901 and 0.543 for the other 27,671. The cut stays at 512 tokens because the run above
was trained with it. ModernBERT reads up to 8,192 tokens, so a longer limit is an option for a
later run.

On the label set (160 articles labelled by two language-model runs, with a third settling
disagreements and a person checking 20 rows; scored on `oa-2026-10-set-opus-adj-defb.csv`), counting
a statement that names no CRediT roles as giving none, F1 by style is:

| | statement_text | contrib_text | articles without roles, exact |
| --- | --- | --- | --- |
| rule parser | 0.932 | 0.997 | 0.868 |
| encoder | **0.949** | 0.885 | 0.000 |

The encoder reads roles out of narrative statements ("designed the study") that are not CRediT
wording, which the rule parser reads as none. The census therefore uses the encoder for free-text
statements and the rules only for `contrib_text` (see "Who reads the roles"). On 200 untouched test
articles the shipped encoder (`ettin-68m-onepass-b8-s2`) scores pair F1 0.964 on narrative
statements and 0.971 on CRediT-worded ones, against 0.000 and 0.860 for the stored rule parser
(recall 0.77 against 0.97).

#### Every free-text statement

```sh
uv run census model predict --name ettin-68m-onepass-b8-s2 --corpus  # Parquet parts in predictions/encoder-<name>-corpus/
uv run census model compare --name ettin-68m-onepass-b8-s2           # the rule parser against the encoder
uv run census model apply --name ettin-68m-onepass-b8-s2             # make the encoder the reader of free text
```

`--corpus` runs the encoder on every article whose statement is free text (styles `statement_text`
and `contrib_text`, and narrative statements, stored as style `none` with a statement), 20,000
articles to a Parquet part (`--chunk` changes that). Each part is
put into place only once it is complete, so a stopped run can reuse parts whose inputs still match.
Resume with the same `--chunk`, `--device`, model run and database. Each part records inference settings
and hashes of the model, statements and ordered bylines. `apply` and `compare` check those hashes
against the run directory and the current database, and require matching inference settings in every part.
Move incompatible or surplus parts aside before rerunning prediction. `--limit 1000` reads only the first
1,000 articles into its own directory.

`truncated` is true on a prediction when the encoder cut the statement to fit. JSONL prediction
records and corpus parts keep it even when the encoder found no roles. `apply` preserves it in
`encoder_assignments`. Use the flag to identify partial reads when auditing missed roles.

`apply` loads the run into the database (see "Who reads the roles"). `compare` prints three tables and writes them to `predictions/encoder-<name>-corpus-comparison.json`:
research articles with roles per year, the share of authors holding each role by byline position,
and per publisher how far the rule parser and the encoder agree. On `oa-2026-10` Ettin-68M read
all 1,297,504 CRediT-worded free-text articles in 65 parts, in 81 minutes on one RTX 4090. Over all of them the
two readers agree at pair F1 0.881, and give exactly the same pairs for 54.4% of articles; on MDPI
(485,266 articles) at 0.946. ModernBERT-base against the previous parser version agreed at 0.885,
54.9% and 0.947.

#### In the browser

The browser model is Ettin-68M, which scores the same as ModernBERT-base at under half the
download. The shipped run is `ettin-68m-onepass-b8-s2`, which [`model.json`](model.json) names. It
reads every author of a statement in one pass, and its model card is [`MODEL_CARD.md`](MODEL_CARD.md).

A run puts a marker token before each author and reads the whole byline with the statement, up to
1,024 tokens. A longer byline is read in chunks that each repeat the statement. `--init` starts it from
an earlier run's checkpoint, here `ettin-68m-both-s1` (a per-author model, which this code no longer
trains), trained on definition-B labels:

```sh
uv sync --group train --group browser
uv run census model train --name ettin-68m-onepass-b8-s2 --dataset dataset-both \
  --init ettin-68m-both-s1 --max-length 1024 --batch-size 8 --train-articles 166567 \
  --open-licence-only --seed 2 --model jhu-clsp/ettin-encoder-68m \
  --revision ac19ae4bc51093b31c475665ac872a936d056cc2
uv run census model browser --name ettin-68m-onepass-b8-s2
uv run census model fixtures --name ettin-68m-onepass-b8-s2
node ../scripts/reader-parity-fixture.mjs data/model/oa-2026-10/browser/ettin-68m-onepass-b8-s2
```

`browser` exports the run's best checkpoint to ONNX in `data/model/<snapshot>/browser/<name>/onnx/`.
It writes fp32 and w8 copies. w8 stores the weights in 8 bits and keeps the activations in fp32. An
int8 copy sets one activation scale per call, which holds every author, and loses pairs: on gold500b
it gave the PyTorch model's pairs on 79.7% of CRediT articles, against w8's 96.6%, so there is none.
w8 is the copy the app loads. `fixtures`
writes `parity.json` beside the export: the inputs and outputs of `onepass.PARITY_CASES`, read with
w8 in onnxruntime. `scripts/reader-parity-fixture.mjs` cuts it, with the part of the tokenizer the
cases use, into `src/lib/__fixtures__/reader-parity.json`. The app's tests check its tokenizer, its
chunks and its decoding against that file, and the file's sha256 pins against `model.json`. So after
a new run is published, regenerate the fixture. Then publish it as described in "Publishing the
model".

`browser` then scores each copy on 2,000 held-out articles on CPU (`--sample`, `--threads`, 16 by
default) and writes `evaluation.json` beside them. A rerun skips the export when the copies are
already there. For comparison, the int8 and q4 copies that this command wrote for the earlier
per-author run `ettin-68m-120k` (the code for that model is gone), on `oa-2026-10`:

| | size | F1 | exact | same pairs as fp32 | seconds for 2,000 articles |
| --- | --- | --- | --- | --- | --- |
| Ettin-68M fp32 | 275 MB | 0.903 | 0.542 | 100% | 648 |
| Ettin-68M int8 | 70 MB | 0.903 | 0.538 | 92.9% | 595 |
| Ettin-68M q4 | 132 MB | 0.903 | 0.545 | 94.2% | 744 |
| ModernBERT-base int8 | 152 MB | 0.903 | 0.541 | 92.2% | 641 |

Every copy keeps the full model's F1, so int8 Ettin-68M, the smallest, was the per-author copy the
app loaded before the one-pass model. q4 is larger than int8 and slower on CPU. Over three training seeds each, Ettin-68M and ModernBERT-base
score the same on held-out (F1 0.899 to 0.900), and their label-set ranges overlap. Ettin-32M
scored lower on the 160-row label set in its one run. Learning rates from 3e-5 to 1.5e-4, one epoch
instead of two and four times the training articles all stayed within 0.002 of the spread between seeds on held-out.

The 1,000-row label set (`oa-2026-10-set1000-opus-final-v2.csv`, three language-model labellers
and a majority vote) is large enough to tell those settings apart on statements. Means over five
seeds of Ettin-68M, on its 700 `statement_text` rows:

| | seeds | F1 | F1 range | exact |
| --- | --- | --- | --- | --- |
| 2 epochs, 5e-5 | 5 | 0.905 | 0.885 to 0.918 | 0.617 |
| 2 epochs, 5e-5, CC BY and CC0 only | 5 | 0.906 | 0.892 to 0.919 | 0.604 |
| 1 epoch, 3e-5 | 5 | 0.914 | 0.910 to 0.917 | 0.637 |
| 1 epoch, 3e-5, CC BY and CC0 only | 5 | 0.916 | 0.911 to 0.919 | 0.627 |
| rule parser | | 0.907 | | 0.551 |

One epoch at 3e-5 scores a little higher and varies far less between seeds, so it is the default.
Training only on CC BY and CC0 articles (`--open-licence-only`) costs no F1, though exact is about
0.01 lower, and those are the weights that can be published. With 1 epoch at 3e-5, CC BY and CC0
only, and three seeds each, Ettin-32M reaches F1 0.913 but exact 0.584, and Ettin-150M 0.905 and
0.617: neither beats Ettin-68M.

#### Publishing the model

[`model.json`](model.json) names the shipped run, its Hub repository, the sha256 of its weights,
and the sha256 and size of each file the app downloads: the app refuses a file that differs.
`MODEL_CARD.md` quotes the run, the repository and the hashes, and `tests/test_model_card.py` fails
when the two disagree. To publish, log in with `hf auth login`, then run:

```sh
uv run --group train census model publish --dry-run
uv run --group train census model publish
```

`--dry-run` checks every hash in `model.json` against the local files and lists what would go up.
`publish` then pushes the fp32 ONNX file and the w8 one,
`model.safetensors`, the tokenizer, `best.json`, `run.json` and the card (as `README.md`) to the Hub
in one commit, and tags that commit with the run's name. The same commit deletes every file in the
repository that this export does not ship, except `.gitattributes`. It records the tagged commit, and the sha256
and size of each file the app downloads, in `model.json`. After a card change, run it again: the
hashes must still match, so it pushes a new commit, moves the tag to it and records that commit.

## Limits

- The sample is drawn from the first 1,000 hits per publisher and year in Europe PMC's default
  order, not the whole stratum.
- Europe PMC and PMC are biomedical by construction.
- Raw XML stays in `data/`, which git ignores.
- The census needs duckdb 2.0. A database it writes cannot be opened by duckdb 1.5, such as an
  older duckdb command-line tool; databases written by 1.5 still open.
- pyarrow is only the bridge into duckdb: the database writer inserts rows as Arrow batches.
