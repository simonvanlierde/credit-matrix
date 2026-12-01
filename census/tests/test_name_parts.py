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


@pytest.mark.parametrize("particle", CORPUS["name_parts"]["particles"])
@pytest.mark.parametrize("case", [str.lower, str.upper, str.title])
def test_shared_particles_can_supply_the_surname_initial(particle, case):
    authors = [Author("Anna", f"{case(particle)} Bell")]
    token = "A" + particle[0].upper()
    assert resolve_initials(token, authors) == 0
    assert parse_statement(f"{token}: software.", authors).assignments == {(0, "software")}


@pytest.mark.parametrize("particle", CORPUS["name_parts"]["particles"])
@pytest.mark.parametrize("case", [str.lower, str.upper, str.title])
def test_shared_particles_can_supply_an_initial_in_the_full_surname(particle, case):
    authors = [Author("Anna", f"{case(particle)} bell")]
    token = "A" + particle[0].upper() + "B"
    assert resolve_initials(token, authors) == 0
    assert parse_statement(f"{token}: software.", authors).assignments == {(0, "software")}


@pytest.mark.parametrize("particle", [*CORPUS["name_parts"]["particles"], "bell"])
@pytest.mark.parametrize("case", [str.lower, str.upper, str.title])
def test_a_surname_never_disappears_when_every_word_is_a_particle(particle, case):
    authors = [Author("Anna", case(particle))]
    assert resolve_initials("A", authors) is None
    assert parse_statement("A: software.", authors).assignments == set()
    assert resolve_initials("A" + particle[0].upper(), authors) == 0


def test_given_only_names_still_resolve_their_initials():
    assert resolve_initials("A", [Author("Anna", "")]) == 0
