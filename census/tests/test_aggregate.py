import json

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from helpers import article, contrib

from census import aggregate, cli, openalex, readers, store

XML = {
    "PMC1": article(
        contrib("Ann", "Smith", "<role>Software</role>")
        + contrib("Bo", "Jones", "<role>Validation</role>")
        + contrib("Cy", "Berg", "<role>Software</role><role>Supervision</role>")
    ),
    "PMC2": article(contrib("Ann", "Smith") + contrib("Bo", "Jones") + contrib("Cy", "Berg")),
    # The middle author holds no role, so does not count towards any share.
    "PMC3": article(
        contrib("Di", "Ma", "<role>Software</role>")
        + contrib("Ed", "Ng")
        + contrib("Fa", "Oz", "<role>Validation</role>")
    ),
    # Two authors: the first is also the last, so the article stays out of the byline table.
    "PMC4": article(
        contrib("Gu", "Po", "<role>Conceptualization</role>") + contrib("Ha", "Qi", "<role>Software</role>")
    ),
    # A single article dated ahead of the snapshot, which must not move the focus year.
    "PMC5": article(contrib("Io", "Ra")),
}
YEARS = {"PMC1": 2023, "PMC2": 2023, "PMC3": 2024, "PMC4": 2024, "PMC5": 2025}


@pytest.fixture
def db(tmp_path):
    path = tmp_path / "o.duckdb"
    con = store.connect(path)
    unit: store.Unit = {"unit": "u1", "sha256": "ab", "articles": len(XML), "retries": 0, "finished": True}
    store.insert(con, [store.rows_for(pmcid, "all", xml) for pmcid, xml in XML.items()], unit)
    con.execute("UPDATE articles SET article_type = 'research-article'")
    con.executemany("UPDATE articles SET year = ? WHERE pmcid = ?", [[y, p] for p, y in YEARS.items()])
    con.close()
    return path


def with_fields(db):
    """Stand in for `census fields`: the view the fields query and the completeness check read."""
    con = store.connect(db)
    con.execute(
        "CREATE VIEW article_fields AS SELECT * FROM (VALUES ('PMC1', 'Medicine'), ('PMC2', 'Medicine'),"
        " ('PMC3', 'Physics')) t(pmcid, field)"
    )
    con.close()


def run(db, out, **kwargs) -> dict:
    with store.connect(db, read_only=True) as con:
        aggregate.aggregate(con, out, "t", partial=True, **kwargs)
    return json.loads(out.read_text(encoding="utf-8"))


def test_aggregate_counts_without_names(db, tmp_path):
    out = tmp_path / "census.json"
    with store.connect(db, read_only=True) as con:
        with pytest.raises(ValueError, match="fields missing"):
            aggregate.aggregate(con, out, "t")
        # Every group here is under the default size floor.
        size = aggregate.aggregate(con, out, "t", partial=True, min_articles=1)
    text = out.read_text(encoding="utf-8")
    assert size == len(text.encode())
    assert "Smith" not in text and "PMC1" not in text
    data = json.loads(text)
    assert data["snapshot"] == "t" and data["complete"] is False and data["fields"] == []
    assert {"dataset_version", "code_commit", "openalex_sources"} <= data.keys()
    assert data["license"] == "https://creativecommons.org/publicdomain/zero/1.0/"
    assert [row["year"] for row in data["years"]] == [2023, 2024, 2025]
    # Four roles over the three authors with roles in PMC1.
    assert data["years"][0] == {
        "year": 2023,
        "articles": 2,
        "with_roles": 1,
        "roles_per_author": 1.33,
        "explicit_credit": 1,
    }
    assert "narrative_roles" not in data["years"][0]
    assert data["styles"][0] == {"year": 2023, "style": "contrib_text", "articles": 1}
    shares = {(r["role"], r["place"]): r["share"] for r in data["roles"]}
    # Five authors with roles in PMC1 and PMC3; PMC3's roleless middle author is not among them.
    assert shares[("software", "all")] == 0.6
    assert shares[("validation", "all")] == 0.4
    assert shares[("software", "first")] == 1.0
    assert shares[("validation", "middle")] == 1.0
    assert shares[("software", "last")] == shares[("validation", "last")] == shares[("supervision", "last")] == 0.5
    assert ("validation", "first") not in shares
    assert ("conceptualization", "all") not in shares  # PMC4 has two authors


def test_aggregate_counts_articles_with_openalex_roles(db, tmp_path):
    with_fields(db)
    cache = tmp_path / "complete.jsonl"
    cache.write_text(
        json.dumps(
            {
                "dois": ["10.1/pmc1", "10.1/pmc2", "10.1/pmc3", "10.1/pmc4"],
                "fetched": "2026-11-26",
                "works": [
                    ["10.1/pmc1", 3, [[1, "software"], [2, "validation"]]],
                    ["10.1/pmc2", 3, [[1, "software"]]],
                    ["10.1/pmc4", 3, [[1, "software"]]],
                ],
            }
        )
        + "\n"
    )
    with store.connect(db) as con:
        con.execute("UPDATE articles SET doi = 'https://doi.org/10.1/' || pmcid")
    data = run(db, tmp_path / "census.json", min_articles=1, openalex_cache=cache)
    # PMC1 counts once, PMC2 has no census roles, PMC3 was looked up with no result, PMC4 has a different byline size.
    assert [(y["year"], y["with_roles"], y["with_openalex"]) for y in data["years"]] == [
        (2023, 1, 1),
        (2024, 2, 0),
        (2025, 0, 0),
    ]
    assert data["openalex_roles_fetched"] == "2026-11-26"
    assert data["openalex_lookups"] == {"eligible": 3, "queried": 3}


def test_aggregate_omits_openalex_without_a_fetch(db, tmp_path):
    con = store.connect(db)
    con.execute("CREATE TABLE openalex_assignments (pmcid VARCHAR, author_position INTEGER, role VARCHAR)")
    con.close()
    data = run(db, tmp_path / "census.json", min_articles=1)
    assert all("with_openalex" not in y for y in data["years"])
    assert data["openalex_roles_fetched"] is None


def test_aggregate_omits_openalex_after_a_label_run(db, tmp_path):
    with_fields(db)
    cache = tmp_path / "openalex.jsonl"
    cache.write_text(
        json.dumps({"dois": ["10.1/one"], "fetched": "2026-11-26", "works": [["10.1/one", 3, [[1, "software"]]]]})
        + "\n"
    )
    with store.connect(db) as con:
        con.execute("UPDATE articles SET doi = '10.1/one' WHERE pmcid = 'PMC1'")
        con.execute("UPDATE articles SET doi = '10.1/three' WHERE pmcid = 'PMC3'")
        con.execute("UPDATE articles SET doi = 'invalid' WHERE pmcid = 'PMC4'")
        openalex.write(con, {"PMC1": ("10.1/one", 3)}, cache)
    data = run(db, tmp_path / "out.json", min_articles=1, openalex_cache=cache)
    assert all("with_openalex" not in y for y in data["years"])
    assert data["openalex_roles_fetched"] is None
    assert data["openalex_lookups"] == {"eligible": 2, "queried": 1}


def test_aggregate_fields_publishers_and_floors(db, tmp_path):
    with_fields(db)
    data = run(db, tmp_path / "census.json", min_articles=2)
    assert data["complete"] is True
    # 2025 holds one article, under the floor, so 2024 is the newest year and 2023 the focus year.
    assert data["focus_year"] == 2023
    # 2023 has one article with roles, under the floor, so the series starts in 2024.
    assert [row["year"] for row in data["years"]] == [2024]
    assert {row["year"] for row in data["styles"]} == {2024}
    assert data["fields"] == [{"field": "Medicine", "articles": 2, "with_roles": 1}]
    assert data["publishers"] == [{"publisher": "Test Press", "articles": 2, "with_roles": 1}]


def test_aggregate_command_refuses_incomplete(db, tmp_path, capsys):
    out = tmp_path / "census.json"
    assert cli.main(["aggregate", "--db", str(db), "--out", str(out)]) == 1
    assert "--partial" in capsys.readouterr().err
    assert cli.main(["aggregate", "--db", str(db), "--out", str(out), "--partial"]) == 0
    assert json.loads(out.read_text(encoding="utf-8"))["years"] == []  # under the size floor


def test_aggregate_counts_the_encoder_roles_of_narrative_statements(db, tmp_path):
    parts = tmp_path / "part-00000.parquet"
    # PMC2 is a narrative statement: style none with text. The encoder gives its first two authors roles.
    pq.write_table(
        pa.table({"pmcid": ["PMC2", "PMC2"], "author_position": [1, 2], "role": ["software", "software"]}), parts
    )
    con = store.connect(db)
    con.execute("UPDATE articles SET statement = 'Ann and Bo wrote the code.' WHERE pmcid = 'PMC2'")
    con.close()
    assert run(db, tmp_path / "before.json", min_articles=1)["years"][0]["with_roles"] == 1
    with store.connect(db) as con:
        readers.apply_encoder(con, str(parts), "run-1")
    data = run(db, tmp_path / "after.json", min_articles=1)
    assert data["encoder"] == "run-1"
    assert data["years"][0] == {
        "year": 2023,
        "articles": 2,
        "with_roles": 2,
        "roles_per_author": 1.2,
        "explicit_credit": 1,
        "narrative_roles": 1,
    }
    assert data["years"][1]["narrative_roles"] == 0
    assert "paired" not in data
    with store.connect(db) as con:
        con.execute("UPDATE articles SET statement = 'Conceptualization: XX' WHERE pmcid = 'PMC2'")
    # Explicit terms with an unresolved author can still go to the encoder, but this is not narrative prose.
    recovered = run(db, tmp_path / "unmatched.json", min_articles=1)["years"][0]
    assert recovered["with_roles"] == 2
    assert recovered["explicit_credit"] == 1
    assert recovered["narrative_roles"] == 0


def test_year_series_starts_with_credit_not_narrative_roles(db, tmp_path):
    parts = tmp_path / "part-00000.parquet"
    pq.write_table(pa.table({"pmcid": ["PMC2"], "author_position": [1], "role": ["software"]}), parts)
    with store.connect(db) as con:
        # A narrative statement a year before any CRediT one: its encoder roles do not start the series.
        con.execute("UPDATE articles SET statement = 'Ann wrote the code.', year = 2022 WHERE pmcid = 'PMC2'")
        readers.apply_encoder(con, str(parts), "run-1")
    data = run(db, tmp_path / "out.json", min_articles=1)
    assert data["years"][0]["year"] == 2023
    assert "with_credit" not in data["years"][0]


@pytest.mark.parametrize(
    ("read", "statement", "expected"),
    [
        (False, "Io maintained the software.", None),
        (True, "Io maintained the software.", 0),
        (False, "Conceptualization: XX", 0),
    ],
)
def test_narrative_series_requires_coverage_of_current_prose_statements(db, tmp_path, read, statement, expected):
    with_fields(db)
    with store.connect(db) as con:
        con.execute("UPDATE articles SET statement = 'Ann wrote the code.' WHERE pmcid = 'PMC2'")
        con.execute("CREATE TABLE encoder_assignments (pmcid VARCHAR, author_position INTEGER, role VARCHAR)")
        con.execute("INSERT INTO encoder_assignments VALUES ('PMC2', 1, 'software')")
        con.execute("INSERT INTO meta VALUES ('encoder', 'run-1')")
        con.execute("UPDATE articles SET statement = ? WHERE pmcid = 'PMC5'", [statement])
        if read:
            con.execute("INSERT INTO encoder_assignments VALUES ('PMC5', NULL, NULL)")
    data = run(db, tmp_path / "out.json", min_articles=1)
    assert data["complete"]
    assert data["years"][-1].get("narrative_roles") == expected
    assert data["years"][0].get("narrative_roles") == 1
