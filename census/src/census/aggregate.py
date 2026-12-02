"""Counts for the public census page: totals per year, field, publisher, style and role, never rows.

Research articles only, as in `census report`: corrections, editorials and the like have no statement.
"""

import json
from collections import Counter
from pathlib import Path

import duckdb

from census import openalex, readers, store
from census.export import DATASET_VERSION, commit
from census.fields import has_fields
from census.roles import ROLE_PATTERNS, clean, names_credit

# The counts are facts derived from the CC0 role-fact files, so the same dedication applies to them.
LICENSE = "https://creativecommons.org/publicdomain/zero/1.0/"
MIN_ARTICLES = 1000
"""A year, field or style with fewer research articles than this is left out: its share is noise. The year
series also starts at the first year with this many articles with tagged or CRediT-worded roles, which keeps
out the years before CRediT existed: narrative statements, which the encoder reads into roles, go back further."""
TOP_PUBLISHERS = 20

_RESEARCH = "a.article_type = 'research-article' AND a.style NOT IN ('error', 'missing', 'retry')"

QUERIES = {
    "years": f"""
        SELECT a.year, count(*) AS articles, count(*) FILTER (a.n_authors_with_roles > 0) AS with_roles,
               count(*) FILTER (a.style <> 'none') AS explicit_credit,
               round(sum(r.n) / nullif(sum(a.n_authors_with_roles), 0), 2) AS roles_per_author
        FROM census_articles a LEFT JOIN (SELECT pmcid, count(*) AS n FROM census_roles GROUP BY pmcid) r USING (pmcid)
        WHERE {_RESEARCH} AND a.year IS NOT NULL GROUP BY a.year HAVING count(*) >= $min ORDER BY a.year""",
    "styles": f"""
        SELECT a.year, a.style, count(*) AS articles FROM census_articles a
        WHERE {_RESEARCH} AND a.year IS NOT NULL AND a.style <> 'none' GROUP BY ALL ORDER BY a.year, a.style""",
    "fields": f"""
        SELECT f.field, count(*) AS articles, count(*) FILTER (a.n_authors_with_roles > 0) AS with_roles
        FROM census_articles a JOIN article_fields f USING (pmcid)
        WHERE {_RESEARCH} AND a.year = $year AND f.field IS NOT NULL
        GROUP BY ALL HAVING count(*) >= $min ORDER BY f.field""",
    "publishers": f"""
        SELECT a.publisher, count(*) AS articles, count(*) FILTER (a.n_authors_with_roles > 0) AS with_roles
        FROM census_articles a WHERE {_RESEARCH} AND a.year = $year AND a.publisher IS NOT NULL
        GROUP BY ALL ORDER BY articles DESC, a.publisher LIMIT {TOP_PUBLISHERS}""",
    # Share of the authors with at least one role, in each byline place, who hold each role. Articles with
    # roles and three or more authors only, so first, middle and last are distinct people.
    "roles": f"""
        WITH authors AS (
            SELECT a.pmcid, p.position,
                   CASE WHEN p.position = 1 THEN 'first' WHEN p.position = a.n_authors THEN 'last' ELSE 'middle'
                   END AS place
            FROM census_articles a, range(1, a.n_authors + 1) p(position)
            WHERE {_RESEARCH} AND a.n_authors_with_roles > 0 AND a.n_authors > 2
        ),
        held AS (
            SELECT r.role, au.pmcid, au.position, au.place FROM authors au
            JOIN census_roles r ON r.pmcid = au.pmcid AND r.author_position = au.position
        ),
        counts AS (
            SELECT role, coalesce(place, 'all') AS place, count(*) AS n FROM held
            GROUP BY GROUPING SETS ((role, place), (role))
        ),
        totals AS (
            SELECT coalesce(place, 'all') AS place, count(*) AS n
            FROM (SELECT DISTINCT pmcid, position, place FROM held) GROUP BY ROLLUP (place)
        )
        SELECT c.role, c.place, round(c.n / t.n, 4) AS share FROM counts c JOIN totals t USING (place)
        ORDER BY c.role, c.place""",
}


def _count_narrative(con: duckdb.DuckDBPyConnection, years: list[dict]) -> None:
    readings = con.execute(
        f"SELECT a.year, a.statement, a.reader FROM census_articles a WHERE {_RESEARCH}"
        " AND a.style = 'none' AND a.statement IS NOT NULL"
        " AND (a.reader IS DISTINCT FROM 'encoder' OR a.n_authors_with_roles > 0)"
        " AND a.year IN (SELECT unnest(?))",
        [[row["year"] for row in years]],
    )
    counts: Counter[int] = Counter()
    unread: set[int] = set()
    while batch := readings.fetchmany(20_000):
        for year, statement, reader in batch:
            if names_credit(clean(statement)):
                continue
            if reader == "encoder":
                counts[year] += 1
            else:
                unread.add(year)
    for row in years:
        if row["year"] not in unread:
            row["narrative_roles"] = counts[row["year"]]


def _compare_openalex(
    con: duckdb.DuckDBPyConnection, years: list[dict], cache: Path
) -> tuple[str | None, dict[str, int]]:
    # Label runs can overwrite the local roles table. Use the same cached responses for both the
    # coverage gate and the overlap, including requests that returned no work or no roles.
    known = openalex.cached(cache)
    cohort = con.execute(
        f"SELECT a.year, a.doi, a.n_authors FROM census_articles a WHERE {_RESEARCH}"
        " AND a.n_authors_with_roles > 0 AND a.doi IS NOT NULL AND a.year IN (SELECT unnest(?))",
        [[row["year"] for row in years]],
    )
    overlap: Counter[int] = Counter()
    eligible = queried = 0
    oldest = None
    while batch := cohort.fetchmany(100_000):
        for year, doi, n_authors in batch:
            doi = openalex.normal(doi)
            if not openalex.askable(doi):
                continue
            eligible += 1
            answer = known.get(doi)
            if answer is None:
                continue
            queried += 1
            _, fetched, work = answer
            oldest = min(oldest, fetched) if oldest else fetched
            if work and work[0] == n_authors and any(role in ROLE_PATTERNS for _, role in work[1]):
                overlap[year] += 1

    if oldest and queried == eligible:
        for row in years:
            row["with_openalex"] = overlap[row["year"]]
        return oldest, {"eligible": eligible, "queried": queried}
    return None, {"eligible": eligible, "queried": queried}


def aggregate(
    con: duckdb.DuckDBPyConnection,
    out: Path,
    name: str,
    partial: bool = False,
    min_articles: int = MIN_ARTICLES,
    *,
    openalex_cache: Path | None = None,
) -> int:
    """Write the page's counts to `out` as JSON and return its size in bytes.

    Refuses a database with unfinished units or no fields unless `partial`, like `census export`.
    """
    readers.use_roles(con)
    (units_total, units_finished) = store.one(con, "SELECT count(*), count(*) FILTER (finished) FROM units") or (0, 0)
    fielded = has_fields(con)
    complete = bool(units_total) and units_total == units_finished and fielded
    if not complete and not partial:
        raise ValueError(
            f"{units_finished}/{units_total} units finished, fields {'built' if fielded else 'missing'}:"
            " finish the run and `census fields`, or aggregate with --partial"
        )
    meta = dict(con.execute("SELECT key, value FROM meta").fetchall())
    # The newest year is still being published, so per-field and per-publisher shares use the one before.
    # Newest by volume, not max(year): a few articles dated ahead must not move it.
    (newest,) = store.one(
        con,
        f"SELECT max(year) FROM (SELECT a.year FROM census_articles a WHERE {_RESEARCH} GROUP BY a.year"
        " HAVING count(*) >= $min)",
        {"min": min_articles},
    ) or (None,)
    year = newest - 1 if newest else None

    def rows(key: str) -> list[dict]:
        if key == "fields" and not fielded:
            return []
        params = {k: v for k, v in {"year": year, "min": min_articles}.items() if f"${k}" in QUERIES[key]}
        rel = con.execute(QUERIES[key], params)
        columns = [d[0] for d in rel.description]
        return [dict(zip(columns, row, strict=True)) for row in rel.fetchall()]

    parsed = "SELECT count(*) FROM articles WHERE style NOT IN ('error', 'missing', 'retry')"
    (articles,) = store.one(con, parsed) or (0,)
    year_rows = rows("years")
    first = min((row["year"] for row in year_rows if row["explicit_credit"] >= min_articles), default=None)
    year_rows = [row for row in year_rows if first is not None and row["year"] >= first]
    if year_rows and meta.get("encoder"):
        _count_narrative(con, year_rows)
    openalex_fetched, lookups = None, None
    if complete and year_rows and openalex_cache is not None and openalex_cache.is_file():
        openalex_fetched, lookups = _compare_openalex(con, year_rows, openalex_cache)
    years = {row["year"] for row in year_rows}
    data = {
        "snapshot": name,
        "dataset_version": DATASET_VERSION,
        "license": LICENSE,
        "code_commit": commit(),
        "openalex_sources": meta.get("openalex_sources"),
        "openalex_roles_fetched": openalex_fetched,
        "openalex_lookups": lookups,
        "parser": meta.get("parser"),
        "encoder": meta.get("encoder"),
        "complete": complete,
        "articles": articles,
        "focus_year": year,
        "years": year_rows,
        "styles": [row for row in rows("styles") if row["year"] in years],
        **{key: rows(key) for key in ("fields", "publishers", "roles")},
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, separators=(",", ":"), ensure_ascii=False) + "\n"
    out.write_text(text, encoding="utf-8")
    return len(text.encode())
