# Shared structured-name cases

`people-v2.json` is the canonical name corpus for CRediT Matrix, citesync and codemeta-drift.
The case expectations are hand-written. Consumers copy its exact bytes and record the source
path, Git blob revision and SHA-256 beside the copy in `SOURCE.json`.
A Git blob identifies content independently of a release or commit.

The fields have separate contracts:

- `matrix` holds explicitly supplied name parts and expected initials, not a display-name guess.
- `cff` holds the original CFF person fields.
- `codemeta` holds NFC given/family names after CFF's particle and suffix are folded into the family name.
- `zenodo_name`, when present, supplies a comma-form name for the Zenodo reader.
- `equivalent_names` are one-string aliases of that structured identity, used by citesync.
- `orcid_cases` distinguish normalization from checksum validation. Every form here is one a person
  pastes: with or without the scheme, `www.` or a trailing slash, and a lower-case check character.
- `name_parts` holds the particles and suffixes CRediT Matrix's parser uses (`NAME_PARTICLES`,
  `NAME_SUFFIXES`); a test keeps it equal to the core. A display-name splitter in another language reads them here.
- `display_splits` are display names a splitter must split, given first. `family` keeps its particles;
  `suffix` is separate, and each consumer folds it as its own contract says.

In `people-v2.json`, names use deceased scientists and the fictional Josiah Carberry. The suffix case is a fictional
name variant; its ORCID is the published Carberry test identifier, not a scientist's identifier.
The invalid ORCID differs in its check digit and cannot identify a person.

Family-first and unspaced CJK cases supply explicit parts. The corpus does not ask a parser to
infer family order from an ambiguous string. Matrix keeps its existing suffix convention;
citesync folds CFF's `name-suffix` into the CodeMeta family name. These are different contracts.

`real-names-v1.json` holds the 470 personal names from the 66 CC BY articles in
`census/tests/corpus.jsonl`, as the publishers marked them up in JATS, with each article's PMC id
and licence for attribution. It excludes one study-group name. The names are bibliographic facts
taken from those articles; each entry's PMC id and licence name its source.

CRediT Matrix's parser misses 8 of the 470 family names, and a test lists them by name:

- six compound family names not led by a particle ("Scalize de Oliveira", "Sein Anand"), which no
  splitter can tell from the display string;
- "Vo Van Thanh", where the Vietnamese middle name "Van" reads as the Dutch particle;
- "ML Rocha", where the publisher put the initials in the family name.

To have a name removed or corrected, open an issue; the next version of the file drops or fixes it.

When a case changes, review its expected values and update all three copies and hash pins.
