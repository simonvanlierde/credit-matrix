"""Trimmed copies of the bulk files: what the parser reads, at about a sixth of the size.

Each article keeps its front matter, its back matter without the reference list, and in the body only the
elements the parser reads (statement candidates: jats._CANDIDATE_TAGS with a title that passes its word
filter, and paragraphs that pass jats._lead; per-author footnotes) and the sections around them.
Sub-articles go unless they hold such an element, and then are trimmed the same way. A copy is kept only
when it parses to the same rows as its original. A later parser that reads elsewhere in the body needs the
originals, and Europe PMC keeps no old files: delete originals only once a full rebuild matches on the
trimmed copies.

The cache's MANIFEST lists each copy with its original's size and sha256, so a run or a release check on
the trimmed cache still answers for the pinned originals.
"""

import csv
import gzip
import hashlib
import sys
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path

from lxml import etree

from census.jats import _CANDIDATE_TAGS, _CON_ID_RE, _TITLE_WORD_RE, _lead
from census.net import replacing
from census.rows import Rows, parse_file
from census.runinfo import sha256
from census.store import PARSER_VERSION

MANIFEST = "trimmed.csv"
FIELDS = ["unit", "bytes", "sha256", "trimmed_bytes", "trimmed_sha256", "trim_code", "parser"]
TRIM_CODE = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()[:12]


def _candidate(el: etree._Element) -> bool:
    """The filter at the top of jats._statement_candidates: could the statement search pick `el`?"""
    if el.tag not in _CANDIDATE_TAGS:
        return False
    if el.tag == "notes" and "contribution" in (el.get("notes-type") or ""):
        return True
    title = el.find("p/bold" if el.tag == "fn" else "title")
    raw = " ".join(title.itertext()) if title is not None else ""
    return not raw.isascii() or bool(_TITLE_WORD_RE.search(raw))


def _read(el: etree._Element) -> bool:
    """Does the parser read `el`: a statement candidate, a paragraph that may open with a statement's lead
    phrase (or an fn holding one), or a per-author footnote (jats.parse_element's `fns`)?"""
    if el.tag == "p":
        return _lead(el)
    if el.tag == "fn" and any(map(_lead, el.iterfind("p"))):
        return True  # whole: its first <p><bold> is its title to the parser
    if el.tag == "fn" and (el.get("fn-type") == "con" or _CON_ID_RE.fullmatch(el.get("id", ""))):
        return True
    return _candidate(el)


def _prune(el: etree._Element) -> bool:
    """Drop every child of `el` that neither is nor holds an element the parser reads; True when `el` holds one."""
    if _read(el):
        return True
    keep = False
    for child in list(el):
        if isinstance(child.tag, str) and _prune(child):
            keep = True
        elif child.tag != "title":
            el.remove(child)
    return keep


def trim_article(article: etree._Element) -> None:
    # The parser walks sub-articles too: a translation can hold the only contributions statement.
    for sub in article.findall("sub-article"):
        if not any(map(_read, sub.iter())):
            article.remove(sub)
    for body in list(article.iter("body")):
        _prune(body)
    for refs in list(article.iter("ref-list")):
        # BJS puts the references inside the contributions <sec>: the parser reads them as statement text.
        if not any(map(_read, refs.iterancestors())) and (parent := refs.getparent()) is not None:
            parent.remove(refs)


def trim_file(src: Path, dest: Path) -> None:
    with gzip.open(src) as stream, gzip.open(dest, "wb", compresslevel=6) as out:
        out.write(b"<articles>")
        # The options parse_file reads with, so the copy holds what the parser would see.
        articles = etree.iterparse(
            stream, tag="article", resolve_entities=False, no_network=True, remove_comments=True, remove_pis=True
        )
        for _, article in articles:
            parent = article.getparent()
            if parent is not None and parent.tag != "articles":
                continue  # a nested <article>, trimmed and written with the one around it
            trim_article(article)
            out.write(etree.tostring(article, with_tail=False))
            article.clear(keep_tail=False)
            while parent is not None and article.getprevious() is not None:
                del parent[0]
        out.write(b"</articles>")


def trim_unit(src: Path, out: Path, pinned: str, *, original: list[Rows] | None = None) -> dict[str, str]:
    """Trim `src` into `out` and return its manifest row. Raises ValueError, leaving nothing in `out`, when
    `src` is not the pinned file or the copy parses to other rows than the original. Pass rows already read
    from the pinned original to avoid parsing it again."""
    unit = src.name
    if (digest := sha256(src)) != pinned:
        raise ValueError(f"sha256 {digest} is not the pinned {pinned}")
    tmp = out / f".{unit}.part"
    try:
        trim_file(src, tmp)
        full = parse_file(src, unit) if original is None else original
        trimmed = parse_file(tmp, unit)
        if full != trimmed:
            differ = [a.article["pmcid"] for a, b in zip(full, trimmed, strict=False) if a != b]
            raise ValueError(f"{len(full)} articles, {len(trimmed)} trimmed, differing: {differ[:5]}")
        tmp.replace(out / unit)
    finally:
        tmp.unlink(missing_ok=True)
    return {
        "unit": unit,
        "bytes": str(src.stat().st_size),
        "sha256": digest,
        "trimmed_bytes": str((out / unit).stat().st_size),
        "trimmed_sha256": sha256(out / unit),
        "trim_code": TRIM_CODE,
        "parser": PARSER_VERSION,
    }


def manifest(cache: Path) -> dict[str, dict[str, str]]:
    """The cache's trimmed copies by unit; empty for a cache of originals."""
    path = cache / MANIFEST
    if not path.exists():
        return {}
    with path.open(newline="", encoding="utf-8") as fh:
        return {row["unit"]: row for row in csv.DictReader(fh)}


@contextmanager
def output_lock(out: Path, *, shared: bool = False) -> Generator[None]:
    """Exclude writers, or take a shared lease alongside other workers."""
    with (out / ".trim.lock").open("a+b") as lock:
        try:
            if sys.platform == "win32":
                import msvcrt

                msvcrt.locking(lock.fileno(), msvcrt.LK_NBRLCK if shared else msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                mode = fcntl.LOCK_SH if shared else fcntl.LOCK_EX
                fcntl.flock(lock.fileno(), mode | fcntl.LOCK_NB)
        except (BlockingIOError, PermissionError) as error:
            raise ValueError(f"another census trim is already running in {out}") from error
        yield


def write_manifest(cache: Path, rows: dict[str, dict[str, str]]) -> None:
    with replacing(cache / MANIFEST) as tmp, tmp.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=FIELDS, lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows.values())


def fingerprints(path: Path, trimmed: dict[str, dict[str, str]], pinned: str | None = None) -> tuple[int, str, str]:
    """Original size, original SHA-256, and on-disk SHA-256. A downloaded original may stand in
    for a missing copy. Other bytes must match the trim manifest when it lists the unit.
    """
    digest = sha256(path)
    row = trimmed.get(path.name)
    if row is None or digest in (pinned, row["sha256"]):
        return path.stat().st_size, digest, digest
    if digest != row["trimmed_sha256"]:
        raise ValueError(f"trimmed copy hashes to {digest}, not the {row['trimmed_sha256']} in {MANIFEST}")
    return int(row["bytes"]), row["sha256"], digest
