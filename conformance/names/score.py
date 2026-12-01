# /// script
# requires-python = ">=3.12"
# dependencies = ["nameparser==3.2.0"]
# ///
"""Score an outside name splitter on pasted names: the family names it gets right, and the ones it misses.

    uv run --script conformance/names/score.py

This paste-only score joins publisher-supplied parts before splitting. It measures the splitter,
not structured imports, which keep those parts. It reads the same rows as
src/core/__tests__/shared-names.test.ts: the display splits not marked ambiguous,
and the random draw of real names, which fetch_real_names.py puts in .cache/ first. A family
name includes its particles, as in that test.
"""

import json
import sys
from pathlib import Path

import nameparser

HERE = Path(__file__).parent


def cases() -> list[tuple[str, str, str]]:
    """(id, display string, expected family name with particles)."""
    people = json.loads((HERE / "people-v3.json").read_text(encoding="utf-8"))
    real = json.loads((HERE / ".cache/real-names-v2.json").read_text(encoding="utf-8"))
    rows = [
        (s["display"], s["display"], " ".join(filter(None, [s["csl"].get(k) for k in PARTS])))
        for s in people["display_splits"]
        if not s.get("ambiguous")
    ]
    rows += [
        (n["id"], f"{n['given']} {n['family']}", n["family"])
        for n in real["names"]
        if n["sample"] == "random" and n["given"]
    ]
    return rows


PARTS = ["dropping-particle", "non-dropping-particle", "family"]
SPLITTERS = {"nameparser": lambda display: nameparser.parse(display).family}


def main(name: str = "nameparser") -> None:
    split = SPLITTERS[name]
    rows = cases()
    missed = [(i, d, want, got) for i, d, want in rows if (got := split(d)) != want]
    print(f"{name} (paste-only): {len(rows) - len(missed)} of {len(rows)} family names right")
    for i, display, want, got in missed:
        print(f"  {i}: {display!r} gives {got!r}, not {want!r}")


if __name__ == "__main__":
    main(*sys.argv[1:])
