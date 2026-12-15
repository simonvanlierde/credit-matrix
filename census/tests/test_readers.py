from pathlib import Path

import duckdb
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from helpers import article as jats_article
from helpers import contrib
from test_modelset import make_db

from census import cli, encoder, modelset, onepass, readers, store
from census.rows import Rows, rows_for


def article(i: int, style: str, statement: str | None, roles: list, paired: list | None = None) -> Rows:
    fields = {
        "pmcid": f"PMC{i}",
        "stratum": "all",
        "style": style,
        "authors": ["Ann Smith", "Bo Jones", "Cy Berg"],
        "n_authors": 3,
        "n_authors_with_roles": len({p for p, _ in roles}),
        "statement": statement,
    }
    return Rows(fields, roles=roles, paired=paired or [])


ROWS = [
    article(1, "jats4r", "tagged text", [(1, "software")]),
    article(2, "contrib_text", "1: Software", [(1, "software")], [(2, "resources")]),  # paired is for tagged only
    article(3, "statement_text", "AS: software.", [(1, "software")]),
    article(4, "none", "Ann designed the study.", []),
    article(5, "none", None, []),
]


def fake_run(run):
    checkpoint = run / "checkpoint"
    checkpoint.mkdir(parents=True)
    (checkpoint / "model.safetensors").write_bytes(b"weights")
    (run / "config.json").write_text("{}")
    (run / "best.json").write_text('{"threshold": 0.4}')
    return run


def write_parts(con, path, run, pairs: dict, cut=()):
    """An article with no role has one row with a null position and role."""
    rows = [(p, *pair) for p, found in pairs.items() for pair in (found or [(None, None)])]
    pmcid, position, role = (list(column) for column in zip(*rows, strict=True))
    (inputs,) = modelset.free_text_chunks(con, 20_000)
    metadata = encoder._part_fingerprints(
        inputs, encoder._model_fingerprint(run), encoder._inference_settings("cpu", 32)
    )
    pq.write_table(
        pa.table(
            {
                "pmcid": pa.array(pmcid),
                "author_position": pa.array(position, pa.int32()),
                "role": pa.array(role, pa.string()),
                "truncated": [p in cut for p in pmcid],
            }
        ).replace_schema_metadata(metadata),
        path,
    )


def census(con):
    readers.use_roles(con)
    articles = {
        r[0]: r[1:] for r in con.execute("SELECT pmcid, reader, n_authors_with_roles FROM census_articles").fetchall()
    }
    roles = {}
    for pmcid, position, role in con.execute("SELECT * FROM census_roles").fetchall():
        roles.setdefault(pmcid, set()).add((position, role))
    return articles, roles


def test_without_an_applied_run_the_rules_read_and_narrative_has_no_roles(tmp_path):
    with make_db(tmp_path / "a.duckdb", ROWS) as con:
        articles, roles = census(con)
    assert {p: a[0] for p, a in articles.items()} == {
        "PMC1": "tags",
        "PMC2": "rules",
        "PMC3": "rules",
        "PMC4": None,
        "PMC5": None,
    }
    assert roles == {"PMC1": {(1, "software")}, "PMC2": {(1, "software")}, "PMC3": {(1, "software")}}


def test_applied_encoder_reads_statements_but_not_tags_or_contrib_text(tmp_path):
    parts = tmp_path / "part-00000.parquet"
    run = fake_run(tmp_path / "run-1")
    with make_db(tmp_path / "a.duckdb", ROWS) as con:
        write_parts(
            con,
            parts,
            run,
            {
                "PMC1": [(2, "validation")],  # a tagged article: ignored
                "PMC2": [(2, "validation")],  # contrib_text: ignored
                "PMC3": [(1, "software"), (2, "validation"), (9, "resources")],  # position 9 is no author
                "PMC4": [(1, "conceptualization")],  # narrative
                "PMC5": [],
            },
        )
        assert readers.apply_encoder(con, tmp_path, run) == (2, 4)
        assert con.execute("SELECT value FROM meta WHERE key = 'encoder'").fetchall() == [("run-1",)]
        articles, roles = census(con)
    assert articles["PMC1"] == ("tags", 1) and articles["PMC2"] == ("rules", 1)
    assert articles["PMC3"] == ("encoder", 2) and articles["PMC4"] == ("encoder", 1)
    assert articles["PMC5"] == (None, 0)
    assert roles["PMC1"] == roles["PMC2"] == {(1, "software")}
    assert roles["PMC3"] == {(1, "software"), (2, "validation")}
    assert roles["PMC4"] == {(1, "conceptualization")}


def test_tagged_articles_read_the_printed_statement_unless_it_covers_fewer_authors(tmp_path):
    tags = [(1, "software"), (2, "validation")]
    rows = [
        article(6, "jats4r", "AS: software. BJ: visualization.", tags, [(1, "software"), (2, "visualization")]),
        article(7, "plos_uri", "AS and BJ: software.", tags, [(1, "software"), (2, "software"), (3, "resources")]),
        article(8, "jats4r", "AS: software.", tags, [(1, "software")]),  # BJ missed: keep the tags
        article(9, "plos_uri", "Unparsed words.", tags),  # nothing read: keep the tags
        article(10, "jats4r", "AS: software.", [], [(1, "software")]),  # no tags at all: the text
    ]
    with make_db(tmp_path / "a.duckdb", rows) as con:
        articles, roles = census(con)
    assert articles == {
        "PMC6": ("text", 2),
        "PMC7": ("text", 3),
        "PMC8": ("tags", 2),
        "PMC9": ("tags", 2),
        "PMC10": ("text", 1),
    }
    assert roles["PMC6"] == {(1, "software"), (2, "visualization")}
    assert roles["PMC7"] == {(1, "software"), (2, "software"), (3, "resources")}
    assert roles["PMC8"] == roles["PMC9"] == set(tags)


def test_apply_refuses_parts_that_miss_a_statement_and_changes_nothing(tmp_path):
    run = fake_run(tmp_path / "run-1")
    with make_db(tmp_path / "a.duckdb", ROWS) as con:
        write_parts(con, tmp_path / "part-00000.parquet", run, {"PMC3": [(1, "software")]})
        with pytest.raises(ValueError, match="1 of the 2 statements"):
            readers.apply_encoder(con, tmp_path, run)
        assert con.execute(
            "SELECT count(*) FROM duckdb_tables() WHERE table_name = 'encoder_assignments'"
        ).fetchone() == (0,)
        assert con.execute("SELECT count(*) FROM meta WHERE key = 'encoder'").fetchone() == (0,)


def test_apply_command_works_on_a_database_another_parser_built(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(cli, "DATA", tmp_path)
    db = tmp_path / "oa-2026-10.duckdb"
    with make_db(db, ROWS) as con:
        con.execute("ALTER TABLE articles DROP COLUMN prose_fallback")
        con.execute("UPDATE meta SET value = 'older' WHERE key = 'parser'")
    argv = ["model", "apply", "--name", "run-1", "--snapshot", "oa-2026-10"]
    assert cli.main(argv) == 1
    assert "no parts" in capsys.readouterr().err
    parts = tmp_path / "model" / "oa-2026-10" / "predictions" / "encoder-run-1-corpus"
    parts.mkdir(parents=True)
    run = fake_run(tmp_path / "model" / "oa-2026-10" / "runs" / "run-1")
    with duckdb.connect(str(db)) as con:
        write_parts(con, parts / "part-00000.parquet", run, {"PMC3": [(1, "software")], "PMC4": []}, cut=("PMC4",))
    assert cli.main(argv) == 0
    assert "2 statements, 1 pairs" in capsys.readouterr().out
    with duckdb.connect(str(db), read_only=True) as con:
        assert con.execute("SELECT pmcid, role FROM encoder_assignments WHERE truncated").fetchall() == [("PMC4", None)]
    argv[1] = "compare"
    assert cli.main(argv) == 0
    assert "per year" in capsys.readouterr().out


@pytest.mark.parametrize("changed", ["statement", "authors", "weights", "legacy"])
def test_apply_rejects_stale_parts_without_replacing_applied_roles(tmp_path, changed):
    run = fake_run(tmp_path / "run-1")
    parts = tmp_path / "part-00000.parquet"
    with make_db(tmp_path / "a.duckdb", ROWS) as con:
        write_parts(con, parts, run, {"PMC3": [(1, "software")], "PMC4": []})
        readers.apply_encoder(con, tmp_path, run)
        write_parts(con, parts, run, {"PMC3": [(2, "validation")], "PMC4": []})
        if changed == "statement":
            con.execute("UPDATE articles SET statement = 'AS: validation' WHERE pmcid = 'PMC3'")
        elif changed == "authors":
            con.execute("UPDATE articles SET authors = list_reverse(authors) WHERE pmcid = 'PMC3'")
        elif changed == "weights":
            (run / "checkpoint/model.safetensors").write_bytes(b"updated weights")
        else:
            pq.write_table(pq.read_table(parts).replace_schema_metadata(None), parts)

        with pytest.raises(ValueError, match="move the old parts aside"):
            readers.apply_encoder(con, tmp_path, run)
        assert con.execute("SELECT author_position, role FROM encoder_assignments WHERE pmcid = 'PMC3'").fetchall() == [
            (1, "software")
        ]


@pytest.mark.parametrize(
    "change", ["unchanged", "statement", "ordered byline", "routing", "eligible style", "new article", "cohort"]
)
def test_article_writes_keep_only_current_encoder_roles(tmp_path, change):
    run = fake_run(tmp_path / "run-1")
    with make_db(tmp_path / "a.duckdb", ROWS) as con:
        census(con)  # Reading an unapplied database creates a temporary assignment table.
        write_parts(con, tmp_path / "part-00000.parquet", run, {"PMC3": [(2, "validation")], "PMC4": []})
        readers.apply_encoder(con, tmp_path, run)
        item = article(3, "statement_text", "AS: software.", [(1, "software")])
        if change == "statement":
            item.article["statement"] = "AS: visualization."
        elif change == "ordered byline":
            item.article["authors"] = ["Bo Jones", "Ann Smith", "Cy Berg"]
        elif change == "routing":
            item.article["style"] = "contrib_text"
        elif change == "eligible style":
            item.article["style"] = "none"
        elif change == "new article":
            item.article["pmcid"] = "PMC6"
        elif change == "cohort":
            item.article["prose_fallback"] = True
        store.insert(con, [item])

        articles, roles = census(con)
        if change in {"unchanged", "new article", "eligible style"}:
            assert articles["PMC3"] == ("encoder", 1)
            assert roles["PMC3"] == {(2, "validation")}
        else:
            assert articles["PMC3"] == ("rules", 1)
            assert roles["PMC3"] == {(1, "software")}
            assert con.execute("SELECT COUNT(*) FROM encoder_assignments WHERE pmcid = 'PMC3'").fetchone() == (0,)
        assert articles["PMC4"] == ("encoder", 0)
        if change == "new article":
            assert articles["PMC6"] == ("rules", 1)
        assert con.execute("SELECT value FROM meta WHERE key = 'encoder'").fetchone() == ("run-1",)


def test_apply_reads_same_shard_that_was_checked(tmp_path, monkeypatch):
    run = fake_run(tmp_path / "run-1")
    parts = tmp_path / "part-00000.parquet"
    with make_db(tmp_path / "a.duckdb", ROWS) as con:
        write_parts(con, parts, run, {"PMC3": [(2, "validation")], "PMC4": []})
        replacement = tmp_path / "replacement.parquet"
        write_parts(con, replacement, run, {"PMC3": [(1, "software")], "PMC4": []})
        check = encoder._check_part

        def replace_after_check(part, expected):
            check(part, expected)
            replacement.replace(parts)

        monkeypatch.setattr(encoder, "_check_part", replace_after_check)
        readers.apply_encoder(con, tmp_path, run)
        assert census(con)[1]["PMC3"] == {(2, "validation")}


def test_apply_refuses_shards_from_different_inference_settings(tmp_path, monkeypatch):
    run = fake_run(tmp_path / "run-1")
    out = tmp_path / "parts"
    other = tmp_path / "other"

    def fake_reader(*_):
        return lambda rows: ([[[], [], []] for _ in rows], set()), 0.4, 1024

    monkeypatch.setattr(onepass, "reader", fake_reader)
    with make_db(tmp_path / "a.duckdb", ROWS) as con:
        first, *rest = modelset.free_text_chunks(con, 1)
        encoder.predict_corpus(run, [first], out, "cpu", total=1)
        encoder.predict_corpus(run, rest, other, "cuda", total=len(rest))
        for i, part in enumerate(sorted(other.glob("part-*.parquet")), start=1):
            part.replace(out / f"part-{i:05d}.parquet")

        with pytest.raises(ValueError, match="different prediction inputs"):
            readers.apply_encoder(con, out, run)


@pytest.mark.parametrize("interrupted", [False, True])
def test_prediction_shard_does_not_reopen_a_temporary_file(tmp_path, monkeypatch, interrupted):
    run = fake_run(tmp_path / "run-1")
    out = tmp_path / "parts"
    rows = [{"pmcid": "PMC1", "statement": "Ann wrote the paper.", "authors": ["Ann Smith"]}]
    monkeypatch.setattr(onepass, "reader", lambda *_: (lambda rows: ([[[]] for _ in rows], set()), 0.4, 1024))
    write = pq.write_table

    def write_shard(table, path):
        # A writer must not need to reopen a file held open for deletion on Windows.
        assert not Path(path).exists()
        assert not (out / "part-00000.parquet").exists()
        write(table, path)
        if interrupted:
            raise OSError("could not finish the shard")

    monkeypatch.setattr(pq, "write_table", write_shard)
    if interrupted:
        with pytest.raises(OSError, match="could not finish the shard"):
            encoder.predict_corpus(run, [rows], out, "cpu", total=1)
        assert not list(out.iterdir())
    else:
        assert encoder.predict_corpus(run, [rows], out, "cpu", total=1) == 1
        assert list(out.iterdir()) == [out / "part-00000.parquet"]
        assert pq.read_table(out / "part-00000.parquet")["pmcid"].to_pylist() == ["PMC1"]


@pytest.mark.parametrize(
    ("size", "prose_batches"), [(3, [["PMC0", "PMC6", "PMC7"], ["PMC8"]]), (4, [["PMC0", "PMC6", "PMC7", "PMC8"]])]
)
def test_fallback_corpus_shards_leave_existing_encoder_batches_unchanged(tmp_path, monkeypatch, size, prose_batches):
    run = fake_run(tmp_path / "run-1")
    out = tmp_path / "parts"
    read = []

    def fake_reader(*_):
        def predict(rows):
            read.append([r["pmcid"] for r in rows])
            return [[[] for _ in r["authors"]] for r in rows], set()

        return predict, 0.4, 1024

    monkeypatch.setattr(onepass, "reader", fake_reader)
    with make_db(tmp_path / "a.duckdb", ROWS) as con:
        assert encoder.predict_corpus(run, modelset.free_text_chunks(con, size), out, "cpu", total=3) == 3
        xml = jats_article(contrib("Ann", "Smith"), "<p>Author contributions: Ann Smith wrote the paper.</p>")
        store.insert(con, [rows_for(f"PMC{i}", "all", xml) for i in (0, 6, 7, 8)])
        assert [[r["pmcid"] for r in part] for part in modelset.free_text_chunks(con, size, limit=4)] == [
            ["PMC2", "PMC3", "PMC4"],
            ["PMC0"],
        ]
        assert encoder.predict_corpus(run, modelset.free_text_chunks(con, size), out, "cpu", total=7) == 4
        assert read == [["PMC2", "PMC3", "PMC4"], *prose_batches]
        assert readers.apply_encoder(con, out, run) == (6, 0)
