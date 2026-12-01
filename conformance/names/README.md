# Shared structured-name cases

`people-v4.json` is the current shared name corpus. The published `people-v3.json` and
`people-v3.schema.json` stay at their existing paths for consumers pinned to v3; they describe the parser
before v4's compound-surname, Junior, devotional given-name and run-together-initials rules.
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

The tests validate each fixture against its versioned JSON Schema.

In `people-v4.json`, names use deceased scientists and the fictional Josiah Carberry. The suffix case is a fictional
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

CRediT Matrix's parser misses 30 of the 2,000 random family names (1.5%), and a test lists them by id.
Most are compound family names not led by a particle, which no splitter can tell from the display
string. The others come from the markup: a middle initial or a suffix in the family name, or a particle
in the given name.

`score.py` scores a splitter on the same rows (`uv run --script conformance/names/score.py`, or
`--splitter credit-matrix` for this parser, which needs Node, or `--splitter module:function` for any Python
callable from a display name to a family name). python-nameparser 3.2.1 gets 1,980 of the 2,011 rows
right and this parser 1,981; 29 of nameparser's 31 misses are this parser's too.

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

On the 12,628 names written given name first in Latin script, with no title or comma, this parser gets 93.3%
of family names right and nameparser 93.5%; on all 14,207 Latin-script rows, 92.0% and 92.6%. Most misses
are compound family names without a particle (`Ortiz Bravo`) and names written family name first (`Qiu
Lan`), which the string cannot decide. Most of the remaining gap to nameparser is inverted names with a
two-word family name (`García López, Ana`), which this parser reads as two people unless the family name is
one word, so that `Curie, Marie` and `Marie Curie, Grace Hopper` stay apart.

`openalex-gold-checked.json` holds 50 misses drawn at random (seed 20261201) and checked by hand against
the author's ORCID record and OpenAlex's other spellings of the name, by OpenAlex author and work id. The
gold was right on 39 and wrong on none; the other 11 are one-word names, organisations, or an order the
string and the records cannot settle. 17 of the 39 are names in another script, 8 of which this parser
had right. The script reports the same counts, and how many of the gold-right rows the splitter now gets.

Trailing initials (`Okafor JA`) are not read as family name first: on this set it would fix about 30
names and break about 25, since `Wen LU` and South Indian names such as `Kavya R` look the same.

Do not copy the file or its rows into this repository: its labels are noisy and lowercase, so they cannot
test case or diacritics. Hand-check a miss against how the person writes their name before it becomes a
case in the shared fixture.

To have a name left out, open an issue with its id; the next version of the file drops the row.

When a case changes, review its expected values, publish a new version of the file, and update every copy and its pin.
