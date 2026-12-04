"""Audit position-only comparisons without changing the snapshot or role cache."""

import datetime
import hashlib
import json
import re
import time
import unicodedata
import urllib.parse
from collections import Counter, defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from itertools import batched
from typing import Any

import duckdb

from census import net, openalex, readers
from census.roles import ROLE_PATTERNS

SEED = "credit-census-byline-v1"
_ORCID = re.compile(r"(?:https?://orcid\.org/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])")


@dataclass(frozen=True)
class Author:
    name: str
    orcid: str | None = None


Pairs = set[tuple[int, str]]


@dataclass
class Article:
    pmcid: str
    doi: str
    authors: list[Author]
    census: Pairs
    cached: Pairs


def _name(name: str) -> str:
    folded = unicodedata.normalize("NFKC", name).casefold()
    return " ".join("".join(c if unicodedata.category(c)[0] in "LMN" else " " for c in folded).split())


def _orcid(value: str | None) -> str:
    match = _ORCID.fullmatch((value or "").strip())
    return match[1] if match else ""


def _unique(values: Sequence[str], positions: Iterable[int]) -> dict[str, int]:
    groups: dict[str, list[int]] = defaultdict(list)
    for i in positions:
        if values[i]:
            groups[values[i]].append(i)
    return {key: items[0] for key, items in groups.items() if len(items) == 1}


def align(local: list[Author], remote: list[Author]) -> tuple[str, list[int] | None]:
    """Map OpenAlex positions to one-based census positions only when the whole byline can be matched."""
    n = len(local)
    if n != len(remote):
        return "different_count", None
    local_ids, remote_ids = ([_orcid(a.orcid) for a in byline] for byline in (local, remote))
    own, other = _unique(local_ids, range(n)), _unique(remote_ids, range(n))
    if len(own) != sum(map(bool, local_ids)) or len(other) != sum(map(bool, remote_ids)):
        return "unresolved", None
    mapping = {other[key]: own[key] for key in own.keys() & other}
    left = set(range(n)) - set(mapping.values())
    right = set(range(n)) - mapping.keys()
    own = _unique([_name(a.name) for a in local], left)
    other = _unique([_name(a.name) for a in remote], right)
    for key in own.keys() & other:
        i, j = own[key], other[key]
        if not (local_ids[i] and remote_ids[j]):
            mapping[j] = i
    if len(mapping) == n:
        order = [mapping[j] + 1 for j in range(n)]
        return ("same_order" if order == list(range(1, n + 1)) else "reordered"), order
    left_ids = {local_ids[i] for i in left - set(mapping.values())}
    right_ids = {remote_ids[j] for j in right - mapping.keys()}
    if ("" not in left_ids and right_ids - {""}) or ("" not in right_ids and left_ids - {""}):
        return "different_orcids", None
    return "unresolved", None


def sample(con: duckdb.DuckDBPyConnection, size: int) -> tuple[dict[str, Any], list[Article]]:
    """Draw a fixed sample from works with roles on both sides and equal cached author counts."""
    meta = dict(con.execute("SELECT key, value FROM meta").fetchall())
    digest = meta.get("openalex_roles_sha256")
    if not digest:
        raise ValueError("the database has no pinned OpenAlex role cache")
    con.execute("SET threads=2")
    readers.use_roles(con)
    chosen = con.execute(
        """
        WITH eligible AS (
            SELECT a.pmcid, a.authors, a.orcids,
                   regexp_replace(lower(trim(a.doi)), '^https://doi[.]org/', '') AS doi
            FROM articles a
            SEMI JOIN census_roles c USING (pmcid)
            SEMI JOIN openalex_assignments o ON o.pmcid = a.pmcid AND o.n_authors = a.n_authors
                     AND o.cache_sha256 = ?
            WHERE a.n_authors >= 2 AND len(a.authors) = a.n_authors
                  AND a.style NOT IN ('error', 'missing', 'retry')
        )
        SELECT pmcid, doi, authors, orcids, count(*) OVER () FROM eligible
        WHERE doi LIKE '10.%' AND NOT regexp_matches(doi, '[,|]')
        ORDER BY sha256(? || pmcid), pmcid LIMIT ?
        """,
        [digest, SEED, size],
    ).fetchall()
    ids = [row[0] for row in chosen]
    local: dict[str, Pairs] = defaultdict(set)
    cached: dict[str, Pairs] = defaultdict(set)
    for pmcid, position, role in con.execute(
        "SELECT pmcid, author_position, role FROM census_roles WHERE pmcid IN (SELECT unnest(?))", [ids]
    ).fetchall():
        local[pmcid].add((position, role))
    for pmcid, position, role in con.execute(
        """SELECT o.pmcid, o.author_position, o.role FROM openalex_assignments o JOIN articles a USING (pmcid)
           WHERE o.pmcid IN (SELECT unnest(?)) AND o.cache_sha256 = ? AND o.n_authors = a.n_authors""",
        [ids, digest],
    ).fetchall():
        cached[pmcid].add((position, role))
    articles = [
        Article(
            pmcid,
            doi,
            [Author(name or "", orcids[i] if orcids and i < len(orcids) else None) for i, name in enumerate(names)],
            local[pmcid],
            cached[pmcid],
        )
        for pmcid, doi, names, orcids, _ in chosen
    ]
    return {
        "eligible_articles": chosen[0][-1] if chosen else 0,
        "sample_seed": SEED,
        "sample_sha256": hashlib.sha256("\n".join(ids).encode()).hexdigest(),
        "openalex_roles_sha256": digest,
        "census_parser": meta.get("parser"),
        "census_encoder": meta.get("encoder"),
    }, articles


def _lookup(dois: Iterable[str]) -> dict[str, list[dict]]:
    """Read live exact DOI matches with no API key. Keep duplicate answers visible."""
    works: dict[str, list[dict]] = defaultdict(list)
    for i, group in enumerate(batched(sorted(set(dois)), openalex.BATCH, strict=False)):
        if i:
            time.sleep(openalex.PAUSE)
        params = {"filter": "doi:" + "|".join(group), "select": "doi,authorships,is_authors_truncated", "per-page": 100}
        data = json.loads(net.get(f"{openalex.API}?{urllib.parse.urlencode(params)}", give_up=frozenset({429})))
        if data["meta"]["count"] > len(data["results"]):
            raise ValueError("an OpenAlex answer did not fit on one page")
        for work in data["results"]:
            if (doi := openalex.normal(work.get("doi") or "")) in group:
                works[doi].append(work)
    return works


def audit(articles: list[Article]) -> dict[str, Any]:
    """Count byline outcomes and measure role impact only where live positional roles match the cache."""
    works = _lookup(a.doi for a in articles)
    verdicts: Counter[str] = Counter()
    stable_verdicts: Counter[str] = Counter()
    role_drift = changed = moved = before = after = compared = exact_before = exact_after = 0
    census_pairs = openalex_pairs = 0
    for a in articles:
        candidates = works.get(a.doi, [])
        if len(candidates) != 1:
            verdicts["ambiguous_work" if candidates else "no_exact_work"] += 1
            continue
        work = candidates[0]
        if work["is_authors_truncated"]:
            verdicts["truncated_byline"] += 1
            continue
        remote = [Author(x.get("raw_author_name") or "", x.get("raw_orcid")) for x in work["authorships"] or []]
        verdict, order = align(a.authors, remote)
        verdicts[verdict] += 1
        if verdict == "different_count":
            continue
        _, live = openalex._work(work)
        if {(p, role) for p, role in live if role in ROLE_PATTERNS} != a.cached:
            role_drift += 1
            continue
        stable_verdicts[verdict] += 1
        if order is not None:
            remapped = {(order[p - 1], role) for p, role in a.cached}
            compared += 1
            changed += remapped != a.cached
            moved += sum(order[p - 1] != p for p, _ in a.cached)
            before += len(a.census & a.cached)
            after += len(a.census & remapped)
            exact_before += a.census == a.cached
            exact_after += a.census == remapped
            census_pairs += len(a.census)
            openalex_pairs += len(a.cached)
    return {
        "openalex_live_date": datetime.datetime.now(datetime.UTC).date().isoformat(),
        "sampled_articles": len(articles),
        "byline": dict(verdicts),
        "role_drift_articles": role_drift,
        "stable_role_articles": sum(stable_verdicts.values()),
        "stable_byline": dict(stable_verdicts),
        "compared_role_articles": compared,
        "changed_role_articles": changed,
        "reassigned_pairs": moved,
        "census_pairs_compared": census_pairs,
        "openalex_pairs_compared": openalex_pairs,
        "shared_pairs_before": before,
        "shared_pairs_after": after,
        "exact_articles_before": exact_before,
        "exact_articles_after": exact_after,
    }
