"""How published papers use CRediT roles; see the README in census/.

Order of use:
  1. census run (a sample, from the PMC bucket) or census bulk (every open-access article)
  2. census fields
  3. census model predict --corpus, then census model apply (the encoder's roles for free text)
  4. census report, export, release, aggregate, norms, label or score (census openalex first, to score OpenAlex too)
  5. census model split, dataset, score, zero-shot, train or predict
"""

import argparse
import csv
import http.client
import json
import os
import re
import sys
import time
from collections.abc import Iterator
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict
from pathlib import Path
from sys import platform

import duckdb

from census import (
    aggregate,
    bulk,
    export,
    fields,
    labels,
    modelset,
    net,
    norms,
    openalex,
    pipeline,
    pmc_s3,
    readers,
    release,
    runinfo,
    snapshot,
    store,
    trim,
)
from census.reports import REPORTS
from census.rows import parse_file

ROOT = Path(__file__).resolve().parents[2]  # census/, so commands work from any directory
SNAPSHOTS = ROOT / "snapshots"
DATA = ROOT / "data"
APP_NORMS = ROOT.parent / "src" / "data" / "field-norms.json"
INVENTORY_RE = re.compile(r"\d{4}-\d\d-\d\dT\d\d-\d\dZ")


class Failure(Exception):
    """A mistake the user can fix: printed as one line, exit code 1."""

    code = 1


class Unfinished(Failure):
    """A run that stopped or left units unfinished: exit code 2, so a script can rerun it."""

    code = 2


def _manifest(name: str) -> Path:
    path = SNAPSHOTS / f"{name}.csv"
    if not path.exists():
        known = ", ".join(sorted(p.stem for p in SNAPSHOTS.glob("*.csv"))) or "none"
        raise Failure(f"no manifest {path}; known snapshots: {known}")
    return path


def _db(args: argparse.Namespace, must_exist: bool = True) -> Path:
    db: Path = args.db or DATA / f"{args.snapshot}.duckdb"
    if must_exist and not db.exists():
        raise Failure(f"no database {db}; build it with `census bulk` (or `census run`) --snapshot {args.snapshot}")
    return db


def cmd_snapshot(args: argparse.Namespace) -> None:
    path = SNAPSHOTS / f"{args.snapshot}.csv"
    if path.exists():
        raise Failure(f"{path} exists; a pinned snapshot is never redrawn. Pick a new --snapshot name.")
    rows = snapshot.draw(args.per_cell, args.seed)
    snapshot.write_manifest(rows, path)
    print(f"{len(rows)} articles in {path}")


def cmd_run(args: argparse.Namespace) -> None:
    manifest = snapshot.read_manifest(_manifest(args.snapshot))
    if args.inventory not in (None, "latest") and not INVENTORY_RE.fullmatch(args.inventory):
        raise Failure(f"--inventory {args.inventory!r} is not a date like 2026-10-12T01-00Z or 'latest'")
    db = _open_db(args, "bucket")
    pin_file = SNAPSHOTS / f"{args.snapshot}.inventory"
    committed = pin_file.read_text(encoding="utf-8").strip() if pin_file.exists() else None
    with store.connect(db) as con:
        (used,) = store.one(con, "SELECT value FROM meta WHERE key = 'inventory'") or (None,)
        # The committed pin wins over the newest inventory, so a clean clone reproduces the sample.
        date = pmc_s3.latest_inventory() if args.inventory == "latest" else args.inventory or used or committed
        date = date or pmc_s3.latest_inventory()
        if committed and date != committed:
            raise Failure(
                f"snapshot {args.snapshot} is pinned to inventory {committed}; draw a new snapshot for {date}"
            )
        if store.pin(con, "inventory", date) != date:
            raise Failure(f"{db} was read from inventory {used}; use --fresh or another --db to read {date}")
    for tmp in args.xml_cache.glob("*.tmp"):  # half writes of a killed run
        tmp.unlink(missing_ok=True)
    versions = pmc_s3.load_versions(date, DATA / f"pmc-inventory-{date}.parquet")
    source = pmc_s3.BucketSource(manifest, versions, pmc_s3.CachedFetch(args.xml_cache), args.workers)
    counts = pipeline.run(source, db, args.processes)
    if committed is None and "stopped" not in counts:
        pin_file.write_text(date + "\n", encoding="utf-8")
    print(f"inventory {date}: " + ", ".join(f"{v} {k}" for k, v in sorted(counts.items())))
    _check_finished(db, counts)


def _open_db(args: argparse.Namespace, source: str) -> Path:
    """The run's database, after --fresh and the parser, schema and source pins are checked."""
    db = _db(args, must_exist=False)
    if args.fresh:
        db.unlink(missing_ok=True)
    with store.connect(db) as con:
        if (pinned := store.pin(con, "source", source)) != source:
            raise Failure(f"{db} was read from source {pinned} (this run: {source}); rerun with --fresh")
    return db


def _check_finished(db: Path, counts: dict[str, int]) -> None:
    """Raise Unfinished when the run stopped or left units unfinished, listing each such unit on stderr."""
    with store.connect(db, read_only=True) as con:
        failed = con.execute("SELECT unit, error FROM units WHERE NOT finished ORDER BY unit").fetchall()
    for unit, error in failed:
        print(f"{unit}: {error}", file=sys.stderr)
    reasons = ["the run stopped"] * ("stopped" in counts) + [f"{len(failed)} units unfinished"] * bool(failed)
    if reasons:
        raise Unfinished(f"{' and '.join(reasons)}; see the errors above, then rerun to resume")


def cmd_bulk(args: argparse.Namespace) -> None:
    pin_file = SNAPSHOTS / f"{args.snapshot}.files.csv"
    # The CSV is replaced when hashes are published, so lock a stable file beside it.
    lock = pin_file.with_name(f".{pin_file.name}.lock")
    with net.file_lock(lock, f"another census bulk run is already using snapshot {args.snapshot}"):
        if args.trim_to is None:
            _run_bulk(args, pin_file)
            return
        if args.cache.resolve() in (args.trim_to.resolve(), (args.trim_to / ".bulk-downloads").resolve()):
            raise Failure("--trim-to must be separate from --cache")
        args.trim_to.mkdir(parents=True, exist_ok=True)
        with trim.output_lock(args.trim_to):
            _run_bulk(args, pin_file)


def _run_bulk(args: argparse.Namespace, pin_file: Path) -> None:
    out = args.trim_to
    db = _open_db(args, "bulk") if out is None else None
    if pin_file.exists():
        with pin_file.open(newline="", encoding="utf-8") as f:
            files = list(csv.DictReader(f))
    else:
        # The listing this snapshot reads, committed before any download: the weekly refresh can
        # replace files, and the hashes written at the end show which content was read.
        files = bulk.list_files()
        _write_files(pin_file, files)
    if out is not None:
        streamed = bulk.StreamedBulkSource(files, args.cache, out, args.snapshot)
        db = _open_db(args, "bulk")
        streamed.reconcile(db)
        processes = min(args.processes, 1) if platform == "win32" else args.processes
        counts = pipeline.run(streamed, db, processes, args.limit, save=streamed.save)
    else:
        assert db is not None
        for tmp in args.cache.glob("*.xml.gz.*.tmp"):  # half downloads of a killed run
            tmp.unlink(missing_ok=True)
        source = bulk.BulkSource(files, args.cache)
        if unchecked := [u for u, row in source.trimmed.items() if store.PARSER_VERSION not in row["parser"].split()]:
            print(
                f"warning: {len(unchecked)} trimmed copies, e.g. {unchecked[0]}, were never checked against parser"
                f" {store.PARSER_VERSION}; while the originals exist, `census trim --out {args.cache}` checks them",
                file=sys.stderr,
            )
        counts = pipeline.run(source, db, args.processes, args.limit)
    with store.connect(db, read_only=True) as con:
        hashes = dict(con.execute("SELECT unit, sha256 FROM units WHERE finished").fetchall())
    # Only empty hashes are filled in: a pinned one is the content the snapshot read, and a file that no
    # longer matches it fails its unit instead.
    _write_files(pin_file, [{**f, "sha256": f.get("sha256") or hashes.get(f["unit"], "")} for f in files])
    print(f"{len(hashes)}/{len(files)} files read: " + ", ".join(f"{v} {k}" for k, v in sorted(counts.items())))
    _check_finished(db, counts)


def cmd_trim(args: argparse.Namespace) -> None:
    pin_file = SNAPSHOTS / f"{args.snapshot}.files.csv"
    if not pin_file.exists():
        raise Failure(f"no {pin_file}; trim the files of a snapshot `census bulk` has read")
    with pin_file.open(newline="", encoding="utf-8") as f:
        pinned = {row["unit"]: row["sha256"] for row in csv.DictReader(f)}
    if unpinned := [unit for unit, digest in pinned.items() if not digest]:
        raise Failure(f"{len(unpinned)} files in {pin_file} have no sha256, e.g. {unpinned[0]}")
    if args.out.resolve() == args.cache.resolve():
        raise Failure("--out must be a new directory: trim never writes into the cache it reads")
    args.out.mkdir(parents=True, exist_ok=True)
    with trim.output_lock(args.out):
        if (args.out / ".bulk-snapshot").exists():
            raise Failure("--out belongs to a streamed bulk run; choose a different --out")
        _trim_snapshot(args, pinned)


def _trim_snapshot(args: argparse.Namespace, pinned: dict[str, str]) -> None:
    rows = trim.manifest(args.out)
    ready = set()
    for unit, digest in pinned.items():
        path = args.out / unit
        if (
            (row := rows.get(unit)) is not None
            and row["sha256"] == digest
            and path.is_file()
            and trim.sha256(path) == row["trimmed_sha256"]
        ):
            ready.add(unit)
    todo = sorted(pinned.keys() - ready)
    if missing := [u for u in todo if not (args.cache / u).exists()]:
        raise Failure(f"{len(missing)} pinned files are not in {args.cache}, e.g. {missing[0]}")
    failed = 0
    jobs = [(args.cache / u, args.out, pinned[u]) for u in todo]
    with pipeline._InProcess() if args.processes == 0 else ProcessPoolExecutor(args.processes) as pool:
        for n, row in enumerate(pool.map(_trim_one, jobs), 1):
            if isinstance(row, str):
                failed += 1
                print(row, file=sys.stderr, flush=True)
                continue
            unit = row["unit"]
            rows[unit] = row
            ready.add(unit)
            trim.write_manifest(args.out, rows)
            print(
                f"{n}/{len(todo)} {row['unit']}: {int(row['bytes']):,} -> {int(row['trimmed_bytes']):,} bytes",
                flush=True,
            )
        # A copy made under an older parser is parsed again beside its original, and the manifest lists
        # each parser it matched under; `census bulk` warns about a copy this parser never matched.
        stale = [rows[u] for u in sorted(ready) if store.PARSER_VERSION not in rows[u]["parser"].split()]
        jobs = [(args.cache / r["unit"], args.out / r["unit"], r) for r in stale]
        for n, row in enumerate(pool.map(_recheck_one, jobs), 1):
            if isinstance(row, str):
                failed += 1
                print(row, file=sys.stderr, flush=True)
                continue
            rows[row["unit"]] = row
            trim.write_manifest(args.out, rows)
            print(f"{n}/{len(jobs)} {row['unit']}: parses as its original under {store.PARSER_VERSION}", flush=True)
    full = sum(int(rows[u]["bytes"]) for u in ready)
    small = sum(int(rows[u]["trimmed_bytes"]) for u in ready)
    print(f"{len(ready)}/{len(pinned)} files trimmed in {args.out}: {full / 1e9:.1f} GB -> {small / 1e9:.1f} GB")
    if failed:
        raise Unfinished(f"{failed} files failed; see above. The originals stay the cache for those.")


def _trim_one(job: tuple[Path, Path, str]) -> dict[str, str] | str:
    """The file's manifest row, or what went wrong: one bad file (not the pinned one, corrupt, parsing
    differently) stops no other."""
    try:
        return trim.trim_unit(*job)
    except Exception as error:
        return f"{job[0].name}: {type(error).__name__}: {error}"


def _recheck_one(job: tuple[Path, Path, dict[str, str]]) -> dict[str, str] | str:
    """The copy's manifest row with this parser added, once both files are the ones listed and parse to the
    same rows; otherwise what went wrong."""
    src, copy, row = job
    try:
        if (digest := trim.sha256(src)) != row["sha256"]:
            raise ValueError(f"the original hashes to {digest}, not the {row['sha256']} in {trim.MANIFEST}")
        if (digest := trim.sha256(copy)) != row["trimmed_sha256"]:
            raise ValueError(f"the copy hashes to {digest}, not the {row['trimmed_sha256']} in {trim.MANIFEST}")
        if parse_file(src, src.name) != parse_file(copy, src.name):
            raise ValueError(f"the copy parses differently from its original under parser {store.PARSER_VERSION}")
    except Exception as error:
        return f"{src.name}: {type(error).__name__}: {error}"
    return {**row, "parser": f"{row['parser']} {store.PARSER_VERSION}"}


def _write_files(path: Path, files: list[dict[str, str]]) -> None:
    with net.replacing(path) as tmp, tmp.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(
            f, fieldnames=["unit", "listed_date", "sha256"], lineterminator="\n", extrasaction="ignore"
        )
        writer.writeheader()
        writer.writerows({"sha256": "", **row} for row in files)


def cmd_fields(args: argparse.Namespace) -> None:
    with store.connect(_db(args)) as con:
        print(f"{fields.build_journals(con, args.sources)} journals with a field")


def cmd_report(args: argparse.Namespace) -> None:
    with store.connect(_db(args), read_only=True) as con:
        readers.use_roles(con)
        has_fields = fields.has_fields(con)
        for title, query in REPORTS.items():
            if "article_fields" in query and not has_fields:
                print(f"\n{title}: run `census fields` first")
                continue
            print(f"\n{title}")
            con.sql(query).show(max_rows=60, max_width=200)


def cmd_export(args: argparse.Namespace) -> None:
    out = args.out or DATA / "export" / args.snapshot
    with store.connect(_db(args), read_only=True) as con:
        counts = export.export(con, out, args.snapshot, partial=args.partial)
    print(f"{out}: " + ", ".join(f"{v} {k}" for k, v in counts.items()))


def cmd_release(args: argparse.Namespace) -> None:
    try:
        _release(args)
    except (BlockingIOError, FileExistsError, FileNotFoundError, ImportError, ValueError) as error:
        raise Failure(str(error)) from error


def _release(args: argparse.Namespace) -> None:
    out = args.out or DATA / "release" / args.snapshot
    if args.verify:
        if problems := release.verify(out, args.cache, args.openalex_cache):
            raise Failure("\n".join(problems))
        print(f"{out}: intact, external inputs match the recorded checksums")
        return
    with store.connect(_db(args), read_only=True) as con:
        counts = release.release(
            con,
            out,
            args.snapshot,
            args.cache,
            args.work or DATA / "ledger" / args.snapshot,
            args.partial,
            args.openalex_cache,
        )
    print(f"{out}: " + ", ".join(f"{v} {k}" for k, v in counts.items()))


def cmd_aggregate(args: argparse.Namespace) -> None:
    out = args.out or ROOT.parent / "public" / "data" / "census.json"
    with store.connect(_db(args), read_only=True) as con:
        size = aggregate.aggregate(con, out, args.snapshot, partial=args.partial, openalex_cache=args.openalex_cache)
    print(f"{out}: {size} bytes")


def cmd_norms(args: argparse.Namespace) -> None:
    with store.connect(_db(args), read_only=True) as con:
        data = norms.build(con, args.snapshot, args.min_articles, args.labelled)
    size = norms.write(data, args.out)
    print(f"{args.out}: {len(data['fields'])} fields, {size} bytes")


def cmd_label(args: argparse.Namespace) -> None:
    out = args.out or DATA / "labels" / f"{args.snapshot}{'-set' if args.set else ''}.csv"
    with store.connect(_db(args), read_only=True) as con:
        if not args.set:
            print(f"{labels.export(con, out, args.per_style, args.seed)} articles to label in {out}")
            return
        disagreements = out.with_stem(out.stem + "-disagreements")
        skip = {r["pmcid"] for path in args.exclude for r in labels.read_rows(path)}
        sizes = dict(zip(labels.SET_SIZES, args.sizes, strict=True))
        n = labels.export_set(con, out, args.seed, sizes, exclude=skip)
        m = labels.export_disagreements(con, disagreements, args.seed)
    print(f"{n} articles to label in {out} (strata in {labels.key_path(out)}), {m} to judge in {disagreements}")


GOLD_SETS = ("gold500b", "test200b", "ood200b")
"""The definition-B gold sets in data/labels/, each with its label sheet `<snapshot>-<set>.csv`."""


def cmd_openalex(args: argparse.Namespace) -> None:
    if args.all and args.labels:
        raise Failure("give label sheets or --all, not both")
    db = _db(args)
    sheets = args.labels or [DATA / "labels" / f"{args.snapshot}-{s}.csv" for s in GOLD_SETS]
    with duckdb.connect(str(db), read_only=True) as con:
        if args.all:
            readers.use_roles(con)
            sql = (
                "SELECT pmcid, doi, n_authors FROM articles"
                " WHERE doi IS NOT NULL AND pmcid IN (SELECT pmcid FROM census_roles)"
            )
            articles = {p: (d, n) for p, d, n in con.execute(sql).fetchall()}
        else:
            # Author counts from the sheet's byline: ood200b is not in the database.
            rows = [r for path in sheets for r in labels.read_rows(path)]
            sql = "SELECT pmcid, doi FROM articles WHERE pmcid IN (SELECT unnest(?))"
            dois = dict(con.execute(sql, [[r["pmcid"] for r in rows]]).fetchall())
            articles = {
                r["pmcid"]: (
                    dois.get(r["pmcid"], r["pmcid"] if r["pmcid"].startswith("10.") else None),
                    len(r["authors"].split(" | ")) if r["authors"] else 0,
                )
                for r in rows
            }
    try:
        sent = openalex.fetch((d for d, _ in articles.values() if d), args.cache, os.environ.get("OPENALEX_API_KEY"))
    except openalex.Stopped as error:
        raise Unfinished(f"{error}; rerun to resume from {args.cache}") from None
    # Like `model apply`, this updates the comparison table and its metadata without checking parser pins.
    try:
        with duckdb.connect(str(db)) as con:
            counts = openalex.write(con, articles, args.cache, full_refresh=args.all)
    except duckdb.IOException as error:  # another process holds the database's write lock
        raise Unfinished(f"{error}; the answers are in {args.cache}, rerun once the database is free") from None
    print(
        f"{len(articles)} articles, {sent} requests sent: " + ", ".join(f"{n} {k}" for k, n in sorted(counts.items()))
    )


def cmd_byline_audit(args: argparse.Namespace) -> None:
    from census import byline

    with duckdb.connect(str(_db(args)), read_only=True) as con:
        con.begin()
        frame, sample = byline.sample(con, args.sample)
    try:
        report = byline.audit(sample)
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, AttributeError) as error:
        raise Unfinished(f"could not finish the byline audit ({error})") from None
    print(json.dumps(frame | report, indent=2), flush=True)


def _positive_int(value: str) -> int:
    try:
        n = int(value)
    except ValueError:
        n = 0
    if n < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return n


def _pairs_in(con: duckdb.DuckDBPyConnection, table: str, ids: list[str]) -> dict[str, set[tuple[int, str]]]:
    out: dict[str, set[tuple[int, str]]] = {}
    sql = f"SELECT pmcid, author_position, role FROM {table} WHERE pmcid IN (SELECT unnest(?)) AND role IS NOT NULL"
    for pmcid, position, role in con.execute(sql, [ids]).fetchall():
        out.setdefault(pmcid, set()).add((position, role))
    return out


def _score_gold(args: argparse.Namespace) -> None:
    if args.key or args.second:
        raise Failure("--key and --second go with a label CSV, not a gold JSONL")
    sets = {}
    for path in args.labels:
        try:
            sets[path.name.removesuffix(".jsonl").removesuffix("-gold")] = labels.read_gold(path)
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
            raise Failure(f"cannot read gold file {path}: {type(error).__name__} {error}") from None
    if len(sets) > 1:
        sets["pooled"] = {i: g for gold in list(sets.values()) for i, g in gold.items()}
    ids = list(sets.get("pooled") or next(iter(sets.values())))
    systems = {}
    with store.connect(_db(args), read_only=True) as con:
        if not store.one(con, "SELECT 1 FROM duckdb_tables() WHERE table_name = 'openalex_assignments'"):
            raise Failure("no openalex_assignments in the database; fetch them with `census openalex`")
        readers.use_roles(con)
        systems["openalex"] = _pairs_in(con, "openalex_assignments", ids)
        sql = "SELECT pmcid FROM articles WHERE pmcid IN (SELECT unnest(?))"
        in_db = {pmcid for (pmcid,) in con.execute(sql, [ids]).fetchall()}
        if in_db:
            systems["rule parser"] = _pairs_in(con, "assignments", list(in_db))
            systems["census as published"] = _pairs_in(con, "census_roles", list(in_db))
    if args.predictions:
        systems[args.predictions.stem] = modelset.read_predictions(args.predictions)
    database_only = {"rule parser", "census as published"}
    # "-" is a rate with nothing to count; the difference is F1 minus OpenAlex's, its interval paired.
    for name, gold in sets.items():
        # A set with articles outside the database (ood200b) gets no rule parser or census rows.
        if missing := sum(i not in in_db for i in gold):
            print(f"{name}: {missing} articles are not in the database: no rule parser or census rows", file=sys.stderr)
        scored = {k: v for k, v in systems.items() if not (missing and k in database_only)}
        covered = [i for i in gold if systems["openalex"].get(i)]
        for subset, chosen in (("all articles", list(gold)), ("OpenAlex has roles", covered)):
            title = f"{name}, {subset}"
            print(f"{title:<40}{'articles':>9}{'precision':>11}{'recall':>8}{'f1':>7}{'vs openalex (95%)':>26}")
            for system, n, p, r, f1, diff, low, high in labels.paired_f1(gold, scored, chosen, "openalex"):
                p, r, f1 = ("-" if x is None else x for x in (p, r, f1))
                versus = "" if diff is None else f"{diff:+.3f} ({low:+.3f} to {high:+.3f})"
                print(f"{system[:39]:<40}{n:>9}{p:>11}{r:>8}{f1:>7}{versus:>26}")
            print()
    print("The reference is model-made (definition-B gold: language-model labels and an adjudicator), not human.")


def cmd_score(args: argparse.Namespace) -> None:
    gold = [p.suffix == ".jsonl" for p in args.labels]
    if all(gold):
        return _score_gold(args)
    if any(gold):
        raise Failure("give gold JSONL files or one label CSV, not both")
    if len(args.labels) > 1:
        raise Failure("score one label CSV at a time (several files only for gold JSONL)")
    args.labels = args.labels[0]
    with args.labels.open(encoding="utf-8-sig") as f:
        header = f.readline()
    predictions = args.predictions and modelset.read_predictions(args.predictions)
    with store.connect(_db(args), read_only=True) as con:
        if "wrong" in header.strip().split(","):
            for verdict, n in labels.verdicts(args.labels).most_common():
                print(f"{verdict:<10}{n:>4}")
            return
        tables = {
            by: labels.score(con, args.labels, by, args.key, predictions) for by in ("style", "publisher", "role")
        }
        second = args.second and labels.agreement(con, args.labels, args.second)
    # Rates are weighted by stratum; "-" is a rate with nothing to count.
    for by, results in tables.items():
        print(f"{by:<56}{'articles':>9}{'precision':>11}{'recall':>8}{'f1':>7}{'exact':>7}{'exact 95%':>13}")
        for key, n, *rates, low, high in results:
            p, r, f1, exact = ("-" if x is None else x for x in rates)
            print(f"{key[:55]:<56}{n:>9}{p:>11}{r:>8}{f1:>7}{exact:>7}{f'{low}-{high}':>13}")
        print()
    print("The publisher and role rows hold a few articles each: read them for failure patterns, not accuracy.")
    if second:
        n, _, _, f1, exact, _, _ = second
        print(f"second labeller against the first: {n} overlap articles, f1 {'-' if f1 is None else f1}, exact {exact}")


def _model_dir(args: argparse.Namespace) -> Path:
    return DATA / "model" / args.snapshot


def _split(args: argparse.Namespace) -> dict[str, str]:
    path = _model_dir(args) / "split.csv"
    if not path.exists():
        raise Failure(f"no split {path}; draw it with `census model split`")
    return modelset.read_split(path)


def cmd_model_split(args: argparse.Namespace) -> None:
    path = _model_dir(args) / "split.csv"
    if path.exists():
        raise Failure(f"{path} exists; a pinned split is never redrawn")
    with store.connect(_db(args), read_only=True) as con:
        rows = modelset.draw_split(con)
    digest = modelset.write_split(rows, path)
    sizes = {s: sum(r[1] == s for r in rows) for s in ("train", "held_out")}
    print(f"{path} (sha256 {digest}): " + ", ".join(f"{n} {s}" for s, n in sizes.items()))


def cmd_model_dataset(args: argparse.Namespace) -> None:
    split, out = _split(args), _model_dir(args) / "dataset"
    with store.connect(_db(args), read_only=True) as con:
        counts = modelset.write_dataset(con, split, out)
    print(f"{out}: " + ", ".join(f"{n} {s}" for s, n in sorted(counts.items())))


def cmd_model_score(args: argparse.Namespace) -> None:
    with store.connect(_db(args), read_only=True) as con:
        gold = modelset.held_out_gold(con, _split(args))
        if args.predictions:
            # A run cut short with --limit covers part of the set: score the articles it covers.
            predicted = modelset.read_predictions(args.predictions)
            covered = {p: g for p, g in gold.items() if p in predicted}
            print(f"{len(covered)} of {len(gold)} articles have predictions")
            gold = covered
            if args.rules:
                predicted = modelset.rule_predictions(con, gold)
        else:
            predicted = modelset.rule_predictions(con, gold)
        tables = {by: modelset.score(con, gold, predicted, by) for by in ("style", "publisher")}
    # The held-out set has hundreds of publishers: show "(all)" and the 20 largest.
    tables["publisher"] = sorted(tables["publisher"], key=lambda row: -row[1])[:21]
    # "-" is a rate with nothing to count.
    for by, results in tables.items():
        print(f"\n{by:<40}{'articles':>9}{'precision':>11}{'recall':>8}{'f1':>7}{'exact':>7}{'exact 95%':>13}")
        for name, n, *rates, low, high in results:
            p, r, f1, exact = ("-" if x is None else x for x in rates)
            print(f"{name[:39]:<40}{n:>9}{p:>11}{r:>8}{f1:>7}{exact:>7}{f'{low}-{high}':>13}")


def _items(args: argparse.Namespace) -> tuple[Iterator[dict], str]:
    """The articles to predict, and the set's name for the predictions file: held-out, or --labels."""
    if args.labels:
        return modelset.labelled_items(args.labels), args.labels.stem
    held_out = _model_dir(args) / "dataset" / "held_out.jsonl"
    if not held_out.exists():
        raise Failure(f"no {held_out}; write it with `census model dataset`")
    return modelset.read_jsonl(held_out), "held_out"


def cmd_model_zero_shot(args: argparse.Namespace) -> None:
    items, name = _items(args)
    # One file per model and set, so a resumed run never mixes two models' answers.
    out = _model_dir(args) / "predictions" / f"zero-shot-{args.model.replace('/', '_')}-{name}.jsonl"
    start = time.monotonic()
    answered, failed = modelset.run_zero_shot(args.base_url, args.model, items, out, args.limit, args.workers)
    seconds = time.monotonic() - start
    print(f"{answered} answered, {failed} failed in {seconds:.0f} s ({answered / max(seconds, 1e-9):.2f} articles/s)")
    how = f"census score {args.labels} --predictions {out}" if args.labels else f"census model score {out}"
    print(f"predictions in {out}; score with `{how}`")
    if failed:
        raise Unfinished(f"{failed} requests failed; rerun to retry them")


def _run_dir(args: argparse.Namespace) -> Path:
    return _model_dir(args) / "runs" / args.name


def _trained(run: Path, hint: str = "") -> None:
    if not (run / "best.json").exists():
        raise Failure(f"no trained model in {run}{hint}")
    if "marker" not in json.loads((run / "config.json").read_text(encoding="utf-8")):
        raise Failure(f"{run} is a per-author run; this code reads one-pass runs only")


def cmd_model_train(args: argparse.Namespace) -> None:
    from census import onepass

    run = _run_dir(args)
    if (run / "checkpoint").exists():
        raise Failure(f"{run} has a checkpoint; pick a new --name")
    dataset = _model_dir(args) / args.dataset
    init = _model_dir(args) / "runs" / args.init / "checkpoint" if args.init else None
    if init and not init.exists():
        raise Failure(f"no checkpoint in {init.parent}")
    if not (dataset / "train.jsonl").exists():
        raise Failure(f"no {dataset / 'train.jsonl'}; write it with `census model dataset`")
    if args.model and not args.revision:
        raise Failure("--model needs --revision, the model's Hub commit, so a rerun starts from the same weights")
    options = (
        "model",
        "revision",
        "train_articles",
        "dev_articles",
        "epochs",
        "batch_size",
        "max_length",
        "learning_rate",
        "seed",
        "open_licence_only",
        "device",
    )
    overrides = {k: v for k in options if (v := getattr(args, k)) is not None}
    config = onepass.Config(**overrides, init=str(init or ""))
    with runinfo.tracking(DATA / "mlflow.db", f"census-{args.snapshot}", args.name, "train") as t:
        t.params(
            {f"config.{k}": v for k, v in asdict(config).items()}
            | {
                "split.held_out": f"1 in {round(1 / modelset.HELD_OUT_SHARE)} statement groups, by seeded hash",
                "split.held_out_seed": modelset.SPLIT_SEED,
                "split.dev": f"1 statement group in {config.dev_every}, carved from train",
            }
        )
        for path in sorted(dataset.glob("*.jsonl")):
            t.dataset(path, "held_out" if path.name == "held_out.jsonl" else "train")
        try:
            with runinfo.track_energy() as energy:
                best = onepass.train(config, dataset, run)
        finally:
            t.energy(energy)
        base = runinfo.base_model(config.model, config.revision)
        t.params({f"base_model.{k}": v for k, v in base.items()})
        t.params({"weights_sha256": runinfo.sha256(run / "checkpoint" / "model.safetensors")})
        t.epochs(run / "metrics.jsonl")
        t.metrics({f"best_{k}": v for k, v in best.items()})
    print(f"best epoch {best['epoch']}: dev F1 {best['f1']} at threshold {best['threshold']}; model in {run}")
    print(f"predict with `census model predict --name {args.name}`")


def cmd_model_backfill(args: argparse.Namespace) -> None:
    runs = _model_dir(args) / "runs"
    if not runs.is_dir():
        raise Failure(f"no run directories in {runs}")
    try:
        added, already = runinfo.backfill(DATA / "mlflow.db", f"census-{args.snapshot}", runs)
    except RuntimeError as error:
        raise Failure(str(error)) from None
    print(f"{added} runs added to MLflow, {already} already there")


def cmd_model_predict(args: argparse.Namespace) -> None:
    from census import encoder

    run = _run_dir(args)
    _trained(run, f"; train it with `census model train --name {args.name}`")
    if not args.corpus and (args.limit or args.chunk):
        raise Failure("--limit and --chunk go with --corpus")
    start = time.monotonic()
    if args.corpus:
        out = _corpus_dir(args)
    else:
        items, name = _items(args)
        out = _model_dir(args) / "predictions" / f"encoder-{args.name}-{name}.jsonl"
    with runinfo.tracking(DATA / "mlflow.db", f"census-{args.snapshot}", f"predict-{args.name}", "predict") as t:
        try:
            with runinfo.track_energy() as energy:
                if args.corpus:
                    with store.connect(_db(args), read_only=True) as con:
                        total = modelset.count_free_text(con, args.limit)
                        chunks = modelset.free_text_chunks(con, args.chunk or 20_000, args.limit)
                        n = encoder.predict_corpus(run, chunks, out, args.device, total)
                else:
                    n = encoder.predict(run, items, out, args.device)
        finally:
            t.energy(energy)
        t.params(
            {
                "run": args.name,
                "output": out.name,
                "device": args.device,
                "limit": args.limit,
                "weights_sha256": runinfo.sha256(run / "checkpoint" / "model.safetensors"),
                "output_sha256": None if args.corpus else runinfo.sha256(out),
            }
        )
        t.metrics({"articles": n})
    if args.corpus:
        print(f"{n} articles in {time.monotonic() - start:.0f} s into {out}; load them with `census model apply`")
    else:
        print(f"{n} articles in {time.monotonic() - start:.0f} s; score with `census model score {out}`")


def _corpus_dir(args: argparse.Namespace) -> Path:
    # A trial with --limit gets its own directory, so its parts never pass for the whole run's.
    limit = f"-first{args.limit}" if args.limit else ""
    return _model_dir(args) / "predictions" / f"encoder-{args.name}-corpus{limit}"


def cmd_model_compare(args: argparse.Namespace) -> None:
    from census import encoder

    parts = _corpus_dir(args)
    if not any(parts.glob("part-*.parquet")):
        raise Failure(f"no parts in {parts}; write them with `census model predict --corpus --name {args.name}`")
    with store.connect(_db(args), read_only=True) as con:
        con.begin()
        with encoder.checked_corpus_parts(con, parts, _run_dir(args), args.limit) as checked:
            tables = modelset.compare(con, checked)
    (parts.parent / f"{parts.name}-comparison.json").write_text(json.dumps(tables, indent=1) + "\n", encoding="utf-8")
    lines = []
    for title, rows in tables.items():
        lines += ["", title, "\t".join(rows[0]) if rows else "(no rows)"]
        lines += ["\t".join(str(v) for v in row.values()) for row in rows]
    print("\n".join(lines[1:]))


def cmd_model_apply(args: argparse.Namespace) -> None:
    parts = _corpus_dir(args)
    if not any(parts.glob("part-*.parquet")):
        raise Failure(f"no parts in {parts}; write them with `census model predict --corpus --name {args.name}`")
    # Not store.connect: it refuses a database another parser version built, and apply touches only
    # encoder_assignments and one meta row, whatever read the articles.
    with duckdb.connect(str(_db(args))) as con:
        articles, pairs = readers.apply_encoder(con, parts, _run_dir(args), args.limit)
    print(f"{articles} statements, {pairs} pairs from {args.name} into {_db(args)}")


def cmd_model_browser(args: argparse.Namespace) -> None:
    import random

    from census import browser, onepass

    run, out = _run_dir(args), _model_dir(args) / "browser" / args.name
    _trained(run)
    if not all((out / "onnx" / file).exists() for file in onepass.VARIANTS.values()):
        print(json.dumps({"bytes": onepass.export(run, out)}), flush=True)
    items, _ = _items(args)
    rows = list(items)
    rows = random.Random(args.seed).sample(rows, min(args.sample, len(rows)))
    results = browser.evaluate(out, rows, args.threads)
    (out / "evaluation.json").write_text(json.dumps(results, indent=1) + "\n", encoding="utf-8")
    print(f"evaluation in {out / 'evaluation.json'}")


def cmd_model_fixtures(args: argparse.Namespace) -> None:
    from census import onepass

    out = _model_dir(args) / "browser" / args.name
    if not (out / "onnx" / onepass.VARIANTS["w8"]).exists():
        raise Failure(f"no export in {out}; write it with `census model browser --name {args.name}`")
    cases = onepass.parity(out)
    print(f"{len(cases)} cases, {sum(len(c['chunks']) for c in cases)} chunks in {out / 'parity.json'}")


def cmd_model_publish(args: argparse.Namespace) -> None:

    from census import browser

    shipped = json.loads((ROOT / "model.json").read_text(encoding="utf-8"))
    args.name, args.snapshot = shipped["run"], shipped["snapshot"]
    out = _model_dir(args) / "browser" / args.name
    files = browser.hub_files(_run_dir(args), out, ROOT / "MODEL_CARD.md", shipped["sha256"], shipped["bytes"])
    if args.dry_run:
        print("\n".join(f"{name}\t{path}" for name, path in files.items()))
        return
    from huggingface_hub import CommitOperationAdd, CommitOperationDelete, HfApi

    api = HfApi()
    api.create_repo(shipped["repo"], exist_ok=True)
    # A commit only adds files: one an earlier run shipped (an int8 graph) would stay beside this run's.
    stale = [name for name in api.list_repo_files(shipped["repo"]) if name not in files and name != ".gitattributes"]
    commit = api.create_commit(
        shipped["repo"],
        [
            *(CommitOperationAdd(name, str(path)) for name, path in files.items()),
            *(CommitOperationDelete(path_in_repo=name) for name in stale),
        ],
        commit_message=f"Upload {args.name}",
    )
    # hub_files checked the app's files against the pins, so a later publish (a card change, a cleanup)
    # holds the same weights: the run's tag moves to it, and older commits keep their stale files.
    if any(t.name == args.name for t in api.list_repo_refs(shipped["repo"]).tags):
        api.delete_tag(shipped["repo"], tag=args.name)
    api.create_tag(shipped["repo"], tag=args.name, revision=commit.oid)
    # The app loads this commit, not the tag, which anyone with write access to the repo can move.
    shipped["revision"] = commit.oid
    # hub_files checked any pins already there, so these are the uploaded files' own.
    for name in [name for name in browser.APP_FILES if name in files]:
        shipped["sha256"][name] = runinfo.sha256(files[name])
        shipped["bytes"][name] = files[name].stat().st_size
    (ROOT / "model.json").write_text(json.dumps(shipped, indent=2) + "\n", encoding="utf-8")
    print(f"{commit.commit_url} (tag {args.name} at {commit.oid})")


def main(argv: list[str] | None = None) -> int:
    def snapshot_option(default: str) -> argparse.ArgumentParser:
        parent = argparse.ArgumentParser(add_help=False)
        parent.add_argument("--snapshot", default=default, help=f"name in census/snapshots/ (default: {default})")
        return parent

    snap, sample = snapshot_option("oa-2026-10"), snapshot_option("sample-2026-10")
    db = argparse.ArgumentParser(add_help=False)
    db.add_argument("--db", type=Path, help="database (default: census/data/<snapshot>.duckdb)")
    parser = argparse.ArgumentParser(
        prog="census", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="command", required=True)

    cmd = sub.add_parser("snapshot", parents=[sample], help="draw a stratified sample from Europe PMC")
    cmd.add_argument("--per-cell", type=int, default=15, help="articles per publisher and year")
    cmd.add_argument("--seed", type=int, default=20261013, help="seed for the draw")
    cmd.set_defaults(func=cmd_snapshot)
    cmd = sub.add_parser("run", parents=[sample, db], help="read the manifest from the PMC bucket into the database")
    cmd.add_argument("--inventory", help="bucket inventory date, or 'latest' (default: the snapshot's pin)")
    cmd.add_argument("--workers", type=int, default=16, help="parallel downloads in each process")
    cmd.add_argument("--processes", type=int, default=8, help="worker processes (0: none)")
    cmd.add_argument("--fresh", action="store_true", help="delete the database first (cached XML is reused)")
    cmd.add_argument("--xml-cache", type=Path, default=DATA / "xml-cache", help="gzipped XML kept for re-parsing")
    cmd.set_defaults(func=cmd_run)
    cmd = sub.add_parser("bulk", parents=[snap, db], help="read every open-access article from Europe PMC's bulk files")
    cmd.add_argument("--processes", type=int, default=16, help="files downloaded and parsed at once (0: none)")
    cmd.add_argument("--fresh", action="store_true", help="delete the database first (downloaded files are reused)")
    cmd.add_argument("--cache", type=Path, default=DATA / "bulk", help="where the bulk files are kept (about 169 GB)")
    cmd.add_argument(
        "--trim-to",
        type=Path,
        metavar="DIR",
        help="keep verified copies in DIR and discard staged originals, never --cache files (one worker on Windows)",
    )
    cmd.add_argument("--limit", type=int, help="read at most this many unread files, to try a run")
    cmd.set_defaults(func=cmd_bulk)
    cmd = sub.add_parser(
        "trim",
        parents=[snap],
        help="copy the bulk files with only what the parser reads (about a sixth of the size), each checked"
        " to parse the same; a rerun checks the copies again under a new parser",
    )
    cmd.add_argument("--cache", type=Path, default=DATA / "bulk", help="the original bulk files, only read")
    cmd.add_argument("--out", type=Path, default=DATA / "bulk-trim", help="where the trimmed copies go")
    cmd.add_argument("--processes", type=int, default=16, help="files trimmed at once (0: in this process)")
    cmd.set_defaults(func=cmd_trim)
    cmd = sub.add_parser("fields", parents=[snap, db], help="add journal fields from OpenAlex")
    cmd.add_argument("--sources", default=fields.OPENALEX_SOURCES, help="OpenAlex sources Parquet")
    cmd.set_defaults(func=cmd_fields)
    cmd = sub.add_parser("report", parents=[snap, db], help="print the summary tables")
    cmd.set_defaults(func=cmd_report)
    cmd = sub.add_parser(
        "export",
        parents=[snap, db],
        help="write the public dataset (no names in the role tables; statements only from CC BY and CC0 articles)",
    )
    cmd.add_argument("--partial", action="store_true", help="export even with unfinished units or no fields")
    cmd.add_argument("--out", type=Path, help="directory (default: census/data/export/<snapshot>)")
    cmd.set_defaults(func=cmd_export)
    cmd = sub.add_parser(
        "release",
        parents=[snap, db],
        help="export with sourceledger: hashes of the bulk files behind it, and no restricted source",
    )
    cmd.add_argument("--partial", action="store_true", help="release even with unfinished units or no fields")
    cmd.add_argument("--out", type=Path, help="new directory (default: census/data/release/<snapshot>)")
    cmd.add_argument("--cache", type=Path, default=DATA / "bulk", help="the bulk files, or their `census trim` copies")
    cmd.add_argument(
        "--openalex-cache",
        type=Path,
        default=DATA / "openalex-roles.jsonl",
        help="OpenAlex responses used by exported roles (default: census/data/openalex-roles.jsonl)",
    )
    cmd.add_argument(
        "--work", type=Path, help="sourceledger's record and build workspace (default: census/data/ledger/<snapshot>)"
    )
    cmd.add_argument(
        "--verify", action="store_true", help="check an existing release and its external inputs, write nothing"
    )
    cmd.set_defaults(func=cmd_release)
    cmd = sub.add_parser("aggregate", parents=[snap, db], help="write the counts the app's census page shows")
    cmd.add_argument("--partial", action="store_true", help="aggregate even with unfinished units or no fields")
    cmd.add_argument("--out", type=Path, help="JSON path (default: public/data/census.json in the app)")
    cmd.add_argument(
        "--openalex-cache",
        type=Path,
        default=DATA / "openalex-roles.jsonl",
        help="cached OpenAlex responses (default: census/data/openalex-roles.jsonl)",
    )
    cmd.set_defaults(func=cmd_aggregate)
    cmd = sub.add_parser(
        "norms", parents=[snap, db], help="write role shares per field and author position for the app"
    )
    cmd.add_argument("--min-articles", type=int, default=norms.MIN_ARTICLES, help="leave out smaller fields")
    cmd.add_argument("--out", type=Path, default=APP_NORMS, help="JSON path (default: the app's src/data/)")
    cmd.add_argument(
        "--labelled",
        type=Path,
        help="label CSV of a hand check, with its -key.csv beside it: adds the share of its articles the census"
        " reads exactly right (README: Human check)",
    )
    cmd.set_defaults(func=cmd_norms)
    cmd = sub.add_parser("label", parents=[snap, db], help="export a blind sample to hand-label")
    cmd.add_argument("--per-style", type=int, default=50, help="articles per text style")
    cmd.add_argument("--seed", type=int, default=20261013, help="seed for the sample")
    cmd.add_argument("--out", type=Path, help="CSV path (default: census/data/labels/<snapshot>.csv)")
    cmd.add_argument(
        "--set",
        action="store_true",
        help="write the label set instead: publishers without paired articles, by publisher and style, an overlap"
        " for a second labeller, the strata and weights in a -key.csv beside it, and paired disagreements to judge"
        " (default: census/data/labels/<snapshot>-set.csv)",
    )
    cmd.add_argument(
        "--sizes",
        type=int,
        nargs=3,
        default=list(labels.SET_SIZES.values()),
        metavar=("STATEMENT", "CONTRIB", "NONE"),
        help="label set rows per style: statement_text, contrib_text and none (default: %(default)s)",
    )
    cmd.add_argument(
        "--exclude",
        type=Path,
        nargs="+",
        default=[],
        metavar="CSV",
        help="with --set: leave out the articles in these label files, to draw a second set",
    )
    cmd.set_defaults(func=cmd_label)
    cmd = sub.add_parser(
        "openalex",
        parents=[snap, db],
        help="fetch OpenAlex's CRediT roles by DOI, to score",
        description="Fetch OpenAlex's CRediT roles by DOI into the cache and write them to openalex_assignments."
        " OPENALEX_API_KEY, if set, is sent as the key. Exit code 2 when OpenAlex throttled or stopped the run:"
        " rerun to resume from the cache.",
    )
    cmd.add_argument(
        "labels",
        type=Path,
        nargs="*",
        help="label sheets whose articles to fetch (default: the gold sets' sheets in census/data/labels/)",
    )
    cmd.add_argument("--all", action="store_true", help="every article with census roles and a DOI instead")
    cmd.add_argument(
        "--cache",
        type=Path,
        default=DATA / "openalex-roles.jsonl",
        help="OpenAlex's answers, appended per request (default: census/data/openalex-roles.jsonl)",
    )
    cmd.set_defaults(func=cmd_openalex)
    cmd = sub.add_parser(
        "byline-audit",
        parents=[snap, db],
        help="audit equal-count OpenAlex bylines without changing the census",
        description="Read the snapshot and look up a fixed sample of public DOIs in OpenAlex without an API key."
        " Write only aggregate JSON to stdout. Exit 2 if the OpenAlex lookup cannot finish.",
    )
    cmd.add_argument("--sample", type=_positive_int, default=2000, help="sample size (default: %(default)s)")
    cmd.set_defaults(func=cmd_byline_audit)
    cmd = sub.add_parser(
        "score",
        parents=[snap, db],
        help="score the parser against a labelled CSV, or the census and OpenAlex against gold",
    )
    cmd.add_argument(
        "labels",
        type=Path,
        nargs="+",
        help="the CSV from `census label`, gold filled (or a disagreement file, wrong filled); or definition-B"
        " gold JSONL files, to score the rule parser, the census as published and OpenAlex",
    )
    cmd.add_argument("--second", type=Path, help="a second labeller's copy, scored against the first on the overlap")
    cmd.add_argument("--key", type=Path, help="the label set's strata and weights (default: <labels>-key.csv if there)")
    cmd.add_argument(
        "--predictions",
        type=Path,
        help="score the JSONL `census model zero-shot` wrote, not the parser; with gold JSONL, score it beside the"
        " others",
    )
    cmd.set_defaults(func=cmd_score)
    model = sub.add_parser("model", help="train/held-out split, dataset and baselines for a statement-parsing model")
    model_sub = model.add_subparsers(dest="model_command", required=True)
    cmd = model_sub.add_parser("split", parents=[snap, db], help="pin the held-out articles in data/model/")
    cmd.set_defaults(func=cmd_model_split)
    cmd = model_sub.add_parser("dataset", parents=[snap, db], help="write train and held-out JSONL")
    cmd.set_defaults(func=cmd_model_dataset)
    cmd = model_sub.add_parser("score", parents=[snap, db], help="score predictions (default: the rule parser)")
    cmd.add_argument("predictions", type=Path, nargs="?", help='JSONL of {"pmcid", "pairs": [[position, slug]]}')
    cmd.add_argument("--rules", action="store_true", help="score the rule parser on the articles PREDICTIONS covers")
    cmd.set_defaults(func=cmd_model_score)
    cmd = model_sub.add_parser("zero-shot", parents=[snap, db], help="predict with a model on a local vLLM server")
    cmd.add_argument("--model", required=True, help="model name the server serves, e.g. Qwen/Qwen3.5-9B")
    cmd.add_argument("--base-url", default="http://localhost:8000/v1", help="root of a chat-completions API")
    cmd.add_argument("--workers", type=int, default=32, help="requests in flight, for the server to batch")
    cmd.add_argument("--limit", type=int, help="at most this many new articles")
    cmd.add_argument("--labels", type=Path, help="run on a labelled CSV instead of the held-out set")
    cmd.set_defaults(func=cmd_model_zero_shot)
    cmd = model_sub.add_parser("train", parents=[snap], help="fine-tune an encoder (needs `uv sync --group train`)")
    cmd.add_argument("--name", required=True, help="run directory under data/model/<snapshot>/runs/")
    cmd.add_argument("--model", help="Hugging Face checkpoint (default: answerdotai/ModernBERT-base)")
    cmd.add_argument("--revision", help="the model's Hub commit or branch (default: the pinned ModernBERT-base one)")
    cmd.add_argument("--train-articles", type=int, help="training articles to draw (default: 120000)")
    cmd.add_argument("--dev-articles", type=int, help="dev articles carved from train (default: 2000)")
    cmd.add_argument("--epochs", type=int, help="passes over the drawn articles (default: 1)")
    cmd.add_argument("--batch-size", type=int, help="examples per step (default: 32)")
    cmd.add_argument("--max-length", type=int, help="tokens per example (default: 512)")
    cmd.add_argument("--dataset", default="dataset", help="directory under data/model/<snapshot>/ with train.jsonl")
    cmd.add_argument("--init", help="start from this run's checkpoint (encoder and head)")
    cmd.add_argument("--learning-rate", type=float, help="peak learning rate for AdamW (default: 3e-5)")
    cmd.add_argument("--seed", type=int, help="seed for the draw, the dev set and the batches (default: 20261018)")
    cmd.add_argument("--open-licence-only", action="store_true", help="train and dev only on CC BY and CC0 articles")
    cmd.add_argument("--device", help="cuda or cpu (default: cuda)")
    cmd.set_defaults(func=cmd_model_train)
    cmd = model_sub.add_parser(
        "backfill", parents=[snap], help="record the training runs in data/model/<snapshot>/runs/ in MLflow"
    )
    cmd.set_defaults(func=cmd_model_backfill)
    cmd = model_sub.add_parser("predict", parents=[snap, db], help="predict with a trained encoder run")
    cmd.add_argument("--name", required=True, help="the run's directory name")
    cmd.add_argument("--device", default="cuda", help="cuda or cpu (default: cuda)")
    cmd.add_argument("--labels", type=Path, help="predict a labelled CSV instead of the held-out set")
    cmd.add_argument(
        "--corpus",
        action="store_true",
        help="read every free-text statement in the database into Parquet parts under predictions/; resumes",
    )
    cmd.add_argument("--chunk", type=int, help="articles per Parquet part (default: 20000)")
    cmd.add_argument("--limit", type=int, help="with --corpus: only the first articles, to try a run")
    cmd.set_defaults(func=cmd_model_predict)
    cmd = model_sub.add_parser(
        "compare", parents=[snap, db], help="rules against the encoder's corpus predictions, as JSON and text"
    )
    cmd.add_argument("--name", required=True, help="the run's directory name")
    cmd.add_argument("--limit", type=int, help="the --limit the predictions were made with")
    cmd.set_defaults(func=cmd_model_compare)
    cmd = model_sub.add_parser(
        "apply", parents=[snap, db], help="load an encoder's corpus predictions as the roles of free-text statements"
    )
    cmd.add_argument("--name", required=True, help="the run's directory name")
    cmd.add_argument("--limit", type=int, help="the --limit the predictions were made with")
    cmd.set_defaults(func=cmd_model_apply)
    cmd = model_sub.add_parser(
        "browser",
        parents=[snap],
        help="export to ONNX (fp32 and w8 copies) and score each on held-out, on CPU",
    )
    cmd.add_argument("--name", required=True, help="the run's directory name")
    cmd.add_argument("--sample", type=int, default=2000, help="held-out articles to score (default: 2000)")
    cmd.add_argument("--seed", type=int, default=20261019, help="seed for the sample")
    cmd.add_argument("--threads", type=int, default=16, help="CPU threads for onnxruntime (default: 16)")
    cmd.set_defaults(func=cmd_model_browser, labels=None)  # held-out only: a labelled CSV has no gold pairs
    cmd = model_sub.add_parser(
        "fixtures", parents=[snap], help="write parity.json: an export's inputs and outputs for the app's tests"
    )
    cmd.add_argument("--name", required=True, help="the run's directory name")
    cmd.set_defaults(func=cmd_model_fixtures)
    cmd = model_sub.add_parser(
        "publish", help="push the run census/model.json names, with MODEL_CARD.md as README, to the Hugging Face Hub"
    )
    cmd.add_argument("--dry-run", action="store_true", help="check the hashes and list the files, upload nothing")
    cmd.set_defaults(func=cmd_model_publish)

    args = parser.parse_args(argv)
    try:
        args.func(args)
    except (Failure, store.PinMismatch, ValueError) as error:  # a ValueError is bad input: one line, exit 1
        print(f"census {args.command}: {error}", file=sys.stderr)
        return getattr(error, "code", 1)
    return 0


if __name__ == "__main__":
    sys.exit(main())
