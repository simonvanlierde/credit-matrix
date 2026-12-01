# /// script
# requires-python = ">=3.12"
# dependencies = ["nameparser==3.2.1"]
# ///
"""Score pasted-name splits on the shared cases or on OpenAlex's gold standard.

    uv run --script conformance/names/score.py [--splitter NAME|module:function] [--set shared|openalex]

These paste-only scores measure splitting a display string. For the shared real-name rows, that
string joins publisher-supplied given and family fields. Structured imports keep those parts and
are checked separately in src/core/__tests__/shared-names.test.ts.

A `module:function` splitter is any Python callable that takes a display name and returns its family name as a
string; add its package with `uv run --with <package> --script conformance/names/score.py --splitter pkg.mod:split`.

`shared` reads the same rows as src/core/__tests__/shared-names.test.ts: the display splits not marked
ambiguous, and the random draw of real names, which fetch_real_names.py puts in .cache/ first. A family
name includes its particles, as in that test.

`openalex` reads OpenAlex's human name gold standard, fetched into .cache/ at a pinned commit (README.md,
"OpenAlex gold standard"). Its labels are lowercase ASCII and keep a leading particle only sometimes, so
both sides are folded and compared without trailing suffixes, and without leading particles for the headline
(with them in brackets, so a particle bug still shows). Names in another script are not scored: the labels
are romanized. It prints the share right on the names written given name first, on all Latin-script rows, and
on the misses hand-checked in openalex-gold-checked.json, and writes the misses to
.cache/openalex-<splitter>-misses.jsonl.

`credit-matrix` runs src/core/parse-authors.ts through split.mjs, so it needs Node.
"""

import argparse
import hashlib
import importlib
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
    print(f"{name} (paste-only): {len(rows) - len(missed)} of {len(rows)} family names right")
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


def core(family: str, *, particles: bool = False) -> str:
    """A folded family name without a suffix after it and, unless asked, the particles before it."""
    words = fold(family).split()
    while len(words) > 1 and words[-1].rstrip(".") in SUFFIXES:
        words.pop()
    while not particles and len(words) > 1 and words[0] in PARTICLES:
        words.pop(0)
    return " ".join(words)


def latin(raw: str) -> bool:
    """Whether a name is in Latin script, so its folded parts can match the gold's romanized labels."""
    return all(not c.isalpha() or unicodedata.name(c, "").startswith("LATIN") for c in raw)


def given_first_latin(row: dict) -> bool:
    """Whether a name is written given name first in Latin script, with no title, credential or other mark.

    The same filter as citesync's just/score_openalex_names.py, so the two figures compare.
    """
    raw = row["raw_author_name"]
    return (
        not row["author_id"].startswith("cred-")
        and not row["title"]
        and bool(row["first"])
        and "," not in raw
        and all(c in " -.'’" or unicodedata.name(c, "").startswith(("LATIN", "COMBINING", "HYPHEN")) for c in raw)
    )


def kind(row: dict, want: str, got: str) -> str:
    if row["suffix"]:
        return "suffix"
    if want.endswith(" " + got):
        return "compound family name"
    return "family name first" if fold(row["raw_author_name"]).split()[:1] == [want] else "other"


def share(missed: list[dict], rows: list[dict]) -> str:
    return f"{1 - len(missed) / len(rows):.1%} of {len(rows):,}"


def score_openalex(split: Callable[[list[str]], list[str]], name: str) -> None:
    every = [r for r in gold_rows() if r["last"] and not r["author_id"].startswith("cred-")]
    # A name in another script comes back in that script, which the romanized labels cannot match.
    rows = [r for r in every if latin(r["raw_author_name"])]
    got = split([r["raw_author_name"] for r in rows])
    missed, with_particles = [], 0
    for r, g in zip(rows, got, strict=True):
        want, have = core(r["last"]), core(g)
        if want != have:
            missed.append({**r, "got": g, "kind": kind(r, want, have)})
        with_particles += core(r["last"], particles=True) != core(g, particles=True)
    first = [r for r in rows if given_first_latin(r)]
    first_missed = [m for m in missed if given_first_latin(m)]
    print(f"{name} (paste-only): family names right, leading particles aside")
    print(f"  given name first, no title or comma: {share(first_missed, first)}")
    print(f"    missed: {dict(Counter(m['kind'] for m in first_missed).most_common())}")
    print(f"  all Latin-script rows: {share(missed, rows)} ({1 - with_particles / len(rows):.1%} with particles)")
    print(f"    missed: {dict(Counter(m['kind'] for m in missed).most_common())}")
    print(f"  not scored: {len(every) - len(rows):,} rows in another script")
    checked = json.loads((HERE / "openalex-gold-checked.json").read_text(encoding="utf-8"))
    verdicts = Counter(c["verdict"] for c in checked)
    if unknown := set(verdicts) - {"gold right", "gold wrong", "ambiguous"}:
        sys.exit(f"openalex-gold-checked.json has unknown verdicts: {sorted(unknown)}")
    print(
        f"  hand-checked misses: gold right {verdicts['gold right']}, wrong {verdicts['gold wrong']}, "
        f"ambiguous {verdicts['ambiguous']} of {len(checked)}"
    )
    right = {(c["author_id"], c["work_id"]) for c in checked if c["verdict"] == "gold right"}
    scored = sum((r["author_id"], r["work_id"]) in right for r in rows)
    still = sum((m["author_id"], m["work_id"]) in right for m in missed)
    print(f"    right now where the gold is right, in Latin script: {scored - still} of {scored}")
    out = HERE / f".cache/openalex-{name.replace(':', '-')}-misses.jsonl"
    out.write_text("".join(json.dumps(m, ensure_ascii=False) + "\n" for m in missed), encoding="utf-8")
    print(f"  misses: {out}")


def splitter(name: str) -> Callable[[list[str]], list[str]]:
    """A built-in splitter, or module:function taking a display name and giving its family name."""
    if name in SPLITTERS:
        return SPLITTERS[name]
    module, _, function = name.partition(":")
    one = getattr(importlib.import_module(module), function)
    return lambda displays: [one(d) for d in displays]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument(
        "--splitter",
        default="nameparser",
        help="nameparser, credit-matrix, or module:function giving a family-name string",
    )
    parser.add_argument("--set", choices=["shared", "openalex"], default="shared", dest="cases")
    args = parser.parse_args()
    {"shared": score_shared, "openalex": score_openalex}[args.cases](splitter(args.splitter), args.splitter)


if __name__ == "__main__":
    main()
