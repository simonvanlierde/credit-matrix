"""Build real-names-v2.json, and its names in .cache/real-names/, from the census.

Run from the census project, which has the database, the bulk files and this script's dependencies:

    cd census && taskset -c 8-15 .venv/bin/python ../conformance/names/build_real_names.py \
        data/oa-2026-10.duckdb data/bulk

The draw is seeded, so the same database and bulk files give the same files. The committed file holds
each name's place and hash, not the name; fetch_real_names.py rebuilds the names from PubMed Central.
See README.md for the design.
"""

import gzip
import json
import random
import sys
from collections import defaultdict
from multiprocessing import Pool
from pathlib import Path

import duckdb
from fetch_real_names import CACHE, IDS, article_authors, ids_digest, name_hash
from lxml import etree

from census.jats import _text

SEED = 20261130
UNITS = 40  # bulk files read, about 9,000 articles each
PER_DOMAIN = 400  # random names per OpenAlex domain
PER_FEATURE = 100  # cap on each oversampled markup feature
OPEN = "license LIKE '%/licenses/by/%' OR license LIKE '%/publicdomain/zero/%'"


def read_unit(args: tuple[Path, set[str]]) -> list[dict]:
    path, wanted = args
    found = []
    with gzip.open(path) as stream:
        for _, el in etree.iterparse(stream, tag="article", resolve_entities=False, no_network=True):
            ids = {i.get("pub-id-type"): (i.text or "").strip() for i in el.iterfind("front/article-meta/article-id")}
            pmcid = ids.get("pmcid") or (f"PMC{ids['pmc']}" if ids.get("pmc", "").isdigit() else "")
            if pmcid in wanted:
                found += [
                    {"pmcid": pmcid, "position": position, **author}
                    for position, author in enumerate(article_authors(el, _text))
                    if author is not None
                ]
            el.clear(keep_tail=False)
            while el.getprevious() is not None:
                del el.getparent()[0]
    return found


def features(row: dict) -> list[str]:
    return [
        f
        for f, on in [
            (f"name-style {row['name_style']}", row["name_style"] != "western"),
            ("prefix", bool(row["prefix"])),
            ("suffix", bool(row["suffix"])),
            ("alternatives", bool(row["alternatives"])),
        ]
        if on
    ]


def main(db: str, bulk: str) -> None:
    rng = random.Random(SEED)
    con = duckdb.connect(db, read_only=True)
    units = sorted(
        u for (u,) in con.execute("SELECT DISTINCT source_unit FROM articles WHERE source_unit IS NOT NULL").fetchall()
    )
    units = sorted(rng.sample([u for u in units if (Path(bulk) / u).exists()], UNITS))
    meta = {
        pmcid: (lic, domain)
        for pmcid, lic, domain in con.execute(
            f"""SELECT a.pmcid, a.license, f.domain FROM articles a JOIN article_fields f USING (pmcid)
                WHERE a.source_unit IN (SELECT unnest(?)) AND ({OPEN}) AND a.error IS NULL
                  AND a.n_authors BETWEEN 1 AND 50 AND f.domain IS NOT NULL
                  -- Notices name the journal or its office as the author, not a person.
                  AND a.article_type NOT IN ('correction', 'retraction', 'expression-of-concern', 'addendum')""",
            [units],
        ).fetchall()
    }
    with Pool(8) as pool:
        rows = [r for unit in pool.map(read_unit, [(Path(bulk) / u, set(meta)) for u in units]) for r in unit]

    by_article = defaultdict(list)
    for r in rows:
        by_article[r["pmcid"]].append(r)
    by_domain = defaultdict(list)
    for pmcid in sorted(by_article):
        by_domain[meta[pmcid][1]].append(pmcid)
    # One random author per random article: a whole author list repeats one team's names. Each article
    # seeds its own pick, so a change to one article moves no other pick.
    picked = {}
    for domain in sorted(by_domain):
        for pmcid in rng.sample(by_domain[domain], min(PER_DOMAIN, len(by_domain[domain]))):
            row = random.Random(f"{SEED}/{pmcid}").choice(by_article[pmcid])
            picked[(pmcid, row["position"])] = (row, "random")
    pool_by_feature = defaultdict(list)
    for r in rows:
        for f in features(r):
            pool_by_feature[f].append(r)
    for f in sorted(pool_by_feature):
        for row in rng.sample(pool_by_feature[f], min(PER_FEATURE, len(pool_by_feature[f]))):
            picked.setdefault((row["pmcid"], row["position"]), (row, f))

    places, names = [], []
    for (pmcid, position), (row, sample) in sorted(picked.items()):
        author = {k: v for k, v in row.items() if k not in {"pmcid", "position"}}
        place = {"id": f"{pmcid}/{position}", "license": meta[pmcid][0], "domain": meta[pmcid][1], "sample": sample}
        places.append({**place, "name_sha256": name_hash(author)})
        names.append({**place, **author})
    doc = {
        "version": 2,
        "source": "Europe PMC open-access bulk files read by the CRediT Matrix census (snapshot oa-2026-10), "
        "articles under CC BY or CC0; names as the publishers marked them up in JATS",
        "units": units,
        "names": places,
    }
    IDS.write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8")
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    cache = {"ids_sha256": ids_digest(doc), "names": names}
    CACHE.write_text(json.dumps(cache, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    counts = defaultdict(int)
    for r in places:
        counts[r["sample"]] += 1
    print(len(rows), "authors read;", dict(counts))


if __name__ == "__main__":
    main(*sys.argv[1:])
