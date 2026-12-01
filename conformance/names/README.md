# Shared structured-name cases

`people-v3.json` is the canonical name corpus for CRediT Matrix, citesync and codemeta-drift.
The case expectations are hand-written. Consumers copy its exact bytes and record the source
path, Git blob revision and SHA-256 beside the copy in `SOURCE.json`.
A Git blob identifies content independently of a release or commit.

The fields have separate contracts:

- `matrix` holds explicitly supplied name parts and expected initials, not a display-name guess.
- `cff` holds the original CFF person fields.
- `codemeta` holds NFC given/family names after CFF's particle and suffix are folded into the family name.
- `csl` holds the NFC [CSL-JSON name](https://docs.citationstyles.org/en/stable/specification.html#name-particles)
  (`given`, `dropping-particle`, `non-dropping-particle`, `family`, `suffix`), so citeproc-js, citation-js,
  pandoc, Zotero and hayagriva read a case without an adapter.
- `zenodo_name`, when present, supplies a comma-form name for the Zenodo reader.
- `equivalent_names` are one-string aliases of that structured identity, used by citesync.
- `orcid_cases` distinguish normalization from checksum validation. Every form here is one a person
  pastes: with or without the scheme, `www.` or a trailing slash, and a lower-case check character.
- `name_parts` holds the particles and suffixes CRediT Matrix's parser uses (`NAME_PARTICLES`,
  `NAME_SUFFIXES`); a test keeps it equal to the core. A display-name splitter in another language reads them here.
- `display_splits` are display names a splitter must split, given first, with the expected `csl` name.
  A splitter that keeps particles in the family name joins `dropping-particle`, `non-dropping-particle`
  and `family`; each consumer folds `suffix` as its own contract says. Whether a particle drops is a
  fact about the person, not the string ("von Humboldt" drops, "van Leeuwenhoek" does not).
  A split marked `ambiguous` ("Ramón y Cajal") is not readable from the string, and the shared tests skip it.

`people-v3.schema.json` and `real-names-v2.schema.json` are the JSON Schemas of the two files, and a test
validates both.

In `people-v3.json`, names use deceased scientists and the fictional Josiah Carberry. The suffix case is a fictional
name variant; its ORCID is the published Carberry test identifier, not a scientist's identifier.
The invalid ORCID differs in its check digit and cannot identify a person.

Family-first and unspaced CJK cases supply explicit parts. The corpus does not ask a parser to
infer family order from an ambiguous string. Matrix keeps its existing suffix convention;
citesync folds CFF's `name-suffix` into the CodeMeta family name. These are different contracts.

## Real names

`real-names-v2.json` says where to find 2,376 real author names, not the names themselves. Each row has
an `id` (the article's PMC id and the author's 0-based position), the article's licence (CC BY or CC0),
its OpenAlex `domain`, the `sample` it was drawn in, and `name_sha256`, a hash of the name fields that
checks a fetched name. `fetch_real_names.py` rebuilds the names from PubMed Central into
`.cache/real-names-v2.json` beside it, as the publishers marked them up in JATS (`given`, `family`,
`name_style`, `prefix`, `suffix`, and any `alternatives` in another script or order):

    uv run --script conformance/names/fetch_real_names.py

It reads the articles 100 at a time from NCBI's E-utilities and takes about two minutes. It fails if an
article has gone or a name no longer matches its hash; the next version of the file then drops that row.
CI's Check job fetches the names before the tests and caches them; elsewhere the real-name test skips until you do.

`build_real_names.py` draws the file, seeded, from the census database and bulk files (its docstring has
the command). It reads 40 of the 1,308 bulk files, skips correction and retraction notices, and keeps
articles with 1 to 50 authors. Rows with `sample` set to `random` are one random author from each of 400
random articles per OpenAlex domain, so one team's names don't repeat. The other rows oversample markup
the random draw rarely holds: up to 100 names each with an eastern `name_style`, a `prefix`, a `suffix`
or `alternatives`. Only the random rows measure a miss rate.

The paste-only score joins the publisher's given and family fields, then splits that display string.
CRediT Matrix's parser misses 33 of the 2,000 random family names (1.7%), and a test lists them by id.
Most are compound family names not led by a particle, which no splitter can tell from the display
string. The others come from the markup: a middle initial or a suffix in the family name, or a particle
in the given name.

Structured imports keep the supplied name parts. A separate test checks that the JATS reader and
a roster rebuild preserve all 2,376 family names. JATS, CFF/CodeMeta, ORCID and Crossref keep the
source fields. CSV imports also read `First name` and `Surname` columns, plus an optional `Middle name`,
beside the required `Name` column. A row with empty parts or incomplete headers uses the pasted-name splitter.

`score.py` scores an outside splitter on the same paste-only rows (`uv run --script conformance/names/score.py`).
python-nameparser 3.2.0 gets 1,976 of the 2,007 rows right and this parser 1,974; 29 of nameparser's 31
misses are this parser's too.

To have a name left out, open an issue with its id; the next version of the file drops the row.

When a case changes, review its expected values, publish a new version of the file, and update every copy and its pin.
