import gzip
import hashlib

import pytest
from helpers import article, contrib
from lxml import etree

from census import bulk, cli, jats, rows, store, trim

UNIT = "PMC1_PMC9.xml.gz"
BODY = (
    "<body><sec><title>Methods</title><p>We measured things at length.</p></sec>"
    "<sec><title>Declarations</title><p>Funding: none.</p>"
    "<sec><title>Author contributions</title><p>AS: software. BJ: visualization, software.</p></sec></sec></body>"
)
XML = (
    article(
        contrib("Ann", "Smith") + contrib("Bo", "Jones"),
        "<ref-list><ref>A cited paper</ref></ref-list>"
        # BJS: a reference list inside the contributions <sec> is statement text to the parser, so it stays.
        "<sec><title>Author contributions</title><p>Ann Smith (Software).</p><ref-list><ref>Kept</ref></ref-list></sec>",
    )
    .replace(b"</front>", b"</front>" + BODY.encode())
    .replace(
        b"</article>",
        b"<sub-article><front><article-meta/></front><body>A decision letter</body></sub-article></article>",
    )
)

# A translation in a sub-article holds the only statement, and its body has nothing the parser reads.
TRANSLATED = (
    article(contrib("Ann", "Smith") + contrib("Bo", "Jones"))
    .replace(
        b"</article>",
        b"<sub-article><front><article-meta/></front><body><p>Translated methods</p></body><back><sec>"
        b"<title>Author contributions</title><p>AS: software. BJ: validation.</p></sec></back></sub-article></article>",
    )
    .replace(b">PMC1<", b">PMC3<")
)


@pytest.fixture
def setup(tmp_path, monkeypatch):
    cache, snapshots = tmp_path / "bulk", tmp_path / "snapshots"
    cache.mkdir(), snapshots.mkdir()
    body = gzip.compress(b"<articles>" + XML + XML.replace(b">PMC1<", b">PMC2<") + TRANSLATED + b"</articles>")
    (cache / UNIT).write_bytes(body)
    digest = hashlib.sha256(body).hexdigest()
    (snapshots / "t.files.csv").write_text(f"unit,listed_date,sha256\n{UNIT},2026-10-03 04:02,{digest}\n")
    monkeypatch.setattr(cli, "SNAPSHOTS", snapshots)
    args = ["trim", "--snapshot", "t", "--cache", str(cache), "--out", str(tmp_path / "trim"), "--processes", "0"]
    return cache, tmp_path / "trim", body, digest, args


def test_trim_keeps_what_the_parser_reads_and_answers_for_the_original(setup):
    cache, out, body, digest, args = setup
    assert cli.main(args) == 0
    assert (cache / UNIT).read_bytes() == body  # the originals are only read
    text = gzip.decompress((out / UNIT).read_bytes())
    for gone in (b"We measured", b"A cited paper", b"A decision letter", b"Funding", b"Translated methods"):
        assert gone not in text
    assert b"<title>Declarations</title>" in text and b"AS: software" in text and b"Kept" in text
    [row] = trim.manifest(out).values()
    assert (row["bytes"], row["sha256"], row["trimmed_bytes"]) == (
        str(len(body)),
        digest,
        str(len(text_gz := (out / UNIT).read_bytes())),
    )
    assert row["trimmed_sha256"] == hashlib.sha256(text_gz).hexdigest()
    assert rows.parse_file(out / UNIT, UNIT) == rows.parse_file(cache / UNIT, UNIT)
    # A run on the trimmed cache records, and checks against the pin, the original's size and hash.
    source = bulk.BulkSource([{"unit": UNIT, "sha256": digest}], out)
    found, record = source.read(UNIT)
    assert (len(found), record["finished"], record["sha256"], record["size"]) == (3, True, digest, len(body))
    assert cli.main(args) == 0 and len(trim.manifest(out)) == 1  # a rerun skips what is done
    (out / UNIT).write_bytes(gzip.compress(b"<articles/>"))  # a changed copy is refused, not read
    found, record = bulk.BulkSource([{"unit": UNIT, "sha256": digest}], out).read(UNIT)
    assert (found, record["finished"]) == ([], False) and "not the" in record["error"]
    with pytest.raises(ValueError, match="trimmed copy hashes to"):
        trim.fingerprints(out / UNIT, trim.manifest(out))


def test_trim_refuses_a_copy_that_parses_differently(setup, monkeypatch, capsys):
    _, out, _, _, args = setup
    real = trim.trim_article

    def too_much(element):
        real(element)
        for back in element.findall("back"):
            element.remove(back)

    monkeypatch.setattr(trim, "trim_article", too_much)
    assert cli.main(args) == 2
    assert "differing: ['PMC1', 'PMC2']" in capsys.readouterr().err
    assert sorted(p.name for p in out.iterdir()) == [".trim.lock"]


def test_trim_refuses_a_file_that_is_not_the_pinned_one(setup, capsys):
    cache, out, _, _, args = setup
    (cache / UNIT).write_bytes(gzip.compress(b"<articles/>"))
    assert cli.main(args) == 2
    assert "is not the pinned" in capsys.readouterr().err and sorted(p.name for p in out.iterdir()) == [".trim.lock"]


def test_trim_never_writes_into_its_cache(setup):
    cache, _, _, _, args = setup
    assert cli.main([*args, "--out", str(cache)]) == 1


def test_a_new_parser_rechecks_the_copies_and_bulk_warns_about_unchecked_ones(setup, monkeypatch, capsys):
    _, out, _, digest, args = setup
    assert cli.main(args) == 0
    first = trim.manifest(out)[UNIT]["parser"]
    monkeypatch.setattr(store, "PARSER_VERSION", "next")
    real = cli.parse_file
    monkeypatch.setattr(cli, "parse_file", lambda path, unit: real(path, unit)[: 1 if path.parent == out else 3])
    assert cli.main(args) == 2  # the copy no longer parses like its original: it stays unmarked
    assert "parses differently" in capsys.readouterr().err and trim.manifest(out)[UNIT]["parser"] == first
    pin = cli.SNAPSHOTS / "t.files.csv"
    bulk_args = ["bulk", "--snapshot", "t", "--db", str(out.parent / "b.duckdb"), "--cache", str(out)]
    assert cli.main([*bulk_args, "--processes", "0"]) == 0
    assert "1 trimmed copies, e.g. PMC1_PMC9.xml.gz, were never checked against parser next" in capsys.readouterr().err
    monkeypatch.setattr(cli, "parse_file", real)
    assert cli.main(args) == 0
    assert trim.manifest(out)[UNIT]["parser"] == f"{first} next"
    assert cli.main([*bulk_args, "--processes", "0", "--fresh"]) == 0
    assert "warning" not in capsys.readouterr().err and digest in pin.read_text()


@pytest.mark.parametrize("changed", ["copy", "pin"])
def test_trim_rebuilds_invalid_copies_on_rerun(setup, changed):
    cache, out, body, digest, args = setup
    assert cli.main(args) == 0
    if changed == "copy":
        (out / UNIT).write_bytes(b"damaged")
    else:
        body = gzip.compress(gzip.decompress(body).replace(b">PMC3<", b">PMC4<"))
        (cache / UNIT).write_bytes(body)
        digest = hashlib.sha256(body).hexdigest()
        pin = cli.SNAPSHOTS / "new.files.csv"
        pin.write_text(f"unit,listed_date,sha256\n{UNIT},2026-10-10 04:02,{digest}\n")
        args += ["--snapshot", "new"]

    assert cli.main(args) == 0
    found, record = bulk.BulkSource([{"unit": UNIT, "sha256": digest}], out).read(UNIT)
    assert record["finished"], record.get("error")
    assert found == rows.parse_file(cache / UNIT, UNIT)
    [row] = trim.manifest(out).values()
    assert row["sha256"] == digest
    assert (out / trim.MANIFEST).read_text().count(UNIT) == 1


@pytest.mark.parametrize("new_snapshot", [False, True])
def test_bulk_can_redownload_a_missing_trimmed_copy_as_the_original(setup, new_snapshot):
    _, out, body, digest, args = setup
    assert cli.main(args) == 0
    (out / UNIT).unlink()
    if new_snapshot:
        body = gzip.compress(gzip.decompress(body).replace(b">PMC3<", b">PMC4<"))
        digest = hashlib.sha256(body).hexdigest()

    def download(_url, path):
        path.write_bytes(body)

    source = bulk.BulkSource([{"unit": UNIT, "sha256": digest}], out, download=download)
    for _ in range(2):
        found, record = source.read(UNIT)
        assert record["finished"], record.get("error")
        assert (len(found), record["sha256"], record["size"]) == (3, digest, len(body))


def test_trim_refuses_a_second_writer_for_the_same_output(setup, monkeypatch, capsys):
    _, out, _, _, args = setup
    trim_unit = trim.trim_unit

    def concurrent_trim(*job):
        monkeypatch.setattr(trim, "trim_unit", trim_unit)
        assert cli.main(args) == 1
        assert "another census trim is already running" in capsys.readouterr().err
        return trim_unit(*job)

    monkeypatch.setattr(trim, "trim_unit", concurrent_trim)
    assert cli.main(args) == 0
    assert list(trim.manifest(out)) == [UNIT]


@pytest.mark.parametrize(
    ("statement", "style"),
    [
        ("AS: software. BJ: visualization.", "statement_text"),
        ("Ann Smith wrote the manuscript.", "none"),
    ],
)
def test_trim_keeps_a_body_paragraph_that_opens_with_a_statement_lead(statement, style):
    body = (
        "<body><sec><title>Case report</title><p>A patient.</p></sec><sec><title>DISCLOSURES</title>"
        f"<p>Funding: none.</p><p><bold>Author contributions:</bold> {statement}</p></sec></body>"
    )
    xml = article(contrib("Ann", "Smith") + contrib("Bo", "Jones")).replace(b"</front>", b"</front>" + body.encode())
    root = etree.fromstring(xml, jats.PARSER)
    full = jats.parse_element(root)
    trim.trim_article(root)
    text = etree.tostring(root)
    assert b"A patient" not in text and b"Funding" not in text and b"<title>DISCLOSURES</title>" in text
    assert jats.parse_element(root) == full
    assert (full.statement, full.style) == (statement, style)


@pytest.mark.parametrize(
    "body",
    [
        # the parser never reads a reference list, so dropping it changes nothing
        "<sec><title>Refs</title><ref-list><title>R</title><p>Author contributions: AS: software."
        " BJ: visualization.</p></ref-list></sec>",
        # an fn's title is its first <p><bold>: dropping the "Note" paragraph would make the lead its title
        "<table-wrap><table-wrap-foot><fn><p><bold>Note</bold> x</p><p><bold>Author contributions:</bold>"
        " AS: software. BJ: visualization.</p></fn></table-wrap-foot></table-wrap>",
    ],
)
def test_trimmed_article_parses_as_its_original(body):
    xml = article(contrib("Ann", "Smith") + contrib("Bo", "Jones")).replace(
        b"</front>", f"</front><body><p>Text.</p>{body}</body>".encode()
    )
    full = jats.parse_element(etree.fromstring(xml, jats.PARSER))
    root = etree.fromstring(xml, jats.PARSER)
    trim.trim_article(root)
    assert jats.parse_element(root) == full
