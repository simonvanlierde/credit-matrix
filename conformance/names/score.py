# /// script
# requires-python = ">=3.12"
# dependencies = ["nameparser==3.2.0"]
# ///
"""Score a name splitter's family names on the shared cases or on OpenAlex's gold standard.

    uv run --script conformance/names/score.py [nameparser|credit-matrix] [shared|openalex]

`shared` reads the same rows as src/core/__tests__/shared-names.test.ts: the display splits not marked
ambiguous, and the random draw of real names, which fetch_real_names.py puts in .cache/ first. A family
name includes its particles, as in that test.

`openalex` reads OpenAlex's human name gold standard, fetched into .cache/ at a pinned commit (README.md,
"OpenAlex gold standard"). Its labels are lowercase ASCII and keep a leading particle only sometimes, so
both sides are folded and compared without leading particles or trailing suffixes. It prints the share
right on all rows and on the names written given name first in Latin script, and writes the misses to
.cache/openalex-<splitter>-misses.jsonl.

`credit-matrix` runs src/core/parse-authors.ts through split.mjs, so it needs Node.
"""

import hashlib
import json
import re
import subprocess
import sys
import unicodedata
import urllib.request
from collections import Counter
from collections.abc import Callable
from pathlib import Path

import nameparser

HERE = Path(__file__).parent
PARTS = ["dropping-particle", "non-dropping-particle", "family"]
PEOPLE = json.loads((HERE / "people-v4.json").read_text(encoding="utf-8"))
PARTICLES = set(PEOPLE["name_parts"]["particles"])
SUFFIXES = set(PEOPLE["name_parts"]["suffixes"])

GOLD_URL = (
    "https://raw.githubusercontent.com/ourresearch/human-name-parser-gold-standard/"
    "61fa1e3298b8d6cba66b4df481a188c751eaa85b/gold-standard.jsonl"
)
GOLD_SHA256 = "50eb3f6e4a6877dd67d78e3b5be02a80a1da2b95d42cd37a5ba70f657b5e574e"
GOLD = HERE / ".cache/openalex-gold-standard.jsonl"
# NFKD leaves these letters whole, and the gold set spells them in ASCII.
ASCII = str.maketrans(
    {"ø": "o", "æ": "ae", "ß": "ss", "đ": "d", "ł": "l", "œ": "oe", "þ": "th", "ı": "i", "‐": "-", "‑": "-"}
)


def split_nameparser(displays: list[str]) -> list[str]:
    return [nameparser.parse(d).family for d in displays]


def split_credit_matrix(displays: list[str]) -> list[str]:
    out = subprocess.run(
        ["node", HERE / "split.mjs"], input=json.dumps(displays), capture_output=True, text=True, check=True
    )
    return [family for _, family in json.loads(out.stdout)]


SPLITTERS: dict[str, Callable[[list[str]], list[str]]] = {
    "nameparser": split_nameparser,
    "credit-matrix": split_credit_matrix,
}


def shared_cases() -> list[tuple[str, str, str]]:
    """(id, display string, expected family name with particles)."""
    real = json.loads((HERE / ".cache/real-names-v2.json").read_text(encoding="utf-8"))
    rows = [
        (s["display"], s["display"], " ".join(filter(None, [s["csl"].get(k) for k in PARTS])))
        for s in PEOPLE["display_splits"]
        if not s.get("ambiguous")
    ]
    rows += [
        (n["id"], f"{n['given']} {n['family']}", n["family"])
        for n in real["names"]
        if n["sample"] == "random" and n["given"]
    ]
    return rows


def score_shared(split: Callable[[list[str]], list[str]], name: str) -> None:
    rows = shared_cases()
    got = split([d for _, d, _ in rows])
    missed = [(i, d, want, g) for (i, d, want), g in zip(rows, got, strict=True) if g != want]
    print(f"{name}: {len(rows) - len(missed)} of {len(rows)} family names right")
    for i, display, want, g in missed:
        print(f"  {i}: {display!r} gives {g!r}, not {want!r}")


def gold_rows() -> list[dict]:
    """The gold standard, fetched once and checked against its hash."""
    if not GOLD.exists():
        GOLD.parent.mkdir(exist_ok=True)
        with urllib.request.urlopen(GOLD_URL, timeout=60) as response:
            data = response.read()
        if (digest := hashlib.sha256(data).hexdigest()) != GOLD_SHA256:
            sys.exit(f"{GOLD_URL} has SHA-256 {digest}, not {GOLD_SHA256}")
        GOLD.write_bytes(data)
    return [json.loads(line) for line in GOLD.read_text(encoding="utf-8").splitlines()]


def fold(s: str) -> str:
    """The gold set's spelling: lowercase ASCII, no apostrophes, single spaces."""
    s = unicodedata.normalize("NFKD", s.lower().translate(ASCII)).encode("ascii", "ignore").decode()
    return " ".join(re.sub(r"['’ʼ]", "", s).split())


def core(family: str) -> str:
    """A folded family name without the particles before it or a suffix after it."""
    words = fold(family).split()
    while len(words) > 1 and words[-1].rstrip(".") in SUFFIXES:
        words.pop()
    while len(words) > 1 and words[0] in PARTICLES:
        words.pop(0)
    return " ".join(words)


def given_first_latin(row: dict) -> bool:
    """Whether a name is written given name first in Latin script, with no title or credential."""
    raw = row["raw_author_name"]
    return (
        not row["author_id"].startswith("cred-")
        and not row["title"]
        and bool(row["first"])
        and "," not in raw
        and all(c in " -.'’" or unicodedata.name(c, "").startswith(("LATIN", "COMBINING", "HYPHEN")) for c in raw)
    )


def kind(display: str, want: str, got: str) -> str:
    if want.endswith(" " + got):
        return "compound family name"
    return "family name first" if fold(display).split()[:1] == [want] else "other"


def score_openalex(split: Callable[[list[str]], list[str]], name: str) -> None:
    rows = [r for r in gold_rows() if r["last"]]
    got = split([r["raw_author_name"] for r in rows])
    missed = []
    for r, g in zip(rows, got, strict=True):
        want, have = core(r["last"]), core(g)
        if want != have:
            missed.append({**r, "got": g, "kind": kind(r["raw_author_name"], want, have)})
    latin = sum(given_first_latin(r) for r in rows)
    latin_missed = [m for m in missed if given_first_latin(m)]
    print(f"{name}: {1 - len(missed) / len(rows):.1%} of {len(rows):,} family names right")
    print(f"  given name first in Latin script: {1 - len(latin_missed) / latin:.1%} of {latin:,}")
    print(f"  missed there: {dict(Counter(m['kind'] for m in latin_missed).most_common())}")
    out = HERE / f".cache/openalex-{name}-misses.jsonl"
    out.write_text("".join(json.dumps(m, ensure_ascii=False) + "\n" for m in missed), encoding="utf-8")
    print(f"  misses: {out}")


def main(name: str = "nameparser", cases: str = "shared") -> None:
    {"shared": score_shared, "openalex": score_openalex}[cases](SPLITTERS[name], name)


if __name__ == "__main__":
    main(*sys.argv[1:])
