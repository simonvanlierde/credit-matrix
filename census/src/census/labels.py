"""Hand-label a sample of statements, then score the parser against the labels.

`export` writes a CSV with each article's numbered authors and statement text and an empty `gold`
column. The parser's output is left out, so a label is not anchored to its guess. Fill `gold` like

    1: conceptualization, software; 2: writing - review & editing; all: validation

with author numbers from the `authors` column ("all" for every author), CRediT role names in any
wording the parser knows, and `none` for a statement that assigns no CRediT roles.

`export_set` writes the label set for the publishers `paired` cannot measure, stratified by
publisher, and `export_disagreements` a file of paired articles where the tags and the parser
disagree, to be judged by hand.
"""

import csv
import json
import math
import random
from collections import Counter, defaultdict
from collections.abc import Iterable
from pathlib import Path

import duckdb

from census.roles import clean, find_roles

# Styles read from free text, which is where parsing can go wrong. jats4r and plos_uri are machine tags.
TEXT_STYLES = ("statement_text", "contrib_text", "none")

SET_SIZES = {"statement_text": 100, "contrib_text": 30, "none": 30}
"""Articles per style in the label set. `none` rows have a contributions text with no CRediT roles
found, so their labels count the statements the parser missed."""
PAIRED_ENOUGH = 1000
"""A publisher with this many articles in `paired_scores` is measured there and left out of the label set."""
MIN_SHARE = 0.005
"""A publisher with less than this share of a style's pool is sampled within "(other)"."""
DISAGREEMENT_PUBLISHER = "Multidisciplinary Digital Publishing Institute (MDPI)"
VERDICTS = ("tag", "parser", "both", "neither")
"""What a `wrong` cell in the disagreement file may say."""

# Counts articles the way the paired_scores view does: tagged, with a statement, and with a tag or a parsed role.
_COVERED = """
SELECT publisher FROM articles
WHERE style IN ('jats4r', 'plos_uri') AND statement IS NOT NULL
  AND (pmcid IN (SELECT pmcid FROM assignments) OR pmcid IN (SELECT pmcid FROM paired))
GROUP BY 1 HAVING count(*) >= ?
"""

_DISAGREEING = """
WITH t AS (
    SELECT pmcid FROM articles WHERE publisher = ? AND style IN ('jats4r', 'plos_uri') AND statement IS NOT NULL
),
g AS (SELECT pmcid, author_position, role FROM assignments WHERE pmcid IN (SELECT pmcid FROM t)),
p AS (SELECT pmcid, author_position, role FROM paired WHERE pmcid IN (SELECT pmcid FROM t))
SELECT DISTINCT pmcid FROM g FULL JOIN p USING (pmcid, author_position, role)
WHERE g.role IS NULL OR p.role IS NULL ORDER BY pmcid
"""


def export(con: duckdb.DuckDBPyConnection, path: Path, per_style: int, seed: int) -> int:
    """`per_style` random articles with a statement for each text style, shuffled and without the style.
    Returns the row count."""
    rng = random.Random(seed)
    rows = []
    for style in TEXT_STYLES:
        pool = con.execute(
            "SELECT pmcid, authors, statement FROM articles WHERE statement IS NOT NULL AND style = ? ORDER BY pmcid",
            [style],
        ).fetchall()
        for pmcid, authors, text in rng.sample(pool, min(per_style, len(pool))):
            rows.append((pmcid, _numbered(authors), _cell(text), ""))
    rng.shuffle(rows)
    _write(path, ["pmcid", "authors", "text", "gold"], rows)
    return len(rows)


def key_path(path: Path) -> Path:
    """The key file `export_set` writes next to the label set: each article's stratum and weight."""
    return path.with_stem(path.stem + "-key")


def export_set(
    con: duckdb.DuckDBPyConnection,
    path: Path,
    seed: int,
    sizes: dict[str, int] = SET_SIZES,
    overlap: int = 25,
    exclude: Iterable[str] = (),
) -> int:
    """The label set to `path` and its strata to `key_path(path)`; returns the row count.

    Each style's articles come from publishers with fewer than PAIRED_ENOUGH paired articles (all
    publishers for `none`, which is never paired), split over publishers by the square root of their
    size so the big ones get the most rows and the small ones still some. The key gives each article's
    stratum and its `weight`, the stratum's article count over the rows drawn from it, so `score`
    counts each row for the articles it stands for. `overlap` rows, drawn by the same seed, are marked
    for a second labeller. The labeller's file holds no style, stratum or weight, and its rows are
    shuffled, so nothing in it shows the parser's verdict. `exclude` leaves out articles an earlier set
    already holds, so a second set adds new ones; its weights then stand for the articles left.
    """
    rng = random.Random(seed)
    skip = set(exclude)
    covered = {p for (p,) in con.execute(_COVERED, [PAIRED_ENOUGH]).fetchall()}
    picked = []
    for style, n in sizes.items():
        pool = con.execute(
            "SELECT pmcid, publisher FROM articles WHERE statement IS NOT NULL AND style = ? ORDER BY pmcid", [style]
        ).fetchall()
        pool = [(pmcid, p) for pmcid, p in pool if (style == "none" or p not in covered) and pmcid not in skip]
        strata = _strata(pool)
        for stratum, quota in sorted(_allocate({k: len(v) for k, v in strata.items()}, n).items()):
            weight = f"{len(strata[stratum]) / quota:.6g}" if quota else ""
            picked += [(pmcid, stratum, weight) for pmcid in rng.sample(strata[stratum], quota)]
    second = set(rng.sample([pmcid for pmcid, _, _ in picked], min(overlap, len(picked))))
    rng.shuffle(picked)
    texts = _texts(con, [pmcid for pmcid, _, _ in picked])
    rows = [
        (pmcid, "1" if pmcid in second else "", _numbered(texts[pmcid][0]), _cell(texts[pmcid][1]), "")
        for pmcid, _, _ in picked
    ]
    _write(path, ["pmcid", "overlap", "authors", "text", "gold"], rows)
    _write(key_path(path), ["pmcid", "publisher", "weight"], sorted(picked))
    return len(rows)


def export_disagreements(con: duckdb.DuckDBPyConnection, path: Path, seed: int, n: int = 20) -> int:
    """`n` paired DISAGREEMENT_PUBLISHER articles where the tags and the parser differ, both shown, to
    `path`; returns the row count. It has its own random draw, so changing the label set leaves it alone."""
    ids = [p for (p,) in con.execute(_DISAGREEING, [DISAGREEMENT_PUBLISHER]).fetchall()]
    ids = sorted(random.Random(seed).sample(ids, min(n, len(ids))))
    texts = _texts(con, ids)
    rows = []
    for pmcid in ids:
        tags = set(con.execute("SELECT author_position, role FROM assignments WHERE pmcid = ?", [pmcid]).fetchall())
        parsed = set(con.execute("SELECT author_position, role FROM paired WHERE pmcid = ?", [pmcid]).fetchall())
        authors, text = texts[pmcid]
        rows.append(
            (pmcid, _numbered(authors), _cell(text), _pairs(tags), _pairs(tags - parsed), _pairs(parsed - tags), "", "")
        )
    _write(path, ["pmcid", "authors", "text", "tags", "only_tags", "only_parser", "wrong", "notes"], rows)
    return len(rows)


def _strata(pool: list[tuple[str, str | None]]) -> dict[str, list[str]]:
    """PMCIDs per publisher, the publishers under MIN_SHARE of the pool pooled into "(other)"."""
    by_publisher: dict[str, list[str]] = defaultdict(list)
    for pmcid, publisher in pool:
        by_publisher[publisher or "(no publisher)"].append(pmcid)
    strata: dict[str, list[str]] = defaultdict(list)
    for publisher, ids in by_publisher.items():
        strata[publisher if len(ids) >= MIN_SHARE * len(pool) else "(other)"] += ids
    return strata


def _allocate(sizes: dict[str, int], n: int) -> dict[str, int]:
    """`n` split over strata in proportion to the square root of their size, by largest remainder. A
    stratum smaller than its share gives all it has, and the rest is split over the others."""
    full: dict[str, int] = {}
    while True:
        rest = {k: s for k, s in sizes.items() if k not in full}
        left = n - sum(full.values())
        total = sum(math.sqrt(s) for s in rest.values())
        exact = {k: left * math.sqrt(s) / total for k, s in rest.items()} if total else {}
        quota = {k: int(x) for k, x in exact.items()}
        for k in sorted(exact, key=lambda k: (quota[k] - exact[k], k))[: left - sum(quota.values())]:
            quota[k] += 1
        short = {k: sizes[k] for k in quota if quota[k] > sizes[k]}
        if not short:
            return full | quota
        full |= short


def _texts(con: duckdb.DuckDBPyConnection, ids: list[str]) -> dict[str, tuple[list[str], str]]:
    found = con.execute("SELECT pmcid, authors, statement FROM articles WHERE pmcid IN (SELECT unnest(?))", [ids])
    return {pmcid: (authors or [], text or "") for pmcid, authors, text in found.fetchall()}


def _numbered(authors: list[str]) -> str:
    return " | ".join(f"{i}. {name}" for i, name in enumerate(authors, 1))


def _pairs(pairs: set[tuple[int, str]]) -> str:
    """(position, slug) pairs written the way a `gold` cell is: "1: software, validation; 2: resources"."""
    roles: dict[int, list[str]] = defaultdict(list)
    for position, slug in sorted(pairs):
        # parse_gold needs the "and": "review editing" matches no role pattern.
        roles[position].append(slug.replace("-", " ").replace("review editing", "review and editing"))
    return "; ".join(f"{p}: {', '.join(r)}" for p, r in roles.items())


def _write(path: Path, header: list[str], rows: list[tuple]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    # utf-8-sig so a spreadsheet opened for labelling shows the names right.
    with path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.writer(f, lineterminator="\n")
        writer.writerow(header)
        writer.writerows(rows)


def _cell(text: str) -> str:
    """Article text, defused for spreadsheets: a leading = + - @ would run as a formula."""
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


def parse_gold(gold: str, n_authors: int) -> set[tuple[int, str]]:
    """(author position, role slug) pairs in a `gold` cell."""
    if gold.strip().lower() == "none":
        return set()
    pairs = set()
    for part in filter(str.strip, gold.split(";")):
        who, colon, roles = part.partition(":")
        who = who.strip().lower()
        if not colon or (who != "all" and not (who.isascii() and who.isdigit())):
            raise ValueError(f"{part.strip()!r}: author is neither a number nor 'all'")
        if who != "all" and not 1 <= int(who) <= n_authors:
            raise ValueError(f"{part.strip()!r}: the article has {n_authors} authors")
        slugs = {slug for _, _, slug in find_roles(clean(roles))}
        if not slugs:
            raise ValueError(f"{part.strip()!r}: no CRediT role found")
        positions = range(1, n_authors + 1) if who == "all" else [int(who)]
        pairs |= {(p, slug) for p in positions for slug in slugs}
    return pairs


ROLE_NAMES = {
    "conceptualization": "conceptualization",
    "data curation": "data-curation",
    "formal analysis": "formal-analysis",
    "funding acquisition": "funding-acquisition",
    "investigation": "investigation",
    "methodology": "methodology",
    "project administration": "project-administration",
    "resources": "resources",
    "software": "software",
    "supervision": "supervision",
    "validation": "validation",
    "visualization": "visualization",
    "writing - original draft": "writing-original-draft",
    "writing - review & editing": "writing-review-editing",
}
"""Role name as a definition-B label writes it -> slug."""
EVIDENCE = ("named", "worded", "inferred")
"""How a role or degree is stated: by its CRediT name, in wording the mapping table covers, or vaguely."""
DEGREES = ("lead", "equal", "supporting")
ICMJE_ROLES = ("conceptualization", "methodology", "investigation", "formal-analysis", "writing-review-editing")
"""What the generous view reads an ICMJE pledge as: one role per criterion clause, review rather than drafting."""
_ASSERTION_KEYS = {"quote", "mentions", "authors", "roles", "pledge", "resolved_by", "others_of"}
_ROLE_KEYS = {"role", "evidence", "degree", "degree_evidence"}


def check_label(label: list[dict], text: str, n_authors: int) -> list[dict]:
    """A definition-B label (a list of assertions), checked against its statement, with each group
    word's authors computed from `others_of`. Raises ValueError naming the first fault."""
    if not isinstance(label, list):
        raise ValueError("label is not a list")
    out = [dict(a) if isinstance(a, dict) else a for a in label]  # a non-dict fails the key check below
    for i, a in enumerate(out):
        where = f"assertion {i}"
        if not isinstance(a, dict) or not a.keys() <= _ASSERTION_KEYS:
            raise ValueError(f"{where}: unknown keys {sorted(set(a) - _ASSERTION_KEYS) if isinstance(a, dict) else a}")
        if not isinstance(a.get("quote"), str) or not a["quote"] or a["quote"] not in text:
            raise ValueError(f"{where}: quote {a.get('quote')!r} is not in the statement")
        if not isinstance(a.get("mentions"), list) or not all(isinstance(m, str) for m in a["mentions"]):
            raise ValueError(f"{where}: mentions is not a list of names")
        authors = a.get("authors")
        if not isinstance(authors, list) or len(set(authors)) != len(authors):
            raise ValueError(f"{where}: authors is not a list of distinct numbers")
        if not all(type(n) is int and 1 <= n <= n_authors for n in authors):
            raise ValueError(f"{where}: authors {authors} outside 1..{n_authors}")
        if ("roles" in a) == ("pledge" in a) or ("roles" in a and not a["roles"]):
            raise ValueError(f"{where}: needs exactly one of roles or a pledge")
        if "pledge" in a and a["pledge"] != "icmje":
            raise ValueError(f"{where}: pledge {a['pledge']!r} is not 'icmje'")
        for r in a.get("roles", []):
            if not isinstance(r, dict) or not r.keys() <= _ROLE_KEYS:
                raise ValueError(f"{where}: role entry {r!r} has unknown keys")
            if r.get("role") not in ROLE_NAMES:
                raise ValueError(f"{where}: role {r.get('role')!r} is not one of the 14 names")
            if r.get("evidence") not in EVIDENCE:
                raise ValueError(f"{where}: evidence {r.get('evidence')!r} is not one of {EVIDENCE}")
            if ("degree" in r) != ("degree_evidence" in r):
                raise ValueError(f"{where}: degree and degree_evidence come together")
            if "degree" in r and (r["degree"] not in DEGREES or r["degree_evidence"] not in EVIDENCE):
                raise ValueError(f"{where}: degree {r['degree']!r} / {r['degree_evidence']!r} not allowed")
        if a.get("resolved_by", "order") not in ("order", "near-miss"):
            raise ValueError(f"{where}: resolved_by {a['resolved_by']!r} is not 'order' or 'near-miss'")
    for i, a in enumerate(out):
        if "others_of" not in a:
            continue
        refs = a["others_of"]
        if (
            not isinstance(refs, list)
            or not refs
            or not all(type(j) is int and 0 <= j < len(out) and j != i for j in refs)
        ):
            raise ValueError(f"assertion {i}: others_of {refs!r} must point at other assertions")
        named = {n for j in refs for n in out[j]["authors"]}
        rest = [n for n in range(1, n_authors + 1) if n not in named]
        if a["authors"] and sorted(a["authors"]) != rest:
            raise ValueError(f"assertion {i}: authors {a['authors']} are not the others_of complement {rest}")
        a["authors"] = rest
    label_degrees(out)
    return out


def label_pairs(
    label: list[dict], evidence: Iterable[str] = EVIDENCE, *, pledges: bool = False
) -> set[tuple[int, str]]:
    """(author, slug) pairs of a checked label: strict is evidence=("named",), general the default,
    generous adds pledges read as ICMJE_ROLES. Generous is an upper bound, not a training target: in tagged
    articles with a pledge, 38% of the pairs it adds match a tag."""
    keep = set(evidence)
    pairs = {
        (n, ROLE_NAMES[r["role"]])
        for a in label
        for r in a.get("roles", [])
        if r["evidence"] in keep
        for n in a["authors"]
    }
    if pledges:
        pairs |= {(n, slug) for a in label if "pledge" in a for n in a["authors"] for slug in ICMJE_ROLES}
    return pairs


def label_degrees(label: list[dict], evidence: Iterable[str] = EVIDENCE) -> dict[tuple[int, str], str]:
    """(author, slug) -> degree for the degrees stated with the given evidence. Raises ValueError
    when one author's role gets two different degrees."""
    keep, out = set(evidence), {}
    for a in label:
        for r in a.get("roles", []):
            if r.get("degree_evidence") not in keep:
                continue
            for n in a["authors"]:
                key = (n, ROLE_NAMES[r["role"]])
                if out.setdefault(key, r["degree"]) != r["degree"]:
                    raise ValueError(f"author {n} {key[1]}: degrees {out[key]} and {r['degree']}")
    return out


def label_format(label: list[dict]) -> str:
    """credit if at least half the roles are named, narrative if fewer, icmje if only pledges, else none.
    One CRediT word ("supervision") in a narrative statement does not make it a CRediT statement."""
    evidence = [r["evidence"] for a in label for r in a.get("roles", [])]
    if evidence:
        return "credit" if 2 * evidence.count("named") >= len(evidence) else "narrative"
    return "icmje" if any("pledge" in a for a in label) else "none"


def gold_string(pairs: set[tuple[int, str]]) -> str:
    """A view's pairs as an old-style `gold` cell, for `score`."""
    return _pairs(pairs) or "none"


def read_rows(path: Path) -> list[dict[str, str]]:
    """The rows of a CSV `export` or `export_set` wrote."""
    with path.open(newline="", encoding="utf-8-sig") as f:
        return list(csv.DictReader(f))


def _labelled(path: Path) -> list[dict[str, str]]:
    return [r for r in read_rows(path) if r["gold"].strip()]


def _articles(con: duckdb.DuckDBPyConnection, pmcids: list[str]) -> dict[str, tuple[int, str, str]]:
    """Author count, publisher and style of each article in the database, by pmcid."""
    sql = "SELECT pmcid, n_authors, publisher, style FROM articles WHERE pmcid IN (SELECT unnest(?))"
    return {p: (n or 0, pub or "(no publisher)", style) for p, n, pub, style in con.execute(sql, [pmcids]).fetchall()}


def _article(articles: dict[str, tuple[int, str, str]], pmcid: str) -> tuple[int, str, str]:
    if pmcid not in articles:
        raise ValueError(f"{pmcid}: not in this database")
    return articles[pmcid]


def _gold(row: dict[str, str], n_authors: int) -> set[tuple[int, str]]:
    try:
        return parse_gold(row["gold"], n_authors)
    except ValueError as error:
        raise ValueError(f"{row['pmcid']}: {error}") from error


def _add(c: list[float], predicted: set, gold: set, weight: float = 1.0) -> None:
    """Adds one article to weighted tp, fp, fn, exact, weight and squared weight, and the unweighted count."""
    for i, x in enumerate((len(predicted & gold), len(predicted - gold), len(gold - predicted), predicted == gold, 1)):
        c[i] += weight * x
    c[5] += weight * weight
    c[6] += 1


def _rates(tp: float, fp: float, fn: float, exact: float, w: float, w2: float, n: float) -> tuple:
    """Articles, precision, recall, F1, the share exactly right and its 95% interval. A rate with
    nothing to count is None: precision when nothing was predicted, recall when nothing was to be found."""
    precision = tp / (tp + fp) if tp + fp else None
    recall = tp / (tp + fn) if tp + fn else None
    f1 = 2 * tp / (2 * tp + fp + fn) if tp + fp + fn else None
    share = exact / w
    low, high = _wilson(share, w * w / w2)
    return int(n), *(None if x is None else round(x, 3) for x in (precision, recall, f1, share, low, high))


def _wilson(p: float, n: float, z: float = 1.96) -> tuple[float, float]:
    """Wilson score interval for a share `p` of `n` articles. With weighted rows `n` is the effective
    sample size, the squared sum of the weights over the sum of their squares."""
    centre = (p + z * z / (2 * n)) / (1 + z * z / n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return centre - half, centre + half


def table(articles: Iterable[tuple[str, set, set, float]]) -> list[tuple]:
    """`_rates` per group, sorted by group, from (group, predicted, gold, weight) for each article."""
    counts: dict[str, list[float]] = defaultdict(lambda: [0.0] * 7)
    for group, predicted, gold, weight in articles:
        _add(counts[group], predicted, gold, weight)
    return [(group, *_rates(*c)) for group, c in sorted(counts.items())]


def score(
    con: duckdb.DuckDBPyConnection,
    path: Path,
    by: str = "style",
    key: Path | None = None,
    predictions: dict[str, set[tuple[int, str]]] | None = None,
) -> list[tuple]:
    """Precision, recall and F1 over (author, role) pairs, and the share of articles exactly right with
    its 95% interval, per style, per style and publisher, per style and role, or over all rows (`all`).
    Per role, an article counts only where the role is predicted or in its gold, and is exactly right
    when that role's authors are. The style is the database's. The stratum and weight come from `key`
    (by default `key_path(path)` when it exists); without a key file each row weighs 1 under the
    database's publisher. The article count is unweighted. `predictions` are
    scored instead of the parser's `assignments`; an article missing from them predicts nothing."""
    key = key or key_path(path)
    strata = {}
    if key.exists():
        with key.open(newline="", encoding="utf-8-sig") as f:
            strata = {r["pmcid"]: (r["publisher"], float(r["weight"])) for r in csv.DictReader(f)}
    rows = _labelled(path)
    ids = [r["pmcid"] for r in rows]
    info = _articles(con, ids)
    assigned: dict[str, set[tuple[int, str]]] = defaultdict(set)
    if predictions is None:
        sql = "SELECT pmcid, author_position, role FROM assignments WHERE pmcid IN (SELECT unnest(?))"
        for pmcid, position, role in con.execute(sql, [ids]).fetchall():
            assigned[pmcid].add((position, role))
    articles = []
    for row in rows:
        n_authors, publisher, style = _article(info, row["pmcid"])
        if strata and row["pmcid"] not in strata:
            raise ValueError(f"{row['pmcid']}: not in {key}")
        publisher, weight = strata.get(row["pmcid"], (publisher, 1.0))
        predicted = assigned[row["pmcid"]] if predictions is None else predictions.get(row["pmcid"], set())
        gold = _gold(row, n_authors)
        if by == "role":
            articles += [
                (f"{style}: {slug}", {p for p in predicted if p[1] == slug}, {g for g in gold if g[1] == slug}, weight)
                for slug in {role for _, role in predicted | gold}
            ]
            continue
        group = {"style": style, "all": "all"}.get(by, f"{style}: {publisher}")
        articles.append((group, predicted, gold, weight))
    return table(articles)


def agreement(con: duckdb.DuckDBPyConnection, first: Path, second: Path) -> tuple:
    """The second labeller scored against the first on the overlap rows both labelled, as one unweighted
    `score` row."""
    a = {r["pmcid"]: r for r in _labelled(first) if r.get("overlap") == "1"}
    c = [0.0] * 7
    rows = [r for r in _labelled(second) if r["pmcid"] in a]
    info = _articles(con, [r["pmcid"] for r in rows])
    for row in rows:
        n_authors, _, _ = _article(info, row["pmcid"])
        _add(c, _gold(row, n_authors), _gold(a[row["pmcid"]], n_authors))
    if not c[6]:
        raise ValueError(f"{first} and {second} share no labelled overlap article")
    return _rates(*c)


def verdicts(path: Path) -> Counter[str]:
    """How often the disagreement file says the tag, the parser, both or neither was wrong."""
    counts = Counter(r["wrong"].strip().lower() for r in read_rows(path) if r["wrong"].strip())
    if bad := sorted(set(counts) - set(VERDICTS)):
        raise ValueError(f"wrong is {', '.join(bad)}; use one of {', '.join(VERDICTS)}")
    return counts


def read_gold(path: Path) -> dict[str, set[tuple[int, str]]]:
    """The general-view pairs of each article in a definition-B gold file (JSON Lines of pmcid and label)."""
    with path.open(encoding="utf-8") as f:
        return {r["pmcid"]: label_pairs(r["label"]) for r in map(json.loads, f)}


def _f1(c: tuple[int, ...] | list[int]) -> float:
    return 2 * c[0] / max(2 * c[0] + c[1] + c[2], 1)


def paired_f1(
    gold: dict[str, set],
    systems: dict[str, dict[str, set]],
    ids: list[str],
    base: str,
    draws: int = 1000,
    seed: int = 20261127,
) -> list[tuple]:
    """Per system: (name, articles, precision, recall, F1, F1 minus `base`'s, and that difference's 95%
    interval) over the (author, role) pairs of `ids`. One resample of the articles per draw scores every
    system, so the interval is paired. An article a system lacks predicts nothing; a rate with nothing
    to count is None, and `base` has no difference."""
    per = {name: [_counts(pred.get(i, set()), gold[i]) for i in ids] for name, pred in systems.items()}
    diffs: dict[str, list[float]] = {name: [] for name in systems if name != base}
    rng = random.Random(seed)
    for _ in range(draws if ids else 0):
        pick = [rng.randrange(len(ids)) for _ in ids]
        f1 = {name: _f1([sum(c[j][k] for j in pick) for k in range(3)]) for name, c in per.items()}
        for name, out in diffs.items():
            out.append(f1[name] - f1[base])
    totals = {name: tuple(sum(x[k] for x in c) for k in range(3)) for name, c in per.items()}
    rows = []
    for name, (tp, fp, fn) in totals.items():
        f1 = _f1((tp, fp, fn)) if tp + fp + fn else None
        diff = None if name == base or f1 is None else f1 - _f1(totals[base])
        d = sorted(diffs.get(name, []))
        interval = (d[int(0.025 * len(d))], d[int(0.975 * len(d)) - 1]) if d else (None, None)
        rates = (tp / (tp + fp) if tp + fp else None, tp / (tp + fn) if tp + fn else None, f1, diff, *interval)
        rows.append((name, len(ids), *(None if x is None else round(x, 3) for x in rates)))
    return rows


def _counts(predicted: set, gold: set) -> tuple[int, int, int]:
    return len(predicted & gold), len(predicted - gold), len(gold - predicted)
