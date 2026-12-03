import csv
import hashlib
import json

import pytest
from helpers import article, contrib

from census import cli, release, store, trim

pytest.importorskip("sourceledger")

OPEN = "https://creativecommons.org/licenses/by/4.0/"
RESTRICTED = "https://creativecommons.org/licenses/by-nc/4.0/"
SECRET = "A sentence under a non-commercial licence"
XML = {
    "PMC1": article(contrib("Ann", "Smith", "<role>Software</role>")),
    "PMC2": article(contrib("Bo", "Jones", "<role>Validation</role>")),
}


@pytest.fixture
def setup(tmp_path):
    cache = tmp_path / "bulk"
    cache.mkdir()
    body = b"<bulk file one>"
    (cache / "PMC1_PMC2.xml.gz").write_bytes(body)
    con = store.connect(tmp_path / "o.duckdb")
    unit: store.Unit = {
        "unit": "PMC1_PMC2.xml.gz",
        "size": len(body),
        "sha256": hashlib.sha256(body).hexdigest(),
        "articles": 2,
        "retries": 0,
        "finished": True,
    }
    store.insert(con, [store.rows_for(pmcid, "all", xml) for pmcid, xml in XML.items()], unit)
    con.execute("UPDATE articles SET statement = 'An open statement', license = ? WHERE pmcid = 'PMC1'", [OPEN])
    con.execute("UPDATE articles SET statement = ?, license = ? WHERE pmcid = 'PMC2'", [SECRET, RESTRICTED])
    yield con, cache, tmp_path
    con.close()


def _leaks(out):
    return [p.name for p in out.rglob("*") if p.is_file() and SECRET.encode() in p.read_bytes()]


def test_release_holds_no_restricted_text_and_verify_sees_a_changed_input(setup):
    con, cache, tmp = setup
    out = tmp / "release"
    work = tmp / "ledger"
    # An older run may have built a managed copy in this directory.
    old = work / "data" / "processed" / "bulk-PMC1_PMC2.gz"
    old.parent.mkdir(parents=True)
    old.write_bytes(b"retained from a previous release")
    counts = release.release(con, out, "t", cache, work, partial=True)
    assert counts["statements"] == 1
    assert old.read_bytes() == b"retained from a previous release"
    assert not list(work.glob("build-*"))
    assert not (work / "data" / "raw" / "bulk-PMC1_PMC2.gz").exists()
    files = sorted(p.name for p in (out / "data").iterdir())
    assert files == [
        "articles.parquet",
        "assignments.parquet",
        "attribution.md",
        "inputs.csv",
        "meta.json",
        "openalex_assignments.parquet",
        "readme.md",
        "statements.parquet",
    ]
    # The open statement is in the release, the restricted one in no file and no table.
    shipped = con.sql(f"SELECT statement FROM '{out}/data/statements.parquet'").fetchall()
    assert shipped == [("An open statement",)]
    assert _leaks(out) == []
    (out / "planted.txt").write_text(SECRET)  # positive control: the search sees a leak
    assert _leaks(out) == ["planted.txt"]
    (out / "planted.txt").unlink()
    assert not any(p.name.startswith("bulk-") for p in out.rglob("*"))  # the bulk files are not shipped
    # inputs.csv names the bulk file and its hash; the sources are listed as excluded in the package.
    [row] = csv.DictReader((out / "data" / "inputs.csv").open())
    assert (row["unit"], row["sha256"]) == ("PMC1_PMC2.xml.gz", hashlib.sha256(b"<bulk file one>").hexdigest())
    assert row["trimmed_bytes"] == row["trimmed_sha256"] == ""  # read from the original
    package = json.loads((out / "datapackage.json").read_text())
    assert package["excluded_inputs"] == {
        "bulk-PMC1_PMC2": {"bytes": len(b"<bulk file one>"), "sha256": hashlib.sha256(b"<bulk file one>").hexdigest()}
    }
    assert release.verify(out, cache) == []
    assert package["title"] == "CRediT census t" and package["homepage"].endswith("/census")
    assert [lic["name"] for lic in package["licenses"]] == ["CC0-1.0", "LicenseRef-CC-BY-CC0-as-published"]
    # zstd, not DuckDB's default Snappy: smaller files for the archived release.
    for resource in (r for r in package["resources"] if r["path"].endswith(".parquet")):
        codecs = con.sql(f"SELECT DISTINCT compression FROM parquet_metadata('{out}/{resource['path']}')").fetchall()
        assert set(codecs) <= {("ZSTD",)}, resource["path"]  # an empty table has no row group
    card = " ".join((out / "data/readme.md").read_text().split())
    assert "ORCID iDs, and statement text may name authors. Both are personal data under the GDPR." in card
    assert "request removal of an ORCID or name" in card
    # One byte of one input changes, and verify says which.
    (cache / "PMC1_PMC2.xml.gz").write_bytes(b"<bulk file ONE>")
    [problem] = release.verify(out, cache)
    assert "PMC1_PMC2.xml.gz: input changed" in problem
    # A changed output fails too.
    (cache / "PMC1_PMC2.xml.gz").write_bytes(b"<bulk file one>")
    (out / "data" / "articles.parquet").write_bytes(b"x")
    assert release.verify(out, cache)


def test_release_describes_parquet_columns(setup):
    con, cache, tmp = setup
    out = tmp / "release"
    release.release(con, out, "t", cache, tmp / "ledger", partial=True)
    package = json.loads((out / "datapackage.json").read_text())
    parquet = {r["name"]: r for r in package["resources"] if r["path"].endswith(".parquet")}
    assert set(parquet) == {"articles", "assignments", "openalex_assignments", "statements"}
    types = {"VARCHAR": "string", "INTEGER": "integer", "BOOLEAN": "boolean"}
    card = (out / "data/readme.md").read_text()
    for resource in parquet.values():
        assert resource["format"] == "parquet"
        assert resource["mediatype"] == "application/vnd.apache.parquet"
        columns = con.execute("DESCRIBE SELECT * FROM read_parquet(?)", [str(out / resource["path"])]).fetchall()
        fields = resource["schema"]["fields"]
        assert [(f["name"], f["type"]) for f in fields] == [(name, types[kind]) for name, kind, *_ in columns]
        for field in fields:
            assert field["description"]
            assert field["description"] in card
    descriptions = {
        (name, field["name"]): field["description"]
        for name, resource in parquet.items()
        for field in resource["schema"]["fields"]
    }
    assert "article byline" in descriptions["assignments", "author_position"]
    assert "consortium members" in descriptions["assignments", "author_position"]
    assert "OpenAlex author list" in descriptions["openalex_assignments", "author_position"]
    assert "position and role" in descriptions["articles", "openalex_agrees"]
    assert "not matched by identity" in descriptions["articles", "openalex_agrees"]
    assert all("schema" not in r for r in package["resources"] if not r["path"].endswith(".parquet"))
    assert release.verify(out, cache) == []


def test_release_refuses_a_bulk_file_that_is_not_the_one_read(setup):
    con, cache, tmp = setup
    work = tmp / "ledger"
    (cache / "PMC1_PMC2.xml.gz").write_bytes(b"<bulk file TWO>")
    with pytest.raises(ValueError, match="not the sha256"):
        release.release(con, tmp / "release", "t", cache, work, partial=True)
    assert not (work / "data" / "fetches.jsonl").exists()
    (cache / "PMC1_PMC2.xml.gz").unlink()
    with pytest.raises(ValueError, match="is not in"):
        release.release(con, tmp / "release", "t", cache, tmp / "ledger", partial=True)


def test_release_holds_the_work_lock_through_build(setup, monkeypatch):
    con, cache, tmp = setup
    work = tmp / "ledger"
    out = tmp / "release"
    other = tmp / "other-release"
    sl = release._sourceledger()
    build = sl.build

    def try_second_build(*args, **kwargs):
        with monkeypatch.context() as patch:
            patch.setattr(sl, "build", build)
            with pytest.raises(BlockingIOError, match="another census release"):
                release.release(con, other, "t", cache, work, partial=True)
        return build(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(sl, "build", try_second_build)
        release.release(con, out, "t", cache, work, partial=True)
    assert not other.exists()
    release.release(con, other, "t", cache, work, partial=True)
    assert release.verify(out, cache) == release.verify(other, cache) == []


def test_verify_still_accepts_a_release_without_excluded_fingerprints(setup):
    con, cache, tmp = setup
    out = tmp / "release"
    release.release(con, out, "t", cache, tmp / "ledger", partial=True)
    # SourceLedger 0.6 wrote the input checksums only to inputs.csv.
    descriptor = out / "datapackage.json"
    package = json.loads(descriptor.read_text())
    package.pop("excluded_inputs")
    descriptor.write_text(json.dumps(package))
    sums = out / "SHA256SUMS"
    lines = sums.read_text().splitlines()
    replacement = f"{hashlib.sha256(descriptor.read_bytes()).hexdigest()} *datapackage.json"
    sums.write_text("\n".join(replacement if s.endswith(" *datapackage.json") else s for s in lines) + "\n")
    assert release.verify(out, cache) == []
    (cache / "PMC1_PMC2.xml.gz").write_bytes(b"<bulk file TWO>")
    [problem] = release.verify(out, cache)
    assert "PMC1_PMC2.xml.gz: input changed" in problem


def test_release_refuses_a_byte_count_that_differs_from_the_database(setup):
    con, cache, tmp = setup
    con.execute("UPDATE units SET size = size + 1")
    with pytest.raises(ValueError, match="does not match the byte count in the database"):
        release.release(con, tmp / "release", "t", cache, tmp / "ledger", partial=True)


def test_release_command_and_verify_flag(setup):
    con, cache, tmp = setup
    con.close()
    argv = ["release", "--db", str(tmp / "o.duckdb"), "--out", str(tmp / "release")]
    argv += ["--cache", str(cache), "--work", str(tmp / "ledger")]
    assert cli.main([*argv, "--partial"]) == 0
    assert cli.main([*argv, "--verify"]) == 0
    (cache / "PMC1_PMC2.xml.gz").write_bytes(b"changed")
    assert cli.main([*argv, "--verify"]) == 1


def test_verify_flags_a_stray_file(setup):
    con, cache, tmp = setup
    out = tmp / "release"
    release.release(con, out, "t", cache, tmp / "ledger", partial=True)
    (out / "data" / "stray.txt").write_text("not listed")
    problems = release.verify(out, cache)
    assert any("stray.txt" in p for p in problems)


def test_release_refuses_an_empty_inputs_list(setup):
    con, cache, tmp = setup
    con.execute("UPDATE units SET sha256 = NULL")
    with pytest.raises(ValueError, match="no finished unit"):
        release.release(con, tmp / "release", "t", cache, tmp / "ledger", partial=True)


def test_release_refuses_articles_from_an_unlisted_unit(setup):
    con, cache, tmp = setup
    con.execute("UPDATE articles SET source_unit = 'other.xml.gz' WHERE pmcid = 'PMC2'")
    with pytest.raises(ValueError, match=r"other\.xml\.gz"):
        release.release(con, tmp / "release", "t", cache, tmp / "ledger", partial=True)


def test_release_command_reports_failures_without_a_traceback(setup, capsys):
    con, cache, tmp = setup
    con.close()
    argv = ["release", "--db", str(tmp / "o.duckdb"), "--out", str(tmp / "release")]
    argv += ["--cache", str(cache), "--work", str(tmp / "ledger"), "--partial"]
    assert cli.main(argv) == 0
    assert cli.main(argv) == 1  # the output folder exists
    assert cli.main(["release", "--verify", "--out", str(tmp / "none"), "--cache", str(cache)]) == 1
    capsys.readouterr()


@pytest.mark.parametrize(
    "licence",
    [
        "https://creativecommons.org/licenses/by/1.0/",
        "https://creativecommons.org/licenses/by/2.5/",
        "http://creativecommons.org/licenses/by/2.0/uk/",
        "https://creativecommons.org/licenses/by/3.0/igo/",
        "https://creativecommons.org/licenses/by/3.0/de/",
    ],
)
def test_statements_licence_keeps_the_source_terms(setup, licence):
    con, cache, tmp = setup
    con.execute("UPDATE articles SET license = ? WHERE pmcid = 'PMC1'", [licence])
    out = tmp / "release"
    release.release(con, out, "t", cache, tmp / "ledger", partial=True)
    package = json.loads((out / "datapackage.json").read_text())
    statements = next(r for r in package["resources"] if r["name"] == "statements")
    assert statements["licenses"][0]["name"] == "LicenseRef-CC-BY-CC0-as-published"
    meta = json.loads((out / "data/meta.json").read_text())
    assert meta["licenses"]["statements.parquet"] == statements["licenses"][0]["name"]
    assert "all versions and ports" in (out / "data/readme.md").read_text()
    assert con.execute("SELECT license FROM read_parquet(?)", [str(out / "data/statements.parquet")]).fetchall() == [
        (licence,)
    ]


@pytest.mark.parametrize("relocated", [False, True])
def test_release_records_openalex_cache_without_copying_it(setup, relocated):
    con, cache, tmp = setup
    path = tmp / ("custom-responses.jsonl" if relocated else "openalex-roles.jsonl")
    options = {"openalex_cache": path} if relocated else {}
    path.write_bytes(b"cached OpenAlex responses\n")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    con.execute(
        "CREATE TABLE openalex_assignments (pmcid VARCHAR, author_position INTEGER, role VARCHAR, n_authors INTEGER, cache_sha256 VARCHAR)"
    )
    con.execute("INSERT INTO openalex_assignments VALUES ('PMC1', 1, 'software', 1, ?)", [digest])
    con.execute("INSERT INTO meta VALUES ('openalex_roles_sha256', ?)", [digest])
    out, work = tmp / "release", tmp / "ledger"
    counts = release.release(con, out, "t", cache, work, partial=True, **options)
    assert counts["openalex_assignments"] == 1
    package = json.loads((out / "datapackage.json").read_text())
    assert package["excluded_inputs"]["openalex-role-cache"] == {"bytes": path.stat().st_size, "sha256": digest}
    assert not list(out.rglob("*.jsonl"))
    assert release.verify(out, cache, **options) == []
    path.write_bytes(b"edited OpenAlex responses\n")
    assert any("openalex-role-cache" in p and "SHA-256" in p for p in release.verify(out, cache, **options))
    with pytest.raises(ValueError, match="sha256"):
        release.release(con, tmp / "changed-release", "t", cache, work, partial=True, **options)
    path.unlink()
    with pytest.raises(ValueError, match=r"OpenAlex.*cache"):
        release.release(con, tmp / "missing-release", "t", cache, work, partial=True, **options)

    path.write_bytes(b"cached OpenAlex responses\n")
    con.close()
    argv = [
        "release",
        "--db",
        str(tmp / "o.duckdb"),
        "--out",
        str(tmp / "cli-release"),
        "--cache",
        str(cache),
        "--openalex-cache",
        str(path),
        "--work",
        str(tmp / "cli-work"),
    ]
    assert cli.main([*argv, "--partial"]) == 0
    assert cli.main([*argv, "--verify"]) == 0


@pytest.mark.parametrize("excluded", [None, 42])
def test_verify_reports_malformed_external_input_manifest(setup, excluded):
    con, cache, tmp = setup
    out = tmp / "release"
    release.release(con, out, "t", cache, tmp / "work", partial=True)
    descriptor = out / "datapackage.json"
    package = json.loads(descriptor.read_text())
    package["excluded_inputs"] = excluded
    descriptor.write_text(json.dumps(package))
    assert release.verify(out, cache)
    con.close()
    assert cli.main(["release", "--verify", "--out", str(out), "--cache", str(cache)]) == 1


@pytest.fixture
def trimmed_cache(setup):
    _, cache, tmp = setup
    original = (cache / "PMC1_PMC2.xml.gz").read_bytes()
    trimmed, copy = tmp / "bulk-trim", b"<trimmed>"
    trimmed.mkdir()
    (trimmed / "PMC1_PMC2.xml.gz").write_bytes(copy)
    trim.write_manifest(
        trimmed,
        {
            "PMC1_PMC2.xml.gz": {
                "unit": "PMC1_PMC2.xml.gz",
                "bytes": str(len(original)),
                "sha256": hashlib.sha256(original).hexdigest(),
                "trimmed_bytes": str(len(copy)),
                "trimmed_sha256": hashlib.sha256(copy).hexdigest(),
                "trim_code": "x",
                "parser": "x",
            },
        },
    )
    return trimmed


def test_release_builds_from_a_trimmed_cache_and_verify_checks_it_against_the_originals(setup, trimmed_cache):
    con, cache, tmp = setup
    out = tmp / "release"
    original = (cache / "PMC1_PMC2.xml.gz").read_bytes()
    trimmed = trimmed_cache
    release.release(con, out, "t", trimmed, tmp / "ledger", partial=True)
    copy = (trimmed / "PMC1_PMC2.xml.gz").read_bytes()
    rows = list(csv.DictReader((out / "data" / "inputs.csv").open()))
    assert rows == [
        {
            "unit": "PMC1_PMC2.xml.gz",
            "bytes": str(len(original)),
            "sha256": hashlib.sha256(original).hexdigest(),
            "trimmed_bytes": str(len(copy)),
            "trimmed_sha256": hashlib.sha256(copy).hexdigest(),
        }
    ]
    assert release.verify(out, trimmed) == [] and release.verify(out, cache) == []
    (trimmed / "PMC1_PMC2.xml.gz").write_bytes(b"<trimmed!>")
    [problem] = release.verify(out, trimmed)
    assert "PMC1_PMC2.xml.gz: trimmed copy hashes to" in problem
    with pytest.raises(ValueError, match="trimmed copy hashes to"):
        release.release(con, tmp / "again", "t", trimmed, tmp / "ledger", partial=True)


def test_release_verifies_a_restored_original_in_the_trimmed_cache(setup, trimmed_cache):
    con, cache, tmp = setup
    unit = "PMC1_PMC2.xml.gz"
    (trimmed_cache / unit).write_bytes((cache / unit).read_bytes())
    out = tmp / "release"
    release.release(con, out, "t", trimmed_cache, tmp / "ledger", partial=True)
    assert release.verify(out, trimmed_cache) == []


@pytest.mark.parametrize("use_trimmed", [False, True])
def test_release_checks_the_bytes_sourceledger_records(setup, trimmed_cache, monkeypatch, use_trimmed):
    con, cache, tmp = setup
    sl = release._sourceledger()
    record = sl.record

    def replace_before_record(source, path, **kwargs):
        if source["id"].startswith("bulk-"):
            replacement = path.with_suffix(".replacement")
            replacement.write_bytes(b"changed after the census check")
            replacement.replace(path)
        return record(source, path, **kwargs)

    monkeypatch.setattr(sl, "record", replace_before_record)
    out = tmp / "release"
    with pytest.raises(ValueError, match="hashes to"):
        release.release(con, out, "t", trimmed_cache if use_trimmed else cache, tmp / "ledger", partial=True)
    assert not out.exists()
