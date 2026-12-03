"""Read a source into the database, a unit at a time: resume, progress, and a stop on outages."""

import sys
import time
from collections import deque
from collections.abc import Callable
from concurrent.futures import Executor, ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import Protocol

import duckdb

from census import store
from census.rows import Rows

# Stop when this many units in a row came back with nearly every article still to retry: the network
# or the disk is down, and reading on would store nothing for hours.
OUTAGE_UNITS, OUTAGE_SHARE = 5, 0.95


class Source[U: store.Unit](Protocol):
    """Where articles come from. Implementations must pickle: units are read in worker processes.

    `read` returns the unit's rows and its record for the units table. Reading a unit again replaces its rows, so a unit
    left unfinished by failed downloads is simply read again on the next run.
    """

    name: str

    def units(self) -> list[str]: ...

    def read(self, unit: str) -> tuple[list[Rows], U]: ...


class _InProcess(Executor):
    """For tests and debugging: no worker processes."""

    def map(self, fn, *iterables, **_):
        return map(fn, *iterables, strict=True)


def _read[U: store.Unit](job: tuple[Source[U], str]) -> tuple[list[Rows], U]:
    source, unit = job
    return source.read(unit)


def run[U: store.Unit](
    source: Source[U],
    db: Path,
    processes: int | None = None,
    limit: int | None = None,
    *,
    save: Callable[[duckdb.DuckDBPyConnection, list[Rows], U], bool] | None = None,
) -> dict[str, int]:
    """Read every unfinished unit of `source` into `db`, or the first `limit` of them. `processes=0` reads
    in this process. If supplied, `save` persists a worker result in the parent and returns whether
    to continue. Otherwise each result is written with `store.insert`.

    Returns counts per style, plus "retry" (articles left for the next run) and "stopped" (an outage,
    or a worker process that died).
    """
    with store.connect(db) as con:
        finished = {unit for (unit,) in con.execute("SELECT unit FROM units WHERE finished").fetchall()}
        pending = [unit for unit in source.units() if unit not in finished][:limit]
        counts: dict[str, int] = {}
        recent: deque[bool] = deque(maxlen=OUTAGE_UNITS)
        start, articles = time.monotonic(), 0
        pool = _InProcess() if processes == 0 else ProcessPoolExecutor(processes)
        with pool:
            # A streamed result still has a temporary original on disk until the parent saves it.
            window = (processes or 8) * (2 if save is None else 1)
            results = pool.map(_read, ((source, unit) for unit in pending), buffersize=window)
            try:
                for i, (rows, unit) in enumerate(results, 1):
                    keep_going = True
                    if save is None:
                        store.insert(con, rows, unit)
                    else:
                        keep_going = save(con, rows, unit)
                    for r in rows:
                        counts[r.style] = counts.get(r.style, 0) + 1
                    retries = unit["retries"]
                    counts["retry"] = counts.get("retry", 0) + retries
                    articles += len(rows)
                    recent.append(retries > 0 and retries >= OUTAGE_SHARE * (retries + len(rows)))
                    rate = articles / (time.monotonic() - start)
                    print(f"{i}/{len(pending)} units, {articles} articles, {rate:.0f} a second", file=sys.stderr)
                    outage = len(recent) == OUTAGE_UNITS and all(recent)
                    if outage or not keep_going:
                        why = f"the last {OUTAGE_UNITS} units could not be downloaded" if keep_going else unit["unit"]
                        print(f"stopped: {why}", file=sys.stderr)
                        counts["stopped"] = 1
                        pool.shutdown(cancel_futures=True)
                        break
            except BrokenProcessPool:
                print("stopped: a worker process died (out of memory?); rerun to resume", file=sys.stderr)
                counts["stopped"] = 1
    return {k: v for k, v in counts.items() if v}
