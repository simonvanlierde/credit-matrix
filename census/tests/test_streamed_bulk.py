import csv
import gzip

import pytest
from helpers import article, contrib

from census import bulk, cli, net, store, trim

UNIT = "PMC1_PMC9.xml.gz"
BODY = (
    b"<body><p>Unrelated methods.</p>"
    b"<p>Author contributions: A. Smith: software. B. Jones: visualization.</p>"
    b"<p><bold>Author contributions:</bold> Ann Smith wrote the manuscript.</p></body>"
)
PAYLOAD = gzip.compress(
    b"<articles>"
    + article(contrib("Ann", "Smith") + contrib("Bo", "Jones")).replace(b"</front>", b"</front>" + BODY)
    + b"</articles>"
)


@pytest.fixture
def run(tmp_path, monkeypatch):
    snapshot = tmp_path / "snapshots"
    snapshot.mkdir()
    (snapshot / "t.files.csv").write_text(f"unit,listed_date,sha256\n{UNIT},2026-10-03 04:02,\n")
    calls = []

    def download(url, path):
        calls.append(url)
        path.write_bytes(PAYLOAD)

    monkeypatch.setattr(cli, "SNAPSHOTS", snapshot)
    monkeypatch.setattr(bulk, "download", download)
    db, cache, out = (tmp_path / name for name in ("run.duckdb", "cache", "trim"))
    args = [
        "bulk",
        "--snapshot",
        "t",
        "--db",
        str(db),
        "--cache",
        str(cache),
        "--trim-to",
        str(out),
        "--processes",
        "0",
    ]
    return args, calls, db, cache, out


def test_streamed_bulk_preserves_provenance_and_reuses_the_copy(run):
    args, calls, db, cache, out = run
    assert cli.main(args) == 0
    assert len(calls) == 1 and not cache.exists()
    assert not list((out / ".bulk-downloads").glob("*.gz"))
    row = trim.manifest(out)[UNIT]
    with store.connect(db, read_only=True) as con:
        assert con.execute("SELECT size, sha256, finished FROM units").fetchone() == (len(PAYLOAD), row["sha256"], True)
        assert con.execute("SELECT style FROM articles").fetchone() == ("statement_text",)
    text = gzip.decompress((out / UNIT).read_bytes())
    assert b"Unrelated methods" not in text and b"Ann Smith wrote the manuscript" in text
    assert cli.main(args) == 0
    assert cli.main([*args, "--fresh"]) == 0
    assert len(calls) == 1


def test_resume_after_manifest_before_database_commit(run, monkeypatch):
    args, calls, _, _, out = run
    real = store.insert

    def stop(*_):
        raise KeyboardInterrupt

    monkeypatch.setattr(store, "insert", stop)
    with pytest.raises(KeyboardInterrupt):
        cli.main(args)
    assert trim.manifest(out)[UNIT]["sha256"]
    assert (out / ".bulk-downloads" / UNIT).is_file()
    monkeypatch.setattr(store, "insert", real)
    assert cli.main(args) == 0
    assert len(calls) == 1 and not (out / ".bulk-downloads" / UNIT).exists()


@pytest.mark.parametrize("stage", ["manifest", "cleanup"])
def test_resume_on_either_side_of_commit(run, monkeypatch, stage):
    args, calls, db, _, out = run
    staged = out / ".bulk-downloads" / UNIT
    if stage == "manifest":

        def stop(*_):
            raise KeyboardInterrupt

        with monkeypatch.context() as patch:
            patch.setattr(trim, "write_manifest", stop)
            with pytest.raises(KeyboardInterrupt):
                cli.main(args)
        assert not trim.manifest(out)
    else:
        unlink = type(staged).unlink

        def stop(path, *args, **kwargs):
            if path == staged:
                raise KeyboardInterrupt
            return unlink(path, *args, **kwargs)

        with monkeypatch.context() as patch:
            patch.setattr(type(staged), "unlink", stop)
            with pytest.raises(KeyboardInterrupt):
                cli.main(args)
        with store.connect(db, read_only=True) as con:
            assert con.execute("SELECT finished FROM units").fetchone() == (True,)
    assert staged.is_file()
    assert cli.main(args) == 0
    assert len(calls) == 1 and not staged.exists()


def test_refuses_a_bad_trim_and_keeps_the_staged_original(run, monkeypatch, capsys):
    args, calls, db, _, out = run

    def bad_trim(_, dest):
        dest.write_bytes(gzip.compress(b"<articles/>"))

    with monkeypatch.context() as patch:
        patch.setattr(trim, "trim_file", bad_trim)
        assert cli.main(args) == 2
    assert "trim failed" in capsys.readouterr().err
    assert (out / ".bulk-downloads" / UNIT).read_bytes() == PAYLOAD
    assert not (out / UNIT).exists() and not trim.manifest(out)
    with store.connect(db, read_only=True) as con:
        assert con.execute("SELECT finished FROM units").fetchone() == (False,)
    assert cli.main(args) == 0 and len(calls) == 1


def test_workers_can_trim_a_read_only_seed_cache(run, monkeypatch):
    args, _, _, cache, out = run
    cache.mkdir()
    original = cache / UNIT
    original.write_bytes(PAYLOAD)
    monkeypatch.setattr(bulk, "download", net.download)
    assert cli.main([*args, "--processes", "2"]) == 0
    assert original.read_bytes() == PAYLOAD
    assert UNIT in trim.manifest(out)


def test_refuses_a_changed_copy_and_preserves_a_leftover_original(run, capsys):
    args, calls, _, _, out = run
    assert cli.main(args) == 0
    staged = out / ".bulk-downloads" / UNIT
    staged.write_bytes(PAYLOAD)
    (out / UNIT).write_bytes(gzip.compress(b"<articles/>"))
    assert cli.main(args) == 1
    assert "missing or changed trimmed copy" in capsys.readouterr().err
    assert staged.read_bytes() == PAYLOAD and len(calls) == 1


def test_recovers_an_interrupted_snapshot_marker(run):
    args, calls, _, _, out = run
    out.mkdir()
    interrupted = out / ".bulk-snapshot.123.456.tmp"
    interrupted.write_text("partial")
    assert cli.main(args) == 0
    assert (out / ".bulk-snapshot").read_text() == "t\n"
    assert not interrupted.exists() and len(calls) == 1


def test_keeps_an_unreadable_original_for_inspection(run, monkeypatch, capsys):
    args, _, _, _, out = run
    body = PAYLOAD[:40]

    def truncated(_, path):
        path.write_bytes(body)

    monkeypatch.setattr(bulk, "download", truncated)
    assert cli.main(args) == 2
    assert "EOFError" in capsys.readouterr().err
    assert (out / ".bulk-downloads" / UNIT).read_bytes() == body
    assert not trim.manifest(out)


def test_resume_waits_for_workers_and_invalidates_queued_work(run):
    args, calls, _, cache, out = run
    out.mkdir()
    files = [{"unit": UNIT}]
    old = bulk.StreamedBulkSource(files, cache, out, "t")
    pending = old.downloads / f"{UNIT}.123.456.tmp"
    pending.write_bytes(PAYLOAD)
    with trim.output_lock(old.downloads, shared=True):
        assert cli.main(args) == 1
        assert pending.read_bytes() == PAYLOAD
    assert cli.main(args) == 0
    assert len(calls) == 1 and not pending.exists()
    with pytest.raises(ValueError, match="superseded"):
        old.read(UNIT)


def test_refuses_a_finished_unit_with_an_unverified_parser(run, capsys):
    args, _, _, _, out = run
    assert cli.main(args) == 0
    manifest = trim.manifest(out)
    manifest[UNIT]["parser"] = "older-parser"
    trim.write_manifest(out, manifest)
    staged = out / ".bulk-downloads" / UNIT
    staged.write_bytes(PAYLOAD)
    assert cli.main(args) == 1
    assert "not verified under this parser" in capsys.readouterr().err
    assert staged.read_bytes() == PAYLOAD


def test_normal_bulk_checks_source_pin_before_network(run, monkeypatch):
    _, _, db, _, _ = run
    with store.connect(db) as con:
        store.pin(con, "source", "pmc")

    def unexpected():
        pytest.fail("normal bulk contacted Europe PMC before checking the database")

    monkeypatch.setattr(bulk, "list_files", unexpected)
    assert cli.main(["bulk", "--snapshot", "new", "--db", str(db)]) == 1
    assert not (cli.SNAPSHOTS / "new.files.csv").exists()


@pytest.mark.parametrize("streamed_first", [False, True])
def test_bulk_excludes_another_writer_of_the_same_snapshot(run, monkeypatch, capsys, streamed_first):
    args, _, db, cache, out = run
    cache.mkdir()
    (cache / UNIT).write_bytes(PAYLOAD)
    other_cache = cache.with_name("other-cache")
    other_cache.mkdir()
    (other_cache / UNIT).write_bytes(gzip.compress(gzip.decompress(PAYLOAD) + b"\n"))
    other_db = db.with_name("other.duckdb")
    other = ["bulk", "--snapshot", "t", "--db", str(other_db), "--cache", str(other_cache), "--processes", "0"]
    if not streamed_first:
        args = [*args[: args.index("--trim-to")], "--processes", "0"]
        other += ["--trim-to", str(out.with_name("other-trim"))]

    publish = cli._write_files
    overlap = []

    def publish_with_overlap(path, files):
        monkeypatch.setattr(cli, "_write_files", publish)
        overlap.append(cli.main(other))
        publish(path, files)

    monkeypatch.setattr(cli, "_write_files", publish_with_overlap)
    assert cli.main(args) == 0
    assert overlap == [1]
    assert "another census bulk run is already using snapshot t" in capsys.readouterr().err
    assert not other_db.exists()
    with (cli.SNAPSHOTS / "t.files.csv").open(newline="", encoding="utf-8") as file:
        assert next(csv.DictReader(file))["sha256"] == trim.sha256(cache / UNIT)

    (other_cache / UNIT).write_bytes(PAYLOAD)
    assert cli.main(other) == 0


@pytest.mark.parametrize(("platform", "requested", "workers"), [("win32", 2, 1), ("win32", 0, 0), ("linux", 2, 2)])
def test_streamed_bulk_selects_supported_worker_count(run, monkeypatch, platform, requested, workers):
    args, _, _, cache, _ = run
    cache.mkdir()
    (cache / UNIT).write_bytes(PAYLOAD)
    monkeypatch.setattr(bulk, "download", net.download)
    monkeypatch.setattr(cli, "platform", platform, raising=False)
    real_run = cli.pipeline.run
    used = []

    def record_workers(source, db, processes, limit, **kwargs):
        used.append(processes)
        return real_run(source, db, processes, limit, **kwargs)

    monkeypatch.setattr(cli.pipeline, "run", record_workers)
    assert cli.main([*args, "--processes", str(requested)]) == 0
    assert used == [workers]
