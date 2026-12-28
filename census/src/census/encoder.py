"""A fine-tuned encoder that reads CRediT statements: the smallest model to compare with the rule parser.

The model answers 14 yes/no questions per author, one per CRediT role, so its output maps straight onto
the (position, slug) pairs `modelset.score` counts. Pair-level precision and recall pooled over articles
are the same numbers `census model score` prints. `census.onepass` builds the inputs and trains and
exports the model; this module holds the settings, the author text, the dev split, decoding to pairs,
scoring and the prediction writers.

None of it needs torch; `onepass` imports torch and transformers from the optional `train` dependency group.
"""

import hashlib
import json
import math
import os
import random
import re
import sys
import tempfile
import time
from collections import defaultdict
from collections.abc import Callable, Generator, Iterable
from contextlib import contextmanager
from dataclasses import dataclass
from itertools import zip_longest
from pathlib import Path
from typing import Any

import duckdb
import pyarrow.parquet as pq

from census import labels, modelset, runinfo
from census.modelset import Pairs
from census.roles import ROLE_PATTERNS

ROLES = list(ROLE_PATTERNS)


@dataclass
class Config:
    """Every setting of a run, written to `<run>/config.json`."""

    model: str = "answerdotai/ModernBERT-base"
    revision: str = "8949b909ec900327062f0ebf497f51aef5e6f0c8"
    """The base model's commit on the Hugging Face Hub, so a rerun starts from the same weights."""
    train_articles: int = 120_000
    """Articles drawn from train.jsonl, by publisher and style (see `subsample`)."""
    dev_articles: int = 2_000
    dev_every: int = 50
    """One statement group in this many goes to dev, carved from train; held-out is never looked at."""
    max_length: int = 512
    batch_size: int = 32
    epochs: int = 1
    learning_rate: float = 3e-5
    weight_decay: float = 0.01
    warmup_share: float = 0.06
    seed: int = 20261018
    open_licence_only: bool = False
    """Train only on CC BY and CC0 articles (`publishable` in the dataset), so the weights can be shared."""
    device: str = "cuda"


THRESHOLDS = (0.3, 0.4, 0.5, 0.6, 0.7)
"""Decision thresholds tried on dev after each epoch; the best one is kept with the checkpoint."""


# --- rows to labels, and probabilities back to pairs ---


def initials(name: str) -> list[str]:
    """Ways a statement may write an author's initials: "N.-G.R.", "NGR" and "Ryu NG" for "Na-Gyeong Ryu".

    The last word is taken as the surname, which is right for most bylines; the model also sees the name.
    """
    words = name.split()
    if not words:
        return []
    *given, surname = words
    given_parts = [[p[0] for p in re.split(r"-+", g) if p] for g in given]
    dotted = "".join("-".join(f"{c}." for c in g) for g in given_parts) + f"{surname[0]}."
    compact = "".join(c for g in given_parts for c in g)
    variants = [dotted, compact + surname[0]] + ([f"{surname} {compact}"] if compact else [])
    return list(dict.fromkeys(variants))


def author_text(name: str, position: int, n_authors: int) -> str:
    return f"{name} ({', '.join(initials(name))}); author {position} of {n_authors}"


def label_vectors(gold: Iterable[Iterable[Any]], n_authors: int) -> list[list[float]]:
    """One 14-long 0/1 vector per author, in byline order, from gold [[position, slug], ...]."""
    vectors = [[0.0] * len(ROLES) for _ in range(n_authors)]
    for position, slug in gold:
        vectors[int(position) - 1][ROLES.index(slug)] = 1.0
    return vectors


def decode(probabilities: Iterable[Iterable[float]], threshold: float) -> Pairs:
    """(position, slug) for every author (in byline order) and role at or above the threshold."""
    return {
        (position, ROLES[r])
        for position, row in enumerate(probabilities, 1)
        for r, p in enumerate(row)
        if p >= threshold
    }


def stratum(row: dict[str, Any]) -> tuple[str, str]:
    return row["publisher"] or "", row["style"]


def is_dev(statement: str, every: int) -> bool:
    """Whether a training statement goes to dev. Identical statements (by `modelset`'s normalisation)
    land on the same side, so no copy of a dev text is trained on."""
    text = re.sub(r"\s+", " ", statement.strip()).lower()
    return int(hashlib.sha256(text.encode()).hexdigest(), 16) % every == 0


def subsample(rows: list[dict[str, Any]], target: int, seed: int) -> list[dict[str, Any]]:
    """About `target` rows (all of them if there are fewer), each publisher-and-style stratum getting a
    share in proportion to the square root of its size: MDPI and Frontiers still lead, the small
    publishers whose layouts differ get far more than their raw share. A stratum smaller than its share
    gives all its rows, and the rest of its share goes to the larger ones."""
    strata: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        strata[stratum(row)].append(row)
    weight = sum(math.sqrt(len(v)) for v in strata.values())
    rng = random.Random(seed)
    picked: list[dict[str, Any]] = []
    for key in sorted(strata, key=lambda k: (len(strata[k]), k)):  # smallest first, so leftovers flow up
        members = strata[key]
        share = math.ceil((target - len(picked)) * math.sqrt(len(members)) / weight)
        picked += rng.sample(members, max(0, min(len(members), share)))
        weight -= math.sqrt(len(members))
    rng.shuffle(picked)
    return picked


# --- batching, scoring and prediction ---


def _batches(lengths: list[int], size: int, rng: random.Random | None) -> list[list[int]]:
    """Index batches of similar length, so little of each batch is padding. Shuffled when `rng` is given."""
    order = list(range(len(lengths)))
    if rng:
        rng.shuffle(order)
    pool = size * 50
    batches = []
    for start in range(0, len(order), pool):
        chunk = sorted(order[start : start + pool], key=lengths.__getitem__)
        batches += [chunk[i : i + size] for i in range(0, len(chunk), size)]
    if rng:
        rng.shuffle(batches)
    return batches


def evaluate(rows: list[dict[str, Any]], per_article: list[list[list[float]]]) -> dict[str, dict[str, float]]:
    """Precision, recall, F1 and exact share on dev at each threshold, as `census model score` counts them."""
    gold = {r["pmcid"]: {(int(p), s) for p, s in r["gold"]} for r in rows}
    results = {}
    for t in THRESHOLDS:
        articles = (("(all)", decode(a, t), gold[r["pmcid"]], 1.0) for r, a in zip(rows, per_article, strict=True))
        ((_, _, precision, recall, f1, exact, _, _),) = labels.table(articles)
        results[str(t)] = {"precision": precision, "recall": recall, "f1": f1 or 0.0, "exact": exact}
    return results


def _log(log: Path, record: dict[str, Any]) -> None:
    print(json.dumps(record), flush=True)
    with log.open("a", encoding="utf-8") as f:
        f.write(json.dumps(record) + "\n")


Reader = Callable[[list[dict[str, Any]]], tuple[list[list[list[float]]], set[int]]]
"""Rows -> per article, per author, the role probabilities; and indexes of statements cut to fit."""


def predict(run: Path, items: Iterable[dict[str, Any]], out: Path, device: str, batch_size: int = 32) -> int:
    """Write one line with pmcid, pairs and truncation status per item. Returns the number of articles."""
    from census import onepass

    read, threshold, max_length = onepass.reader(run, device, batch_size)
    rows = list(items)
    probs, cut = read(rows)
    if cut:
        print(f"{len(cut)} of {len(rows)} statements cut to {max_length} tokens", file=sys.stderr)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8") as f:
        for i, (row, p) in enumerate(zip(rows, probs, strict=True)):
            record = {"pmcid": row["pmcid"], "pairs": sorted(decode(p, threshold)), "truncated": i in cut}
            f.write(json.dumps(record) + "\n")
    return len(rows)


def pair_rows(pmcids: list[str], pairs: list[Pairs], cut: set[int]) -> dict[str, list[Any]]:
    """A row per pair, including article truncation. An article with no pair gets a row with a null role."""
    columns: dict[str, list[Any]] = {"pmcid": [], "author_position": [], "role": [], "truncated": []}
    for i, (pmcid, found) in enumerate(zip(pmcids, pairs, strict=True)):
        for position, role in sorted(found) or [(None, None)]:
            columns["pmcid"].append(pmcid)
            columns["author_position"].append(position)
            columns["role"].append(role)
            columns["truncated"].append(i in cut)
    return columns


# Bump this when model inputs, decoding or the part schema change.
CORPUS_VERSION = b"onepass-corpus-v3"


def _model_fingerprint(run: Path) -> bytes:
    checkpoint = run / "checkpoint"
    if not checkpoint.is_dir():
        raise ValueError(f"{run.name} has no checkpoint; supply the run that produced the predictions")
    files = [run / "config.json", run / "best.json", *sorted(p for p in checkpoint.iterdir() if p.is_file())]
    digest = hashlib.sha256(CORPUS_VERSION)
    for path in files:
        digest.update(str(path.relative_to(run)).encode() + b"\0" + runinfo.sha256(path).encode())
    return digest.hexdigest().encode()


def autocast_bfloat16(device: str) -> bool:
    return device.partition(":")[0] == "cuda"


def _inference_settings(device: str, batch_size: int) -> bytes:
    precision = "bfloat16 autocast" if autocast_bfloat16(device) else "autocast off"
    return json.dumps({"device": device, "precision": precision, "batch_size": batch_size}).encode()


def _part_fingerprints(rows: list[dict[str, Any]], model: bytes, inference: bytes) -> dict[bytes, bytes]:
    inputs = [(r["pmcid"], r["statement"], r["authors"]) for r in rows]
    digest = hashlib.sha256(json.dumps(inputs, ensure_ascii=False, separators=(",", ":")).encode())
    return {
        b"model_sha256": model,
        b"inference": inference,
        b"inputs_sha256": digest.hexdigest().encode(),
        b"articles": str(len(rows)).encode(),
    }


def _check_part(part: Path, expected: dict[bytes, bytes]) -> None:
    metadata = pq.read_schema(part).metadata or {}
    if any(metadata.get(key) != value for key, value in expected.items()):
        raise ValueError(f"{part.name} has different prediction inputs; move the old parts aside and rerun prediction")


@contextmanager
def checked_corpus_parts(
    con: duckdb.DuckDBPyConnection, directory: Path, run: Path, limit: int | None = None
) -> Generator[list[str]]:
    """Pin shard files while the caller reads the predictions checked against this model and corpus."""
    parts = sorted(directory.glob("part-*.parquet"), key=lambda part: (len(part.name), part.name))
    if not parts:
        raise ValueError(f"no parts in {directory}; run census model predict --corpus --name {run.name}")
    # Replacing a shard path must not change the file DuckDB reads after verification.
    with tempfile.TemporaryDirectory(dir=directory, prefix=".checked-") as pinned:
        checked = [Path(pinned) / part.name for part in parts]
        for part, copy in zip(parts, checked, strict=True):
            os.link(part, copy)

        metadata = [pq.read_schema(path).metadata or {} for path in checked]
        try:
            # The first legacy shard can be shorter than a later prose shard.
            size = max(int(part.get(b"articles", b"0")) for part in metadata)
        except ValueError:
            size = 0
        inference = metadata[0].get(b"inference")
        if size < 1 or not inference:
            raise ValueError(
                f"{parts[0].name} has no prediction provenance; move the old parts aside and rerun prediction"
            )
        model = _model_fingerprint(run)
        for i, (part, rows) in enumerate(zip_longest(checked, modelset.free_text_chunks(con, size, limit))):
            if part is None or rows is None or part.name != f"part-{i:05d}.parquet":
                raise ValueError(
                    f"parts in {directory} do not cover the current corpus; "
                    "move the old parts aside and rerun prediction"
                )
            _check_part(part, _part_fingerprints(rows, model, inference))
        yield [str(part) for part in checked]


def predict_corpus(
    run: Path, chunks: Iterable[list[dict[str, Any]]], out: Path, device: str, total: int, batch_size: int = 32
) -> int:
    """Write `out/part-NNNNN.parquet` per chunk, with `pair_rows`' columns. A part already written is skipped,
    if its model, inference settings and ordered inputs match. Returns the number of articles read."""
    import pyarrow as pa

    from census import onepass

    model = _model_fingerprint(run)
    inference = _inference_settings(device, batch_size)
    out.mkdir(parents=True, exist_ok=True)
    for existing in out.glob("part-*.parquet"):
        _check_part(existing, {b"model_sha256": model, b"inference": inference})
    read, threshold, max_length = onepass.reader(run, device, batch_size)
    schema = pa.schema(
        [("pmcid", pa.string()), ("author_position", pa.int32()), ("role", pa.string()), ("truncated", pa.bool_())]
    )
    start, done, seen = time.monotonic(), 0, 0
    parts: set[Path] = set()
    for n, rows in enumerate(chunks):
        seen += len(rows)
        part = out / f"part-{n:05d}.parquet"
        parts.add(part)
        fingerprints = _part_fingerprints(rows, model, inference)
        if part.exists():
            _check_part(part, fingerprints)
            continue
        probs, cut = read(rows)
        table = pa.table(
            pair_rows([r["pmcid"] for r in rows], [decode(p, threshold) for p in probs], cut),
            schema=schema.with_metadata(fingerprints),
        )
        with tempfile.TemporaryDirectory(dir=out, prefix=".pending-") as stage:
            pending = Path(stage) / part.name
            pq.write_table(table, pending)
            try:
                os.link(pending, part)
            except FileExistsError:
                _check_part(part, fingerprints)
        done += len(rows)
        rate = done / (time.monotonic() - start)
        left = (total - seen) / rate / 60
        print(
            f"{part.name}: {seen} of {total} articles ({len(cut)} cut to {max_length} tokens),"
            f" {rate:.0f} articles/s, {left:.0f} min left",
            flush=True,
        )
    if extra := set(out.glob("part-*.parquet")) - parts:
        raise ValueError(f"{min(extra).name} has no input chunk; move the old parts aside and rerun prediction")
    return done
