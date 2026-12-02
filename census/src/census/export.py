"""The public dataset: role facts and bare ORCIDs under CC0, statement text only from CC BY and CC0 articles.

The role tables hold no author names; statement text is the source's own and names authors as it does.
"""

import hashlib
import json
import shutil
import subprocess
import tempfile
from datetime import UTC, datetime
from pathlib import Path

import duckdb

from census import readers, store
from census.fields import MULTIDISCIPLINARY, has_fields

DATASET_VERSION = "1.2.0"
"""Major: a file schema change that breaks readers. Minor: a new snapshot or an added column. Patch: a fix."""
EXPORT_SCHEMA = "1"
"""Major schema version of the public files, separate from the local database's schema."""
EXPORT_VERSION = hashlib.sha256(
    b"".join((Path(__file__).parent / name).read_bytes() for name in ("export.py", "fields.py"))
).hexdigest()[:12]
"""Changes with the code that shapes the export outside the parser."""

# CC BY (any version, no NC/ND/SA terms) and CC0, as a licence URL or as text.
OPEN_LICENCE = (
    r"(?i)creativecommons\.org/licenses/by/|creativecommons\.org/publicdomain/zero/|^\s*cc[ -]?by\s*\d|^\s*cc0\b"
)

STATEMENT_LICENSE = "LicenseRef-CC-BY-CC0-as-published"
STATEMENT_TERMS = "Per-row licence: CC BY (all versions and ports, as published) or CC0"
LICENSES = {
    "articles.parquet": "CC0-1.0",
    "assignments.parquet": "CC0-1.0",
    "openalex_assignments.parquet": "CC0-1.0",
    "statements.parquet": STATEMENT_LICENSE,
}

README = """# CRediT census: {name}

Per-author CRediT roles read from open-access articles by the CRediT census
(https://github.com/simonvanlierde/credit-matrix, census/). Counts, versions and provenance are in
meta.json.

The role tables (articles, assignments) hold no author names; PMCID and DOI lead to them at the
source. statements.parquet holds the statement text of CC BY and CC0 articles, adapted as described
under its heading, and names authors as the source does.

Bare ORCIDs, and the author names that statement text carries, are personal data under the GDPR. They are
published from public scholarly metadata for research on contribution practices. To have an ORCID or a name
removed, open an issue at
https://github.com/simonvanlierde/credit-matrix/issues.

## articles.parquet (CC0-1.0)

One row per article that parsed.

| Column | Type | Meaning |
| --- | --- | --- |
| pmcid | string | PubMed Central ID |
| doi | string | DOI, or null |
| year | int32 | publication year |
| publisher | string | publisher name as the article gives it |
| journal | string | journal title as the article gives it |
| field | string | OpenAlex field of the journal, see below |
| domain | string | OpenAlex domain of that field, see below |
| article_type | string | JATS article-type, e.g. `research-article` |
| style | string | the article's markup, which decides where its roles come from, see below |
| reader | string | who read the roles: `text`, `tags`, `rules` or `encoder`, see below; null when nobody did |
| n_authors | int32 | authors in the byline, members of a consortium author not counted |
| n_authors_with_roles | int32 | authors with at least one role |
| license | string | the raw licence URL or text from the article |
| source_unit | string | Europe PMC bulk file the article was read from, or null |
| version | int32 | PMC article version (bucket sources), or null |
| xml_sha256 | string | sha256 of the article XML (bucket sources), or null |
| openalex_agrees | bool | OpenAlex's roles equal this dataset's, see below; null without usable OpenAlex roles |

`field` is the field holding the largest share of the journal's topic counts in OpenAlex,
`Multidisciplinary` (in `domain` too) when that share is under {multidisciplinary}, and null when the
journal matched no OpenAlex source. Fields are per journal, not per article.

`style` values:

- `jats4r`: roles tagged with `<role vocab="credit" vocab-term-identifier="https://credit.niso.org/...">`.
- `plos_uri`: roles tagged with `<role content-type="http://credit.niso.org/...">`.
- `contrib_text`: free-text roles per author (`<role>` lists or contribution footnotes).
- `statement_text`: one contribution statement naming authors by initials or name.
- `none`: no tags and no per-author text. A statement of free text may still be here, in common words
  without a distinctive CRediT term such as conceptualization, data curation or original draft
  (a narrative statement); the encoder reads it. Without a statement, no roles were read.

`reader` values:

- `text`: a rule parser read the statement a tagged article (`jats4r`, `plos_uri`) prints. Where a
  publisher's tags and its printed statement disagree, the printed text is what readers see, and in
  blind checks the parser's reading, with the tags kept where it finds fewer authors, was right more
  often than the tags.
- `tags`: the publisher's own tags (`jats4r`, `plos_uri`), for a tagged article that prints no
  statement, or whose statement the parser read for fewer authors than the tags name.
- `rules`: a rule parser read the per-author text (`contrib_text`).
- `encoder`: a fine-tuned encoder read a free-text statement (`statement_text`, and `none` with a
  statement), per `meta.json` under `provenance.encoder`. It reads narrative statements ("designed the
  study") as well as CRediT-worded ones; on 200 articles held out of its training it scores
  pair F1 0.96 on narrative statements and 0.97 on CRediT-worded ones against the reference labels.
- null: no roles were read (a `none` article without a statement).

## assignments.parquet (CC0-1.0)

One row per author and role.

| Column | Type | Meaning |
| --- | --- | --- |
| pmcid | string | PubMed Central ID |
| author_position | int32 | the author's place in the byline, from 1, consortium members not counted |
| role | string | CRediT role slug from credit.niso.org, e.g. `writing-review-editing` (14 values) |
| orcid | string | bare ORCID (`0000-0002-1825-0097`) when the article gives one, else null |

## openalex_assignments.parquet (CC0-1.0)

OpenAlex's own per-author roles (CC0), fetched by DOI. If the file contains rows, `meta.json` records
the cache's oldest fetch date, request count and SHA-256 under `provenance.openalex_roles_*`.
Same columns as assignments.parquet without `orcid`. Roles outside the 14 CRediT values are left out.

OpenAlex's roles count as an answer only for an article whose author count there equals `n_authors`
here; an article it has no roles for, lacks, or counts differently has no rows. `openalex_agrees` in
articles.parquet is true when those rows are exactly this dataset's (author, role) pairs for the
article, false when they differ in any pair, and null when the article has no rows. Pairs are matched
by author position, and OpenAlex sometimes lists the authors in another order than the article does
(for example with the corresponding author first). Such an article reads false even when each person
has the same roles in both.

## statements.parquet (LicenseRef-CC-BY-CC0-as-published)

The contribution text of articles under CC BY or CC0 only. Each row keeps its source licence;
cite the article by its PMCID. https://europepmc.org/article/PMC/<pmcid> leads to the article, its
authors and its copyright notice.

The text is modified from the article: markup is removed, whitespace collapsed, broken character
encodings repaired and Unicode normalised to NFC. For `contrib_text` rows, which have no single
statement, the per-author notes are joined in author order as `1: ...; 2: ...`.
`LicenseRef-CC-BY-CC0-as-published` means the per-row licence is CC BY (all versions and ports,
as published) or CC0. The `license` column identifies the terms for that row; the collection
does not replace them with a single licence.

| Column | Type | Meaning |
| --- | --- | --- |
| pmcid | string | PubMed Central ID |
| license | string | the raw licence URL or text from the article |
| style | string | the article's style, see below |
| statement | string | the statement as extracted, see above and below |

Roles were read from this text by the `reader` of the article's row in articles.parquet: `rules` for
`contrib_text`, `encoder` for `statement_text` and for `none` with a statement, and `text` for a
`jats4r` or `plos_uri` article unless its `reader` is `tags`. A `contrib_text` statement joins
each author's text by author position: `1: text; 2: text`.
"""


def export(con: duckdb.DuckDBPyConnection, out: Path, name: str, partial: bool = False) -> dict[str, int]:
    """Write the dataset to `out` and return its row counts.

    Refuses a database with unfinished units or no fields unless `partial`. Writes to a sibling
    directory first, so a failed export leaves the previous one in place.
    """
    readers.use_roles(con)
    (units_total, units_finished) = store.one(con, "SELECT count(*), count(*) FILTER (finished) FROM units") or (0, 0)
    fielded = has_fields(con)
    complete = bool(units_total) and units_total == units_finished and fielded
    if not complete and not partial:
        raise ValueError(
            f"{units_finished}/{units_total} units finished, fields {'built' if fielded else 'missing'}:"
            " finish the run and `census fields`, or export with --partial"
        )
    field = "f.field, f.domain" if fielded else "CAST(NULL AS VARCHAR) AS field, CAST(NULL AS VARCHAR) AS domain"
    join = "LEFT JOIN article_fields f USING (pmcid)" if fielded else ""
    provenance = dict(con.execute("SELECT key, value FROM meta ORDER BY key").fetchall())
    _openalex_rows(con, provenance.get("openalex_roles_sha256"), partial=partial)
    queries = {
        "articles": f"""
            WITH differs AS (
                SELECT DISTINCT coalesce(c.pmcid, o.pmcid) AS pmcid
                FROM census_roles c FULL JOIN oa_rows o
                  ON c.pmcid = o.pmcid AND c.author_position = o.author_position AND c.role = o.role
                WHERE c.pmcid IS NULL OR o.pmcid IS NULL
            ), answered AS (SELECT DISTINCT pmcid FROM oa_rows)
            SELECT a.pmcid, a.doi, a.year, a.publisher, a.journal, {field}, a.article_type, a.style, a.reader,
                   a.n_authors, a.n_authors_with_roles, a.license, a.source_unit, a.version, a.xml_sha256,
                   CASE WHEN o.pmcid IS NULL THEN NULL ELSE d.pmcid IS NULL END AS openalex_agrees
            FROM census_articles a {join} LEFT JOIN answered o USING (pmcid) LEFT JOIN differs d USING (pmcid)
            WHERE a.style NOT IN ('error', 'missing', 'retry') ORDER BY a.pmcid""",
        "assignments": """
            SELECT s.pmcid, s.author_position, s.role, a.orcids[s.author_position] AS orcid
            FROM census_roles s JOIN articles a USING (pmcid) ORDER BY ALL""",
        "openalex_assignments": """
            SELECT pmcid, author_position, role FROM oa_rows ORDER BY ALL""",
        "statements": f"""
            SELECT pmcid, license, style, statement FROM articles
            WHERE statement IS NOT NULL AND regexp_matches(coalesce(license, ''), '{OPEN_LICENCE}')
            ORDER BY pmcid""",
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=f".{out.name}.", dir=out.parent))
    try:
        counts = {}
        for table, query in queries.items():
            path = tmp / f"{table}.parquet"
            con.execute(f"COPY ({query}) TO '{path}' (FORMAT parquet)")
            (counts[table],) = store.one(con, f"SELECT count(*) FROM read_parquet('{path}')") or (0,)
        if not counts["openalex_assignments"]:
            provenance = {key: value for key, value in provenance.items() if not key.startswith("openalex_roles_")}
        # One digest over every finished unit's file hash: names the exact bulk files the data came from.
        (units, digest) = store.one(
            con,
            "SELECT count(*), sha256(string_agg(unit || ' ' || sha256, '\n' ORDER BY unit)) FROM units"
            " WHERE finished AND sha256 IS NOT NULL",
        ) or (0, None)
        if units:
            provenance |= {
                "files": str(units),
                "files_digest": digest,
                "files_digest_recipe": "sha256 over '<unit> <sha256>' per finished unit, sorted by unit, joined"
                " by newlines",
            }
        meta = {
            "name": name,
            "dataset_version": DATASET_VERSION,
            "export_schema": EXPORT_SCHEMA,
            "exported_at": datetime.now(UTC).date().isoformat(),
            "code_commit": commit(),
            "code": {"export": EXPORT_VERSION, "multidisciplinary": MULTIDISCIPLINARY},
            "complete": complete,
            "units_total": units_total,
            "units_finished": units_finished,
            "counts": counts,
            "licenses": LICENSES,
            "citation": {"title": f"CRediT census: {name}", "doi": None},
            "provenance": provenance,
        }
        (tmp / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")
        (tmp / "README.md").write_text(README.format(name=name, multidisciplinary=MULTIDISCIPLINARY))
        tmp.chmod(0o755)  # mkdtemp makes it owner-only
        # Two renames, not one atomic swap: a kill between them leaves the old export at `.<name>.old`.
        old = out.with_name(f".{out.name}.old")
        shutil.rmtree(old, ignore_errors=True)
        if out.exists():
            out.rename(old)
        tmp.rename(out)
        shutil.rmtree(old, ignore_errors=True)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    return counts


def _openalex_rows(con: duckdb.DuckDBPyConnection, digest: str | None, *, partial: bool) -> None:
    """Select publishable OpenAlex roles and verify that they come from the cache named in meta.
    Unless `partial`, refuse a database whose OpenAlex roles all lack that cache's digest: they
    would ship as an empty file."""
    has_digest = store.one(
        con, "SELECT 1 FROM duckdb_columns() WHERE table_name = 'openalex_assignments' AND column_name = 'cache_sha256'"
    )
    if not has_digest:
        con.execute(
            "CREATE OR REPLACE TEMP VIEW oa_rows AS"
            " SELECT NULL::VARCHAR AS pmcid, NULL::INTEGER AS author_position, NULL::VARCHAR AS role WHERE false"
        )
        exists = store.one(con, "SELECT 1 FROM duckdb_tables() WHERE table_name = 'openalex_assignments'")
        unstamped = "SELECT 1 FROM openalex_assignments LIMIT 1" if exists else "SELECT 1 WHERE false"
    else:
        con.execute(
            """CREATE OR REPLACE TEMP VIEW oa_rows AS
            SELECT o.pmcid, o.author_position, o.role, o.cache_sha256
            FROM openalex_assignments o JOIN census_articles a USING (pmcid)
            WHERE a.style NOT IN ('error', 'missing', 'retry') AND o.n_authors = a.n_authors
              AND o.cache_sha256 IS NOT NULL"""
        )
        if store.one(con, "SELECT 1 FROM oa_rows WHERE cache_sha256 IS DISTINCT FROM ? LIMIT 1", [digest]):
            raise ValueError(
                "roles come from different OpenAlex caches; rerun `census openalex --all` with the full cache"
            )
        unstamped = "SELECT 1 FROM openalex_assignments WHERE cache_sha256 IS NULL LIMIT 1"
    if not partial and store.one(con, unstamped) and not store.one(con, "SELECT 1 FROM oa_rows LIMIT 1"):
        raise ValueError(
            "the database's OpenAlex roles carry no digest of its cache;"
            " rerun `census openalex --all` with the full cache, or pass --partial to release without them"
        )


def commit() -> str | None:
    """The repository's HEAD commit, or None outside a git checkout."""
    try:
        run = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=Path(__file__).parent, capture_output=True, text=True, check=True
        )
    except OSError, subprocess.CalledProcessError:
        return None
    return run.stdout.strip() or None
