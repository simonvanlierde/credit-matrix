"""Read Europe PMC's open-access subset from its bulk files: every OA article, about 9,000 a file.

The files sit at ftp.ebi.ac.uk/pub/databases/pmc/oa/ as PMC<first>_PMC<last>.xml.gz, are replaced
weekly, and keep no old versions. They keep the role markup Europe PMC's REST API strips. A run
pins the listing it started from (file names and dates) and the sha256 of every file it read.
"""

import http.client
import re
import zlib
from pathlib import Path
from typing import NotRequired
from uuid import uuid4

import duckdb
from lxml import etree

from census import store, trim
from census.net import download, get, replacing
from census.rows import Rows, parse_file
from census.store import Unit

BASE = "https://ftp.ebi.ac.uk/pub/databases/pmc/oa/"
_ENTRY_RE = re.compile(r'href="(PMC\d+_PMC\d+\.xml\.gz)".*?(\d{4}-\d\d-\d\d \d\d:\d\d)')


def list_files(base: str = BASE) -> list[dict[str, str]]:
    """Name and listed modification time of every bulk file, in PMCID order."""
    entries = _ENTRY_RE.findall(get(base).decode())
    if not entries:
        raise RuntimeError(f"no bulk files listed at {base}")
    return [
        {"unit": name, "listed_date": date} for name, date in sorted(entries, key=lambda e: int(e[0][3:].split("_")[0]))
    ]


class BulkSource:
    """One unit per bulk file. Reading a unit downloads the file once into `cache` (the downloads are
    the re-parse cache, about 169 GB in all, or 28 GB as `census trim` copies), checks its sha256, or a
    trimmed copy's original's, against the pinned one when the listing has it, and parses its articles."""

    name = "bulk"

    def __init__(self, files: list[dict[str, str]], cache: Path, base: str = BASE, download=download):
        self.listed = {f["unit"]: f.get("listed_date") for f in files}
        self.pinned = {f["unit"]: f.get("sha256") for f in files}
        self.cache, self.base, self.download = cache, base, download
        self.trimmed = trim.manifest(cache)

    def units(self) -> list[str]:
        return list(self.listed)

    def read(self, unit: str) -> tuple[list[Rows], Unit]:
        return self._read(unit, self.cache / unit, self.trimmed, writable=True)

    def _read(
        self,
        unit: str,
        path: Path,
        copies: dict[str, dict[str, str]],
        *,
        writable: bool,
        discard_invalid: bool = True,
    ) -> tuple[list[Rows], Unit]:
        record: Unit = {"unit": unit, "listed_date": self.listed[unit], "articles": 0, "retries": 0, "finished": False}
        try:
            if not path.exists() and writable:
                path.parent.mkdir(parents=True, exist_ok=True)
                self.download(self.base + unit, path)
            pinned = self.pinned.get(unit)
            try:
                size, digest, actual = trim.fingerprints(path, copies, pinned)
                if not writable and unit in copies and actual != copies[unit]["trimmed_sha256"]:
                    raise ValueError(f"{path} is not the trimmed copy recorded in {trim.MANIFEST}")
            except ValueError as error:
                return [], {**record, "error": str(error)}
            record |= {"size": size, "sha256": digest}
            if pinned and digest != pinned:
                # Europe PMC replaced the file since the snapshot pinned it: reading it would mix content.
                return [], {**record, "error": f"sha256 {digest} is not the pinned {pinned}"}
            rows = parse_file(path, unit)
        except (OSError, EOFError, zlib.error, http.client.HTTPException) as error:
            # A failed download or a truncated file (BadGzipFile is an OSError): download it again next run.
            if writable and discard_invalid:
                path.unlink(missing_ok=True)
            return [], {**record, "retries": 1, "error": f"{type(error).__name__}: {error}"}
        except etree.ParseError as error:
            # Malformed XML in a good download: keep the file. iterparse cannot go on past the error.
            return [], {**record, "error": f"ParseError: {error}"}
        return rows, {**record, "articles": len(rows), "finished": True}


class StreamedUnit(Unit):
    """The worker's database record plus a new copy's manifest row, if one was made."""

    copy: NotRequired[dict[str, str]]


class StreamedBulkSource(BulkSource):
    """Download only to a private staging directory. The caller holds the output lock for the run."""

    def __init__(self, files: list[dict[str, str]], cache: Path, out: Path, snapshot: str):
        super().__init__(files, out, download=download)
        if len(self.listed) != len(files) or any(
            not re.fullmatch(r"PMC[0-9]+_PMC[0-9]+\.xml\.gz", unit) for unit in self.listed
        ):
            raise ValueError("the bulk listing must contain unique Europe PMC bulk filenames")
        if (cache / trim.MANIFEST).exists():
            raise ValueError("--cache must hold originals with --trim-to; to read trimmed copies, use --cache alone")
        self.originals = cache
        self.downloads = out / ".bulk-downloads"
        marker = out / ".bulk-snapshot"
        if marker.exists():
            if marker.read_text(encoding="utf-8") != snapshot + "\n":
                raise ValueError(f"{out} belongs to another snapshot; choose a different --trim-to directory")
        else:
            interrupted = {
                p
                for p in out.glob(".bulk-snapshot.*.*.tmp")
                if re.fullmatch(r"\.bulk-snapshot\.[0-9]+\.[0-9]+\.tmp", p.name)
            }
            if any(path.name != ".trim.lock" and path not in interrupted for path in out.iterdir()):
                raise ValueError(f"{out} is not empty; choose a new --trim-to directory")
            with replacing(marker) as tmp:
                tmp.write_text(snapshot + "\n", encoding="utf-8")
            for tmp in interrupted:
                tmp.unlink(missing_ok=True)
        if self.downloads.is_symlink():
            raise ValueError(f"{self.downloads} must not be a symlink")
        self.downloads.mkdir(exist_ok=True)
        # A worker can outlive a killed parent. Don't clean up while it is still writing, and
        # invalidate queued work from that parent before making the staging directory reusable.
        self.generation = uuid4().hex
        with trim.output_lock(self.downloads):
            with replacing(self.downloads / ".generation") as tmp:
                tmp.write_text(self.generation, encoding="utf-8")
            for tmp in self.downloads.glob("*.xml.gz.*.tmp"):
                tmp.unlink(missing_ok=True)

    def reconcile(self, db: Path) -> None:
        """Check finished units before skipping them and reclaim originals left after a committed insert."""
        with store.connect(db, read_only=True) as con:
            finished = con.execute("SELECT unit, size, sha256 FROM units WHERE finished").fetchall()
        for unit, size, digest in finished:
            row = self.trimmed.get(unit)
            path = self.cache / unit
            if row is None or unit not in self.listed or (int(row["bytes"]), row["sha256"]) != (size, digest):
                raise ValueError(f"{unit}: no matching trimmed record for this database; use a new --db")
            if (pin := self.pinned[unit]) and digest != pin:
                raise ValueError(f"{unit}: database original does not match the pinned {pin}")
            if store.PARSER_VERSION not in row["parser"].split():
                raise ValueError(f"{unit}: copy was not verified under this parser")
            if not path.is_file() or trim.sha256(path) != row["trimmed_sha256"]:
                raise ValueError(f"{path}: missing or changed trimmed copy; restore the recorded copy")
        for unit, _, _ in finished:
            (self.downloads / unit).unlink(missing_ok=True)

    def read(self, unit: str) -> tuple[list[Rows], StreamedUnit]:
        with trim.output_lock(self.downloads, shared=True):
            if (self.downloads / ".generation").read_text(encoding="utf-8") != self.generation:
                raise ValueError("this worker's bulk run was superseded")
            return self._read_unit(unit)

    def _read_unit(self, unit: str) -> tuple[list[Rows], StreamedUnit]:
        if unit in self.trimmed:
            rows, record = self._read(unit, self.cache / unit, self.trimmed, writable=False)
            if record["finished"] and store.PARSER_VERSION not in self.trimmed[unit]["parser"].split():
                return [], {**record, "finished": False, "error": "copy was not verified under this parser"}
            return rows, {**record}

        seed, staged = self.originals / unit, self.downloads / unit
        owned = staged.exists() or not seed.exists()
        path = staged if owned else seed
        rows, record = self._read(unit, path, {}, writable=owned, discard_invalid=False)
        if not record["finished"]:
            return rows, {**record}
        try:
            copy = trim.trim_unit(path, self.cache, record["sha256"], original=rows)
        except (OSError, EOFError, ValueError, zlib.error, etree.ParseError) as error:
            return [], {**record, "articles": 0, "finished": False, "error": f"trim failed: {error}"}
        return rows, {**record, "copy": copy}

    def save(self, con: duckdb.DuckDBPyConnection, rows: list[Rows], record: StreamedUnit) -> bool:
        # Publish the manifest first. After an interruption the original is still there, and an
        # uncommitted unit with a verified copy can be read again without fetching.
        unit = record["unit"]
        if copy := record.get("copy"):
            self.trimmed[unit] = copy
            trim.write_manifest(self.cache, self.trimmed)
        store.insert(con, rows, record)
        if record["finished"]:
            if store.one(con, "SELECT sha256 FROM units WHERE unit = ? AND finished", [unit]) != (record["sha256"],):
                raise ValueError(f"{unit}: database did not commit the unit; kept the original")
            (self.downloads / unit).unlink(missing_ok=True)
        return record["finished"]
