# Shared structured-name cases

`people.json` is the current shared name corpus. Its `version` field identifies the format
defined by `people.schema.json`.

Consumers copy the exact bytes and record the source path, Git blob revision and SHA-256
in `SOURCE.json`. Git keeps earlier snapshots. Use their blob revisions to retrieve them.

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
- `name_parts` holds the particles, suffixes and given-name ends CRediT Matrix's parser uses (`NAME_PARTICLES`,
  `NAME_SUFFIXES`, `NAME_GIVEN_ENDS`); a test keeps it equal to the core. A display-name splitter in another
  language reads them here. They are lowercase ASCII: the parser matches a word to them ignoring case, a final
  dot on a suffix, and accents on a suffix or given-name end (`Júnior` is `junior`). A particle two words
  before the end starts a compound surname (`Ana de Sousa Santos`) unless the next word is a given-name end
  (`Maria de Fátima Silva`) or either word is an initial.
- `display_splits` are display names a splitter must split, given first or as "Family, Given" (with a
  suffix after a second comma, "Carberry, Josiah, Jr."), with the expected `csl` name.
  A splitter that keeps particles in the family name joins `dropping-particle`, `non-dropping-particle`
  and `family`; each consumer folds `suffix` as its own contract says. Whether a particle drops is a
  fact about the person, not the string ("von Humboldt" drops, "van Leeuwenhoek" does not).
  A split marked `ambiguous` ("Ramón y Cajal") is not readable from the string, and the shared tests skip it.
- `codemeta_partial` are CodeMeta people with a `name` and only one of `givenName` and `familyName`, with
  the expected NFC `name`, `givenName` and `familyName` (`null` when absent). A reader compares whole words:
  it applies NFC, splits on whitespace and keeps case. When `name` starts with `givenName`, the other words are
  the family name. When `name` ends with `familyName`, the words before it are the given name; failing that,
  when it starts with `familyName` (family first, "Hua Luogeng"), the words after it are. Otherwise `name`
  stays as written and only the supplied part is kept: a given name at the end does not count, nor does part
  of an unspaced word (`吳` in `吳健雄`). A person with both parts keeps them, and one with no `name` joins them.

The tests validate each fixture against its versioned JSON Schema.

In `people.json`, names use deceased scientists and the fictional Josiah Carberry. The suffix case is a fictional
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
The parser misses 30 of the 2,000 random family names (1.5%). A test lists the misses by id.
Compound family names without a particle can be ambiguous in the display string. The markup also
includes middle initials or suffixes in the family name, and particles in the given name.

Structured imports keep the supplied name parts. A separate test checks that the JATS reader and
a roster rebuild preserve every family name in the real-name corpus. JATS, CFF/CodeMeta, ORCID and
Crossref keep the source fields. CSV imports also read `First name` and `Surname` columns, plus an
optional `Middle name`, beside the required `Name` column. A row with empty parts or incomplete
headers uses the pasted-name splitter.

`score.py` scores a splitter on the same paste-only rows (`uv run --script conformance/names/score.py`, or
`--splitter credit-matrix` for this parser, which needs Node, or `--splitter module:function` for any Python
callable from a display name to a family name). On the 2,017 rows, CRediT Matrix gets 1,987 family
names right and python-nameparser 3.2.1 gets 1,984. The output labels these scores `paste-only`.

## OpenAlex gold standard

OpenAlex's [human name gold standard](https://github.com/ourresearch/human-name-parser-gold-standard)
(MIT) is an outside check and a source of new cases. It holds 15,309 author names as OpenAlex has them,
each split into first, middle, last and suffix by a language model (the set's README names it), so some labels
may be wrong. `score.py` fetches it into `.cache/` at a pinned commit and checks its SHA-256:

    uv run --script conformance/names/score.py --splitter credit-matrix --set openalex

The labels are lowercase ASCII without diacritics or apostrophes, so the script folds both sides
before comparing, and it leaves out the 995 names with letters from another script, which a splitter
returns in that script. The labels keep a leading particle only sometimes (`da Silva` is `silva`, `Rocha de Lima`
keeps it), so the headline compares without leading particles and a second figure with them. It drops a
suffix from both sides and the made-up credential rows (`author_id` starting `cred-`). It writes the misses
to `.cache/openalex-<splitter>-misses.jsonl`.

On the 12,628 Latin-script names written given name first, with no title or comma, CRediT Matrix
gets 93.2% of family names right and nameparser gets 93.5%. On all 14,207 Latin-script rows, the
scores are 91.9% and 92.6%. Misses include compound family names without a particle and names
whose order the string cannot decide.

`openalex-gold-checked.json` holds 50 misses drawn at random (seed 20261201) and checked by hand against
the author's ORCID record and OpenAlex's other spellings of the name, by OpenAlex author and work id. The
gold was right on 39 and wrong on none; the other 11 are one-word names, organisations, or an order the
string and the records cannot settle. 17 of the 39 are names in another script. The script reports
the same counts, and how many of the gold-right rows the splitter now gets.

Reading trailing initials (`Okafor JA`) as family name first fixed about 30 names and broke about
25 in the initial check. `Wen LU` and South Indian names such as `Kavya R` can look the same.

Do not copy the file or its rows into this repository: its labels are noisy and lowercase, so they cannot
test case or diacritics. Hand-check a miss against how the person writes their name before it becomes a
case in the shared fixture.

To have a name left out, open an issue with its id; the next version of the file drops the row.

When a case changes, review its expected values and update `people.json`. Consumers update
their copy and pin together when they are ready. Bump `version` for an incompatible format change.
