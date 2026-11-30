"""Counts for the public census page: totals per year, field, publisher, style and role, never rows.

Research articles only, as in `census report`: corrections, editorials and the like have no statement.
"""

import json
from pathlib import Path

import duckdb

from census import readers, store
from census.export import DATASET_VERSION, commit
from census.fields import has_fields

# The counts are facts derived from the CC0 role-fact files, so the same dedication applies to them.
LICENSE = "https://creativecommons.org/publicdomain/zero/1.0/"
MIN_ARTICLES = 1000
"""A year, field or style with fewer research articles than this is left out: its share is noise. The year
series also starts at the first year with this many articles with tagged or CRediT-worded roles, which keeps
out the years before CRediT existed: narrative statements, which the encoder reads into roles, go back further."""
TOP_PUBLISHERS = 20
NO_OPENALEX = "(SELECT NULL::VARCHAR AS pmcid WHERE false)"
"""Stands in for `openalex_assignments` in a database without it: the years then carry no `with_openalex`."""

_RESEARCH = "a.article_type = 'research-article' AND a.style NOT IN ('error', 'missing', 'retry')"

QUERIES = {
    # OpenAlex roles count only for articles whose author count matches the census: `census openalex` writes
    # no other rows. with_openalex is a subset of with_roles: overlap with the census, never a check of either.
    "years": f"""
        SELECT a.year, count(*) AS articles, count(*) FILTER (a.n_authors_with_roles > 0) AS with_roles,
               count(*) FILTER (a.n_authors_with_roles > 0 AND o.pmcid IS NOT NULL) AS with_openalex,
               count(*) FILTER (a.n_authors_with_roles > 0 AND a.style <> 'none') AS with_credit,
               round(sum(r.n) / nullif(sum(a.n_authors_with_roles), 0), 2) AS roles_per_author
        FROM census_articles a LEFT JOIN (SELECT pmcid, count(*) AS n FROM census_roles GROUP BY pmcid) r USING (pmcid)
             LEFT JOIN (SELECT DISTINCT pmcid FROM {{openalex}}) o USING (pmcid)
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


def aggregate(
    con: duckdb.DuckDBPyConnection, out: Path, name: str, partial: bool = False, min_articles: int = MIN_ARTICLES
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
    # Only `census openalex` writes this key; `openalex_assignments` can exist empty without a fetch.
    has_openalex = "openalex_roles_fetched" in meta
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
        sql = QUERIES[key].replace("{openalex}", "openalex_assignments" if has_openalex else NO_OPENALEX)
        rel = con.execute(sql, params)
        columns = [d[0] for d in rel.description]
        return [dict(zip(columns, row, strict=True)) for row in rel.fetchall()]

    parsed = "SELECT count(*) FROM articles WHERE style NOT IN ('error', 'missing', 'retry')"
    (articles,) = store.one(con, parsed) or (0,)
    data = {
        "snapshot": name,
        "dataset_version": DATASET_VERSION,
        "license": LICENSE,
        "code_commit": commit(),
        "openalex_sources": meta.get("openalex_sources"),
        "openalex_roles_fetched": meta.get("openalex_roles_fetched"),
        "parser": meta.get("parser"),
        "encoder": meta.get("encoder"),
        "complete": complete,
        "articles": articles,
        "focus_year": year,
        **{key: rows(key) for key in QUERIES},
    }
    if not has_openalex:
        for row in data["years"]:
            del row["with_openalex"]
    first = min((row["year"] for row in data["years"] if row.pop("with_credit") >= min_articles), default=None)
    data["years"] = [row for row in data["years"] if first is not None and row["year"] >= first]
    years = {row["year"] for row in data["years"]}
    data["styles"] = [row for row in data["styles"] if row["year"] in years]
    out.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(data, separators=(",", ":"), ensure_ascii=False) + "\n"
    out.write_text(text, encoding="utf-8")
    return len(text.encode())
