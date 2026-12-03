# Check credit before tagging

The [software authorship policy](../../AUTHORSHIP.md) says how to decide who
should be credited. Make that decision first, then compare it with the three
software metadata files that will ship.

Save the decision in a separate JSON file. List software authors in the
approved order. Use `acknowledged` for approved credit below authorship.
Both lists record individuals, not organizations.

```json
{
  "schema_version": 1,
  "release": "carberry-demo/v1.0.0",
  "version": "1.0.0",
  "authors": [{"name": "Josiah Carberry", "orcid": "0000-0002-1825-0097"}],
  "acknowledged": [{"name": "Antonie van Leeuwenhoek"}]
}
```

From the repository root, run:

```sh
uv run scripts/release-credit/check.py . /path/to/credit-review.json
```

Run it against the release's `CITATION.cff`, `codemeta.json`, and `.zenodo.json`,
not the next revision of those files. It checks version, people, and author
order, not the live Zenodo record or the meaning of contribution-role labels.
Acknowledgement in release notes or the README is allowed. A missing entry in a
metadata contributor list is a note, but listing that person as an author
contradicts the review. CFF has no separate contributor list.

Exit codes are 0 for agreement (possibly with notes), 1 for disagreements,
2 for wrong usage, and 3 when the check could not run. The check changes no
files. An author entry without a readable name prevents the check from completing.
CodeMeta Role annotations are not author entries. The checker uses readers from
a pinned version of CiteSync.

Run the fixture tests from the repository root:

```sh
uv run --no-project --with 'citesync==0.9.0' --with pytest pytest -q scripts/release-credit
```
