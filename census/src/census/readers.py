"""Who read each article's roles, and the one definition of the census's roles.

A tagged article (`jats4r`, `plos_uri`) takes the rule parser's reading of the statement it prints
(`paired`), unless that reading covers fewer authors than the publisher's tags: then it keeps the
tags. `contrib_text` articles take the rule parser's per-author pairs. Every other free-text
statement, CRediT-worded (`statement_text`) or narrative (style `none` with a statement), takes the
pairs of a fine-tuned encoder, loaded by
`apply_encoder`. Without an applied run, `statement_text` falls back to the rules' pairs and a
narrative statement has no roles.

Reports, the export, the page's counts and the norms read `census_roles` and `census_articles`, never
`assignments` or `articles.n_authors_with_roles`, which hold the parser's reading only.
"""

from pathlib import Path

import duckdb

from census import store

TAGGED = "'jats4r', 'plos_uri'"
ENCODER_READS = f"style IN ({store.ENCODER_STYLES}) AND statement IS NOT NULL"
"""The articles whose roles come from the encoder: it reads the statement's words, which `contrib_text`
(positions and role lists) is not."""
PRINTED = f"""
SELECT pmcid FROM (SELECT pmcid, count(DISTINCT author_position) AS n FROM paired GROUP BY pmcid) p
LEFT JOIN (SELECT pmcid, count(DISTINCT author_position) AS n FROM assignments GROUP BY pmcid) t USING (pmcid)
JOIN articles a USING (pmcid) WHERE a.style IN ({TAGGED}) AND p.n >= coalesce(t.n, 0)"""
"""The tagged articles whose roles come from their printed statement. A parser reading with fewer authors
than the tags is almost always the parser missing names, so those keep the tags (census README, "Who
reads the roles")."""


def apply_encoder(
    con: duckdb.DuckDBPyConnection, directory: Path, run: Path, limit: int | None = None
) -> tuple[int, int]:
    """Load verified predictions and record the run name. Returns (articles, pairs)."""
    from census import encoder

    con.begin()
    try:
        with encoder.checked_corpus_parts(con, directory, run, limit) as parts:
            con.execute("DROP TABLE IF EXISTS temp.main.encoder_assignments")
            con.execute(
                "CREATE OR REPLACE TABLE encoder_assignments AS SELECT pmcid, author_position, role, truncated"
                f" FROM read_parquet(?) WHERE pmcid IN (SELECT pmcid FROM articles WHERE {ENCODER_READS})",
                [parts],
            )
        (expected,) = store.one(con, f"SELECT count(*) FROM articles WHERE {ENCODER_READS}") or (0,)
        (articles, pairs) = store.one(con, "SELECT count(DISTINCT pmcid), count(role) FROM encoder_assignments") or (
            0,
            0,
        )
        if articles < expected:
            raise ValueError(f"{directory} read {articles} of the {expected} statements the encoder is to read")
        con.execute("INSERT OR REPLACE INTO meta VALUES ('encoder', ?)", [run.name])
        con.commit()
    except BaseException:
        con.rollback()
        raise
    return articles, pairs


def use_roles(con: duckdb.DuckDBPyConnection) -> None:
    """Create the temporary views `census_roles` (pmcid, author_position, role) and `census_articles`
    (`articles` with `n_authors_with_roles` counted from them, and `reader`: `text`, `tags`, `rules`,
    `encoder`, or null when nothing read the article's roles), and the temporary table `printed_reads`
    (`PRINTED`)."""
    (applied,) = store.one(con, "SELECT count(*) FROM duckdb_tables() WHERE table_name = 'encoder_assignments'") or (0,)
    if not applied:
        con.execute(
            "CREATE OR REPLACE TEMP TABLE encoder_assignments (pmcid VARCHAR, author_position INTEGER, role VARCHAR)"
        )
    con.execute(f"CREATE OR REPLACE TEMP TABLE printed_reads AS {PRINTED}")
    con.execute(
        f"""
        CREATE OR REPLACE TEMP VIEW census_roles AS
        SELECT s.pmcid, s.author_position, s.role FROM assignments s JOIN articles a USING (pmcid)
        WHERE s.pmcid NOT IN (SELECT pmcid FROM printed_reads)
          AND (a.style IN ({TAGGED}, 'contrib_text') OR s.pmcid NOT IN (SELECT pmcid FROM encoder_assignments))
        UNION ALL
        SELECT pmcid, author_position, role FROM paired WHERE pmcid IN (SELECT pmcid FROM printed_reads)
        UNION ALL
        SELECT e.pmcid, e.author_position, e.role FROM encoder_assignments e JOIN articles a USING (pmcid)
        WHERE e.role IS NOT NULL AND a.{ENCODER_READS} AND e.author_position BETWEEN 1 AND a.n_authors"""
    )
    con.execute(
        f"""
        CREATE OR REPLACE TEMP VIEW census_articles AS
        SELECT a.* REPLACE (
                   CASE WHEN a.n_authors_with_roles IS NULL THEN NULL ELSE coalesce(n.n, 0)::INTEGER END
                   AS n_authors_with_roles),
               CASE WHEN a.pmcid IN (SELECT pmcid FROM printed_reads) THEN 'text'
                    WHEN a.style IN ({TAGGED}) THEN 'tags'
                    WHEN a.style = 'contrib_text' THEN 'rules'
                    WHEN a.pmcid IN (SELECT pmcid FROM encoder_assignments) AND a.{ENCODER_READS} THEN 'encoder'
                    WHEN a.style = 'statement_text' THEN 'rules' END AS reader
        FROM articles a LEFT JOIN (
            SELECT pmcid, count(DISTINCT author_position) AS n FROM census_roles GROUP BY pmcid
        ) n USING (pmcid)"""
    )
