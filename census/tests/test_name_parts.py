import json
import time
from importlib.resources import files
from pathlib import Path

import pytest

from census.statement import Author, parse_statement, resolve_initials

CORPUS = json.loads((Path(__file__).parents[2] / "conformance/names/people-v4.json").read_text(encoding="utf-8"))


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
    packaged = json.loads(files("census").joinpath("name-parts.json").read_text(encoding="utf-8"))
    assert packaged == {key: CORPUS["name_parts"][key] for key in ("particles", "suffixes")}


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


@pytest.mark.parametrize("given", ["Anna", "Anna Beth Claire Dana Eva Fran Gia"])
@pytest.mark.parametrize("separator", ["", " "])
def test_long_dotted_initials_do_not_match_a_truncated_prefix(given, separator):
    start = time.perf_counter()
    count = 59_000 if not separator else 39_000
    parsed = parse_statement(("A." + separator) * count + ": software.", [Author(given, "Bell")])
    assert parsed.assignments == set()
    if not separator:
        assert parsed.unresolved == []
    assert time.perf_counter() - start < 2


@pytest.mark.parametrize(
    "text, expected",
    [
        ("Writing - original draft: A.B.and C.D.", {(0, "writing-original-draft"), (1, "writing-original-draft")}),
        ("A.B.contributed to writing - original draft.", {(0, "writing-original-draft")}),
        ("A.B.Provided software.", {(0, "software")}),
        ("A.B.PROVIDED software.", {(0, "software")}),
        ("A.B.Software; C.D.Validation.", {(0, "software"), (1, "validation")}),
    ],
)
def test_a_dot_before_prose_does_not_hide_the_preceding_initials(text, expected):
    assert parse_statement(text, [Author("Anna", "Bell"), Author("Carl", "Dunn")]).assignments == expected


@pytest.mark.parametrize("given", ["Anna Beth Claire Dana Eva Fran Gia", "Abcdefg"])
def test_long_initials_use_the_roster_bound_in_scanning_and_clause_joins(given):
    authors = [Author(given, "Hall"), Author("Quinn", "Reed")]
    parsed = parse_statement("Formal analysis, methodology. A.B.C.D.E.F.G.H.; Validation, Q.R.", authors)
    assert parsed.assignments == {(0, "formal-analysis"), (0, "methodology"), (1, "validation")}
    assert parse_statement("Software: Q.R. A.B.C.D.E.F.G.H.", authors).assignments == {(0, "software"), (1, "software")}


@pytest.mark.parametrize("verb", ["Provided", "PROVIDED", "PROViDED"])
def test_long_roster_names_do_not_turn_compressed_prose_into_initials(verb):
    authors = [Author("Anna Beth Claire Dana Eva Fran Gia", "Hall"), Author("Quinn", "Reed")]
    assert parse_statement(f"Q.R.{verb} software.", authors).assignments == {(1, "software")}


@pytest.mark.parametrize(
    "text", ["Software: CADD - ATT.", "Software: A.T.T. X.X.X.X.X.X.X.", "Software: X.X.X.X.X.X.X. A.T.T."]
)
def test_unknown_wide_tokens_keep_complete_known_fragments(text):
    authors = [Author("Anna Beth Claire Dana Eva Fran Gia", "Hall"), Author("Anna Tess", "Trent")]
    parsed = parse_statement(text, authors)
    assert parsed.assignments == {(1, "software")}
    assert parsed.unresolved


def test_ambiguous_wide_initials_do_not_fall_back_to_other_authors():
    authors = [
        Author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
        Author("Anne Bea Clara Dora Eve Fay Gwen", "Holt"),
        Author("Anna Beth Claire Dana Eva", "Fran"),
        Author("Gia", "Hall"),
    ]
    assert parse_statement("Software: A. B. C. D. E. F. G. H.", authors).assignments == set()


def test_fallback_keeps_the_bracket_name_at_its_original_offset():
    authors = [
        Author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
        Author("Anna Tess", "Trent"),
        Author("Alice Tara", "Troup"),
    ]
    parsed = parse_statement("Earlier work. Software: CADD - A.T.T. (Anna Tess Trent).", authors)
    assert parsed.assignments == {(1, "software")}
    assert parsed.unresolved == ["CADD"]


def test_fallback_preserves_an_ambiguous_complete_fragment_once():
    authors = [
        Author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
        Author("Anna Tess", "Trent"),
        Author("Alice Tara", "Troup"),
    ]
    parsed = parse_statement("Software: CADD - A.T.T.", authors)
    assert parsed.assignments == set()
    assert parsed.unresolved == ["CADD", "A.T.T."]


def test_fallback_keeps_astral_uppercase_initials():
    authors = [Author("𐐀 Thomas", "Tate"), Author("Tara", "Tate")]
    assert parse_statement("Software: CADD - 𐐀TT", authors).assignments == {(0, "software")}


def test_fallback_does_not_cut_a_hyphenated_initial_or_break_the_following_list():
    authors = [
        Author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
        Author("Jamie J.", "Bernard"),
        Author("Victoria L.", "Bae-Jump"),
        Author("Jose M.", "Teixeira"),
        Author("Ronald L.", "Chandler"),
    ]
    parsed = parse_statement("Writing - review and editing: J.J.B. V.L.B.-J., J.M.T. and R.L.C.", authors)
    assert parsed.assignments == {(i, "writing-review-editing") for i in range(1, 5)}
    assert parsed.unresolved == []


def test_undotted_hyphen_tokens_keep_their_existing_compact_bound():
    authors = [
        Author("Anna Beth Claire Dana Eva Fran Gia", "Hall"),
        Author("Ella Olive", "Arden"),
        Author("Sarah Elsa", "Lane"),
        Author("Grace", "Green"),
    ]
    parsed = parse_statement("EOA-SEL-GG: software.", authors)
    assert parsed.assignments == {(3, "software")}
    assert parsed.unresolved == ["EOA - SEL"]


def test_prose_and_separates_drafters_from_an_author_first_review_list():
    authors = [
        Author("Anna Tess", "Ellis"),
        Author("Alice Mae", "Cole"),
        Author("Sara Yara", "Lane"),
        Author("Zoe", "Mae Stone"),
        Author("Zara Anne", "May Dale"),
        Author("Hana", "Anne Hall"),
    ]
    text = "A.T.E., A.M.C. and S.Y.L drafted the manuscript and Z.M.S., Z.A.M.D. H.A.H. contributed to reviewing and editing."
    assert parse_statement(text, authors).assignments == {(i, "writing-review-editing") for i in (3, 4, 5)}


@pytest.mark.parametrize(
    "text, expected",
    [
        (
            "Formal analysis, A.B., C.D. E.F. wrote software.",
            {(0, "formal-analysis"), (1, "formal-analysis"), (2, "software")},
        ),
        ("Formal analysis, A.B. E.F. is the guarantor.", {(0, "formal-analysis")}),
        ("A.B., C.D. and E.F. contributed to software.", {(i, "software") for i in range(3)}),
        ("A.B. worked with C.D. and E.F. on conceptualization.", {(i, "conceptualization") for i in (1, 2)}),
        ("Bell, Anna. C.D. wrote software.", {(1, "software")}),
    ],
)
def test_author_list_boundaries_preserve_statement_layouts(text, expected):
    assert (
        parse_statement(text, [Author("Anna", "Bell"), Author("Carl", "Dunn"), Author("Eva", "Fox")]).assignments
        == expected
    )


def test_ambiguous_whole_initials_are_not_guessed_as_a_dotted_list():
    authors = [
        Author("Anna Belle Clara Dora Emma Fiona Grace", "Hall"),
        Author("Anna Belle Clara Dora Emma Fiona Grace", "Hope"),
        Author("Anna Belle Clara", "Dora"),
        Author("Emma Fiona Grace", "Hall"),
    ]
    parsed = parse_statement("Software: A.B.C.D. E.F.G.H.", authors)
    assert parsed.assignments == set()
    assert parsed.unresolved == ["A.B.C.D. E.F.G.H."]


def test_a_long_comma_list_keeps_the_final_initials_with_its_shared_verb():
    start = time.perf_counter()
    authors = [Author("Anna", "Bell"), Author("Carl", "Dunn"), Author("Eva", "Fox")]
    parsed = parse_statement("A.B., " * 15_000 + "C.D. E.F. contributed to software.", authors)
    assert parsed.assignments == {(i, "software") for i in range(3)}
    assert time.perf_counter() - start < 2


@pytest.mark.parametrize(
    "collective",
    ["all authors", "all other authors", "all remaining authors", "remaining authors", "the remaining authors"],
)
def test_inline_uncredited_collectives_keep_their_existing_scope(collective):
    authors = [Author("Anna", "Bell"), Author("Carl", "Dunn")]
    assert parse_statement(f"A.B. worked on it and {collective}: validation.", authors).assignments == {
        (0, "validation"),
        (1, "validation"),
    }


@pytest.mark.parametrize(
    "annotation", ["(equal contribution)", "(deceased)", "[equal contribution]", "†", "(corresponding author)"]
)
def test_author_metadata_is_not_a_prose_clause(annotation):
    authors = [Author("Anna", "Bell"), Author("Carl", "Dunn")]
    assert parse_statement(f"A.B. {annotation} and C.D.: software.", authors).assignments == {
        (0, "software"),
        (1, "software"),
    }


@pytest.mark.parametrize(
    "role, slug", [("Writing - review and editing", "writing-review-editing"), ("Supervision", "supervision")]
)
def test_a_bom_inside_an_initials_list_is_not_predicate_prose(role, slug):
    authors = [Author("Anna", "Bell"), Author("Nora", "Al-Ansari"), Author("Dana", "Evans")]
    parsed = parse_statement(f"{role}: A.B., N.A.-A.\ufeff and D.E.;", authors)
    assert parsed.assignments == {(i, slug) for i in range(3)}
