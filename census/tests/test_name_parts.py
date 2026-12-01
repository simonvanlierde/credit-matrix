import json
import time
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


def test_lowercase_surname_does_not_add_a_loose_given_name_match():
    authors = [Author("Mira amber collective", "group"), Author("Mary", "Álvarez-Gallego")]
    assert resolve_initials("MAG", authors) == 1


def test_adjacent_dotted_names_do_not_truncate_the_second_name():
    authors = [Author("Quinn Peter", "Reed"), Author("Anna-Beth C.", "Le")]
    parsed = parse_statement("Formal analysis: Q.P.R. A.B.C.L.", authors)
    assert parsed.assignments == {(0, "formal-analysis"), (1, "formal-analysis")}
    assert parsed.unresolved == []


def test_long_dotted_initials_do_not_match_a_truncated_prefix():
    start = time.perf_counter()
    parsed = parse_statement("A." * 59_000 + ": software.", [Author("Anna", "Bell")])
    assert parsed.assignments == set()
    assert parsed.unresolved == []
    assert time.perf_counter() - start < 2
