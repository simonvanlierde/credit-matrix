import json
from importlib.resources import files
from pathlib import Path

import pytest

from census.statement import Author, parse_statement, resolve_initials

CORPUS = json.loads((Path(__file__).parents[2] / "conformance/names/people-v3.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("particle", CORPUS["name_parts"]["particles"])
@pytest.mark.parametrize("case", [str.lower, str.upper, str.title])
def test_shared_particles_do_not_require_an_initial(particle, case):
    authors = [Author("Anna", f"{case(particle)} Bell")]
    assert resolve_initials("AB", authors) == 0
    assert parse_statement("AB: software.", authors).assignments == {(0, "software")}


def test_shared_particle_apostrophes():
    for apostrophe in ["'", "’", "ʼ"]:
        assert resolve_initials("AB", [Author("Anna", f"Van{apostrophe}t Bell")]) == 0


def test_packaged_name_parts_match_the_shared_corpus():
    assert json.loads(files("census").joinpath("name-parts.json").read_text(encoding="utf-8")) == CORPUS["name_parts"]
