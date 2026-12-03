"""The public export as a sourceledger release: the Europe PMC files behind it, hashed, and nothing restricted.

Each bulk file the database read is a restricted source (its articles carry mixed licences), recorded
with its sha256 but left out of the release. The export's own files are the redistributable sources.
sourceledger is the optional `release` dependency group.
"""

import csv
import io
import json
import re
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb

from census import export, trim
from census.bulk import BASE

REPO = "https://github.com/simonvanlierde/credit-matrix"
INPUTS = "inputs.csv"
"""The bulk files' names, sizes and sha256, shipped so a recipient can check their own copies."""
PREFIX = "bulk-"
OPENALEX_INPUT = "openalex-role-cache"
OUTPUTS = {
    "articles": ("articles.parquet", "CC0-1.0", "CC0 1.0"),
    "assignments": ("assignments.parquet", "CC0-1.0", "CC0 1.0"),
    "openalex_assignments": ("openalex_assignments.parquet", "CC0-1.0", "CC0 1.0"),
    "statements": ("statements.parquet", export.STATEMENT_LICENSE, export.STATEMENT_TERMS),
    "meta": ("meta.json", "CC0-1.0", "CC0 1.0"),
    "readme": ("README.md", "CC0-1.0", "CC0 1.0"),
    "inputs": (INPUTS, "CC0-1.0", "CC0 1.0"),
    "attribution": ("ATTRIBUTION.md", "CC0-1.0", "CC0 1.0"),
}


def _sourceledger():
    try:
        import sourceledger
    except ImportError:
        raise ImportError("census release needs sourceledger: `uv sync --group release`") from None
    return sourceledger


def release(
    con: duckdb.DuckDBPyConnection,
    out: Path,
    name: str,
    cache: Path,
    work: Path,
    partial: bool = False,
    openalex_cache: Path | None = None,
) -> dict[str, int]:
    """Write the sourceledger release folder `out` and return the export's row counts.

    `cache` holds the bulk files or their `census trim` copies. `work` holds the fetch log, receipts and raw
    output copies. Raises ValueError for an input whose file is missing or whose hash (its original's, for
    a trimmed copy) no longer matches the database. `openalex_cache` defaults to `openalex-roles.jsonl`
    beside the bulk cache; it is required only when the export contains OpenAlex roles.
    """
    work.mkdir(parents=True, exist_ok=True)
    # SourceLedger locks individual writes. Hold a separate lock across the shared raw writes and build.
    with (work / ".release.lock").open("a+b") as lock:
        try:
            if sys.platform == "win32":
                import msvcrt

                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (BlockingIOError, PermissionError) as error:
            raise BlockingIOError(f"another census release is already running in {work}") from error
        if out.exists() and (not out.is_dir() or any(out.iterdir())):
            raise FileExistsError(f"{out} already exists; a release goes into a new folder")
        with TemporaryDirectory(prefix="build-", dir=work) as build:
            return _release(
                con,
                out,
                name,
                cache,
                work,
                Path(build),
                partial,
                openalex_cache or cache.parent / "openalex-roles.jsonl",
            )


def _release(
    con: duckdb.DuckDBPyConnection,
    out: Path,
    name: str,
    cache: Path,
    work: Path,
    build: Path,
    partial: bool,
    openalex_cache: Path,
) -> dict[str, int]:
    sl = _sourceledger()
    stage = build / "export"
    counts = export.export(con, stage, name, partial=partial)
    units = con.execute(
        "SELECT unit, size, sha256 FROM units WHERE finished AND sha256 IS NOT NULL ORDER BY unit"
    ).fetchall()
    if not units:
        raise ValueError("no finished unit with a sha256 in the database: nothing to list in inputs.csv")
    listed = {unit for (unit, _, _) in units}
    articles = stage / "articles.parquet"
    exported = {
        r[0]
        for r in con.execute(
            "SELECT DISTINCT source_unit FROM read_parquet(?) WHERE source_unit IS NOT NULL", [str(articles)]
        ).fetchall()
    }
    if missing := sorted(exported - listed):
        raise ValueError(f"articles come from {', '.join(missing)}, which has no finished unit with a sha256")
    inputs = [_input(unit, name) for (unit, _, _) in units]
    generic = {**inputs[0], "url": BASE, "name": "Europe PMC open-access bulk files, listed in inputs.csv"}
    outputs = [_output(key, name) for key in OUTPUTS]
    (stage / "ATTRIBUTION.md").write_text(
        "# Sources\n\nThe Europe PMC files the dataset was read from carry mixed licences and are not"
        " republished; their hashes are in inputs.csv.\n\n"
        + "\n".join(sl.attribution([generic, *([_openalex_input(name)] if counts["openalex_assignments"] else [])]))
        + "\n\nThe files of this dataset:\n\n"
        + "\n".join(sl.attribution(outputs))
        + "\n"
    )
    raw, log = work / "data" / "raw", work / "data" / "fetches.jsonl"
    trimmed = trim.manifest(cache)
    external, inventory = {}, []
    for source, (unit, size, digest) in zip(inputs, units, strict=True):
        path = cache / unit
        if not path.is_file():
            raise ValueError(f"{unit} is not in {cache}")
        seen_size, seen, on_disk = (
            trim.fingerprints(path, trimmed, digest) if unit in trimmed else (path.stat().st_size, digest, digest)
        )
        if seen != digest:
            raise ValueError(f"{unit} hashes to {seen}, not the {digest} in the database")
        if seen_size != size:
            raise ValueError(f"{unit} does not match the byte count in the database ({size})")
        # SourceLedger hashes the file again and refuses other bytes. A trimmed copy is recorded as is: the
        # release names no restricted file's hash outside inputs.csv.
        source["sha256"] = on_disk
        copy = (path.stat().st_size, on_disk) if on_disk != digest else ("", "")
        inventory.append((unit, size, digest, *copy))
        sl.record(source, path, copy=False, raw=raw, log=log)
        external[source["id"]] = path
    # The trimmed columns name the copy the release read, empty when it read the original.
    with (stage / INPUTS).open("w", newline="") as fh:
        header = ("unit", "bytes", "sha256", "trimmed_bytes", "trimmed_sha256")
        csv.writer(fh, lineterminator="\n").writerows([header, *inventory])
    if counts["openalex_assignments"]:
        if not openalex_cache.is_file():
            raise ValueError(
                "OpenAlex roles cache is missing; pass --openalex-cache with the cache used by the database"
            )
        meta = json.loads((stage / "meta.json").read_text())
        source = _openalex_input(name)
        source["sha256"] = meta["provenance"]["openalex_roles_sha256"]
        sl.record(source, openalex_cache, copy=False, raw=raw, log=log)
        external[source["id"]] = openalex_cache
        inputs.append(source)
    for source in outputs:
        path = stage / Path(source["url"]).name
        if path.suffix == ".parquet":
            source["table_fields"] = _table_fields(path)
        source["max_bytes"] = max(1, path.stat().st_size)
        sl.record(source, path, raw=raw, log=log)
    processed = build / "processed"
    sl.build(outputs, raw=raw, processed=processed, name=name)
    _describe(processed / "datapackage.json", name)
    sl.release(inputs + outputs, out, raw=raw, log=log, processed=processed, name=name, external_inputs=external)
    return counts


def _table_fields(path: Path) -> list[dict[str, str]]:
    types = {"string": "string", "int32": "integer", "bool": "boolean"}
    fields = []
    for name, kind, description in export.parquet_columns(path):
        if kind not in types:
            raise ValueError(f"{path.name}: no Table Schema type for {name} ({kind})")
        fields.append({"name": name, "type": types[kind], "description": description})
    return fields


def _describe(path: Path, snapshot: str) -> None:
    """Add the package-level Data Package fields; sourceledger writes only name and resources."""
    package = json.loads(path.read_text(encoding="utf-8"))
    licences = {}
    for _, licence, terms in OUTPUTS.values():
        licences.setdefault(licence, {"name": licence, "title": terms})
    cc0 = licences.get("CC0-1.0")
    if cc0:
        cc0["path"] = "https://creativecommons.org/publicdomain/zero/1.0/"
    other = licences.get(export.STATEMENT_LICENSE)
    if other:
        other["path"] = f"{REPO}/blob/main/census/README.md#statement-licences"
    package |= {
        "title": f"CRediT census {snapshot}",
        "description": (
            "CRediT contributor roles per author in open-access Europe PMC articles, read from their JATS XML,"
            " with statement text from CC BY and CC0 articles only. Bare ORCIDs and author names are personal"
            " data; see data/readme.md for the purpose and how to ask for removal."
        ),
        "homepage": f"{REPO}/tree/main/census",
        "licenses": list(licences.values()),
    }
    path.write_text(json.dumps(package, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _input_id(unit: str) -> str:
    if not re.fullmatch(r"PMC[0-9]+_PMC[0-9]+\.xml\.gz", unit):
        raise ValueError(f"{unit!r} is not a Europe PMC bulk filename")
    return PREFIX + unit.removesuffix(".xml.gz")


def _input(unit: str, snapshot: str) -> dict:
    return {
        "id": _input_id(unit),
        "name": f"Europe PMC bulk file {unit}",
        "status": "implemented",
        "url": BASE + unit,
        "vintage": snapshot,
        "terms": "Open-access subset: each article keeps its own licence, many allow no redistribution of the text",
        "terms_url": "https://europepmc.org/downloads/openaccess",
        "license": "LicenseRef-EuropePMC-OA-mixed",
        "redistribute": False,
        "format": "file",
        "max_bytes": 2**31,
    }


def _openalex_input(snapshot: str) -> dict:
    return {
        "id": OPENALEX_INPUT,
        "name": "OpenAlex cached role responses",
        "status": "implemented",
        "url": "https://api.openalex.org/works",
        "vintage": snapshot,
        "terms": "OpenAlex CC0 metadata; the release ships the derived roles and retains the response cache externally",
        "terms_url": "https://docs.openalex.org/",
        "license": "CC0-1.0",
        "redistribute": False,
        "format": "file",
        "max_bytes": 2**40,
    }


def _output(key: str, snapshot: str) -> dict:
    file, licence, terms = OUTPUTS[key]
    return {
        "id": key,
        "name": f"CRediT census {file}",
        "status": "implemented",
        # NOTE: sourceledger wants a URL per source and names the release file from its path's extension, so
        # the path must end in the real file name. No GitHub page resolves that way, so this link is a label.
        "url": f"{REPO}/tree/main/census/{snapshot}/{file}",
        "vintage": snapshot,
        "terms": terms,
        "terms_url": "https://creativecommons.org/publicdomain/zero/1.0/"
        if licence == "CC0-1.0"
        else f"{REPO}/blob/main/census/README.md#statement-licences",
        "license": licence,
        "redistribute": True,
        "format": "file",
    }


def verify(out: Path, cache: Path, openalex_cache: Path | None = None) -> list[str]:
    """Problems with a release folder: its files against datapackage.json, each bulk file in `cache` (or the
    original behind each trimmed copy) against the sha256 in the release's inputs.csv, and the OpenAlex roles
    cache against its fingerprint in datapackage.json. Older releases record no OpenAlex cache."""
    sl = _sourceledger()
    from sourceledger.report import read_received

    descriptor, inventory = out / "datapackage.json", out / "data" / INPUTS
    root = out.resolve()
    for path in (descriptor, inventory):
        if not path.resolve().is_relative_to(root):
            return [f"{path} must be inside the release folder"]
    package = json.loads(read_received(descriptor).decode("utf-8"))
    with io.StringIO(read_received(inventory).decode("utf-8"), newline="") as fh:
        reader = csv.DictReader(fh)
        if not {"unit", "bytes", "sha256"}.issubset(reader.fieldnames or []):
            raise ValueError(f"{INPUTS} needs unit, bytes and sha256 columns")
        rows = list(reader)
    if not rows or len({_input_id(row["unit"] or "") for row in rows}) != len(rows):
        raise ValueError(f"{INPUTS} must list at least one bulk file and each name only once")
    # The bulk fingerprints in excluded_inputs are those of the files the release was built from, an original
    # or its trimmed copy, so a cache of the other kind fails them: check bulk files against inputs.csv instead.
    problems = sl.verify(out)
    excluded = package.get("excluded_inputs", {}) if isinstance(package, dict) else {}
    if not isinstance(excluded, dict):
        problems.append("datapackage.json: excluded_inputs must be an object")
    elif OPENALEX_INPUT in excluded:
        path, fingerprint = openalex_cache or cache.parent / "openalex-roles.jsonl", excluded[OPENALEX_INPUT]
        if not path.is_file():
            problems.append(f"{OPENALEX_INPUT}: {path} is not a file")
        elif fingerprint != {"bytes": path.stat().st_size, "sha256": trim.sha256(path)}:
            problems.append(f"{OPENALEX_INPUT}: excluded input does not match its SHA-256")
    trimmed = trim.manifest(cache)  # a trimmed copy answers for its original's hash
    for row in rows:
        path = cache / row["unit"]
        if not path.is_file():
            problems.append(f"{row['unit']}: not in {cache}")
            continue
        try:
            _, digest, _ = trim.fingerprints(path, trimmed, row["sha256"])
        except ValueError as error:
            problems.append(f"{row['unit']}: {error}")
            continue
        if digest != row["sha256"]:
            problems.append(f"{row['unit']}: input changed, sha256 {digest}, release says {row['sha256']}")
    try:
        problems += sl.check_release(out)[0]  # SHA256SUMS and the metadata files: catches a stray file
    except (sl.ValidatorMissing, sl.ValidatorCouldNotRun) as error:
        problems.append(f"release not fully checked: {error}")
    return problems
