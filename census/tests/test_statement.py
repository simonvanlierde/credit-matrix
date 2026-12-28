import random
import re
import time

import pytest

from census.roles import ROLE_PATTERNS, clean, find_roles, names_credit, slug_from_url
from census.statement import _U, Author, _opens_with_name, parse_statement, resolve_initials

AUTHORS = [
    Author("Anna", "Peters"),
    Author("Nils", "Zandvoort"),
    Author("Li-Jun", "Zhao"),
    Author("Qinming", "Li"),
    Author("Yibo", "Lu"),
    Author("Yang", "Lin"),
]


def roles_of(parsed, i):
    return {slug for j, slug in parsed.assignments if j == i}


def test_role_wording_variants():
    text = clean("Writing—Original Draft Preparation, writing - review & editing, Conceptualisation")
    assert [slug for _, _, slug in find_roles(text)] == [
        "writing-original-draft",
        "writing-review-editing",
        "conceptualization",
    ]


def test_slug_from_url_accepts_http_and_rejects_unknown():
    assert slug_from_url("http://credit.niso.org/contributor-roles/data-curation/") == "data-curation"
    assert slug_from_url("https://credit.niso.org/contributor-roles/made-up/") is None
    assert len(ROLE_PATTERNS) == 14


def test_author_first_with_initials():
    parsed = parse_statement("AP: conceptualization, methodology; NZ, L.-J.Z.: writing – original draft.", AUTHORS)
    assert roles_of(parsed, 0) == {"conceptualization", "methodology"}
    assert roles_of(parsed, 1) == roles_of(parsed, 2) == {"writing-original-draft"}


def test_role_first_ignores_closing_approval_sentence():
    text = (
        "Conceptualization, A.P. and N.Z.; Methodology, A.P.; Supervision, N.Z. "
        "All authors have read and agreed to the published version of the manuscript."
    )
    parsed = parse_statement(text, AUTHORS)
    assert roles_of(parsed, 0) == {"conceptualization", "methodology"}
    assert roles_of(parsed, 1) == {"conceptualization", "supervision"}
    assert not roles_of(parsed, 2)


def test_full_names_and_all_authors():
    parsed = parse_statement(
        "Anna Peters: Software. Nils Zandvoort: Validation. All authors: Writing – review & editing.", AUTHORS
    )
    assert roles_of(parsed, 0) == {"software", "writing-review-editing"}
    assert roles_of(parsed, 5) == {"writing-review-editing"}


def test_initials_resolution():
    assert resolve_initials("AP", AUTHORS) == 0
    assert resolve_initials("L.J.Z.", AUTHORS) == 2
    assert resolve_initials("Q.M.L.", AUTHORS) == 3  # one-word given name
    assert resolve_initials("YiL", AUTHORS) == 4  # Frontiers adds letters to tell authors apart
    assert resolve_initials("YL", AUTHORS) is None  # Yibo Lu and Yang Lin
    assert resolve_initials("XX", AUTHORS) is None


def test_ambiguous_initials_are_reported_not_guessed():
    parsed = parse_statement("YL: software; AP: validation.", AUTHORS)
    assert parsed.unresolved == ["YL"]
    assert parsed.assignments == {(0, "validation")}


def test_prose_yields_nothing():
    parsed = parse_statement("A.P. conceived the study and N.Z. wrote the paper.", AUTHORS)
    assert parsed.assignments == set()


def test_writing_wordings():
    # Without a dash, "writing, review, and editing" includes the original draft, unless someone else drafted.
    parsed = parse_statement("AP: writing, review, and editing; NZ: conceptualization.", AUTHORS)
    assert roles_of(parsed, 0) == {"writing-original-draft", "writing-review-editing"}
    parsed = parse_statement("AP: writing - original draft; NZ: Writing Review Editing.", AUTHORS)
    assert roles_of(parsed, 1) == {"writing-review-editing"}
    parsed = parse_statement("AP: conceptualization; NZ: writing: review and editing.", AUTHORS)
    assert roles_of(parsed, 1) == {"writing-review-editing"}
    # Bare "writing" is a role label only beside CRediT wording, and never in prose.
    parsed = parse_statement("Conceptualization, A.P.; writing, N.Z.", AUTHORS)
    assert roles_of(parsed, 1) == {"writing-original-draft"}
    assert not parse_statement("A.P. and N.Z.: study design, data collection, writing.", AUTHORS).assignments
    parsed = parse_statement("Conceptualization, A.P.; N.Z. did the analysis and writing.", AUTHORS)
    assert roles_of(parsed, 1) == set()
    # Beside an explicit original draft, bare "writing" is the review and editing.
    for text in (
        "Writing - original draft, A.P.; writing, N.Z.",
        "A.P.: writing - original draft. N.Z.: conceptualization, writing.",
        "Writing - original draft, X.Y.; writing, N.Z.",
    ):
        assert roles_of(parse_statement(text, AUTHORS), 1) - {"conceptualization"} == {"writing-review-editing"}, text


def test_semicolon_and_continues_a_name_list():
    parsed = parse_statement("Conceptualization, A.P.; and N.Z.; methodology, A.P.", AUTHORS)
    assert roles_of(parsed, 1) == {"conceptualization"}
    parsed = parse_statement("Conceptualization, A.P.; and N.Z. wrote the methodology.", AUTHORS)
    assert roles_of(parsed, 1) == {"methodology"}
    parsed = parse_statement("A.P., conceptualization; and N.Z., software.", AUTHORS)
    assert roles_of(parsed, 1) == {"software"}
    for text in ("Conceptualization, A.P.; and N.Z., software.", "Conceptualization, A.P.; N.Z.: software."):
        assert roles_of(parse_statement(text, AUTHORS), 1) == {"software"}
    assert roles_of(parse_statement("Conceptualization, A.P.;and N.Z.", AUTHORS), 1) == {"conceptualization"}
    assert parse_statement("A.P.: software, writing.", AUTHORS).assignments == {(0, "software")}
    parsed = parse_statement("AP: writing - review & editing; NZ: conceptualization, writing of the text.", AUTHORS)
    assert roles_of(parsed, 0) == {"writing-review-editing"}
    parsed = parse_statement("Conceptualization, A.P.; and later N.Z.", AUTHORS)
    assert parsed.assignments == {(0, "conceptualization")}
    parsed = parse_statement("Conceptualization, A.P.; and N.Z.:software.", AUTHORS)
    assert parsed.assignments == {(0, "conceptualization"), (1, "software")}
    parsed = parse_statement("Conceptualization, A.P.; and N.Z.:Methodology, K.I.", AUTHORS)
    assert parsed.assignments == {(0, "conceptualization"), (1, "methodology")}
    text = "Conceptualization, A.P.; and N.Z. All authors have read the manuscript. All authors certify it."
    assert parse_statement(text, AUTHORS).assignments == {(0, "conceptualization"), (1, "conceptualization")}
    # In a role-first statement, a dotted name ends the list before a role label or an "All authors" sentence,
    # not before a bare role ("and N.Z. Methodology.") or more names.
    parsed = parse_statement("Conceptualization, A.P.; and N.Z. Methodology, A.P.", AUTHORS)
    assert parsed.assignments == {(0, "conceptualization"), (1, "conceptualization"), (0, "methodology")}
    parsed = parse_statement("Conceptualization, A.P.; and N.Z. Methodology, K.I.", AUTHORS)
    assert parsed.assignments == {(0, "conceptualization"), (1, "conceptualization")}
    for text in (
        "Conceptualization, A.P.; and N.Z. methodology, L.-J.Z.",
        "Conceptualization, A.P.; and N.Z. All authors",
    ):
        assert (1, "conceptualization") in parse_statement(text, AUTHORS).assignments, text
    parsed = parse_statement("Conceptualization, A.P.; and N.Z. Methodology.", AUTHORS)
    assert parsed.assignments == {(0, "conceptualization"), (1, "methodology")}
    parsed = parse_statement("Conceptualization, A.P.; and N.Z. L.-J.Z. and Q.L. gave advice.", AUTHORS)
    assert parsed.assignments == {(0, "conceptualization")}
    # Roles with no name before the full stop are the last author's own, in any statement.
    for text, pairs in [
        (
            "Conceptualization, A.P.; and N.Z. Methodology, Software.",
            {(0, "conceptualization"), (1, "methodology"), (1, "software")},
        ),
        (
            "Conceptualization, A.P.; and N.Z. Methodology: Software.",
            {(0, "conceptualization"), (1, "methodology"), (1, "software")},
        ),
        (
            "Conceptualization, A.P.; and N.Z. Writing – original draft, Writing – review & editing.",
            {(0, "conceptualization"), (1, "writing-original-draft"), (1, "writing-review-editing")},
        ),
        (
            "Conceptualization, A.P.; Supervision, Q.L.; and N.Z. Methodology, Software.",
            {(0, "conceptualization"), (3, "supervision"), (1, "methodology"), (1, "software")},
        ),
        (
            "Conceptualization, A.P.; and N.Z. Methodology, Software, Q.L.",
            {(0, "conceptualization"), (1, "conceptualization"), (3, "methodology"), (3, "software")},
        ),
    ]:
        assert parse_statement(text, AUTHORS).assignments == pairs, text
    # Only dotted initials end the list there, only at roles that start right after them, and only before a
    # full stop: as in main, these read the old way.
    for text, pairs in [
        (
            "Conceptualization, A.P.; and N.Z. Methodology, Software. Q.L. wrote it.",
            {(0, "conceptualization"), (1, "methodology"), (1, "software")},
        ),
        ("Conceptualization, A.P.; and N.Z. Lab methodology, Q.L.", {(3, "methodology"), (0, "conceptualization")}),
        ("A.P. Conceptualization; and N.Z. All authors read it.", {(1, "conceptualization")}),
        ("Conceptualization, A.P.; and NZ Methodology, Q.L.", {(0, "conceptualization"), (1, "methodology")}),
        ("A.P. Conceptualization; and N.Z. Methodology, Q.L.", {(3, "methodology"), (0, "conceptualization")}),
        ("Conceptualization, A.P.; and N.Z. Q.L. Methodology, L.-J.Z.", {(0, "conceptualization"), (2, "methodology")}),
    ]:
        assert parse_statement(text, AUTHORS).assignments == pairs, text
    # In an author-first statement, it opens the next clause.
    parsed = parse_statement("A.P. Conceptualization; and N.Z. Methodology, Software.", AUTHORS)
    assert parsed.assignments == {(0, "conceptualization"), (1, "methodology"), (1, "software")}


def test_all_authors_contributing_is_an_assignment():
    text = "All authors contributed to the investigation and conceptualization. All authors read and approved the manuscript."
    parsed = parse_statement(text, AUTHORS[:2])
    assert parsed.assignments == {(i, r) for i in (0, 1) for r in ("investigation", "conceptualization")}


THREE = [Author("Ann", "Bell"), Author("Carl", "Dunn"), Author("Eva", "Fox")]


def test_a_clause_without_credit_wording_does_not_shift_the_rest():
    parsed = parse_statement("AB: conceptualization. CD: drew the figures. EF: software.", THREE)
    assert parsed.assignments == {(0, "conceptualization"), (2, "software")}


def test_role_first_clauses_ended_by_full_stops():
    parsed = parse_statement("Conceptualization, A.B. Methodology, C.D. and E.F.", THREE)
    assert parsed.assignments == {(0, "conceptualization"), (1, "methodology"), (2, "methodology")}


def test_role_first_clauses_closed_by_initials():
    parsed = parse_statement("Investigation, methodology. A.B.; supervision. C.D.; software. E.F.", THREE)
    assert parsed.assignments == {(0, "investigation"), (0, "methodology"), (1, "supervision"), (2, "software")}
    assert parse_statement("A.B.: software; investigation. C.D. supervised the work.", THREE).assignments == {
        (0, "software"),
        (0, "investigation"),
    }


def test_a_clause_of_roles_alone_goes_to_the_people_before_it():
    parsed = parse_statement("A.B.: conceptualization; methodology. C.D.: software.", THREE)
    assert parsed.assignments == {(0, "conceptualization"), (0, "methodology"), (1, "software")}


def test_initials_stop_at_a_sentence_end():
    parsed = parse_statement("Supervision: EF. AB is the guarantor.", THREE)
    assert parsed.assignments == {(2, "supervision")}


def test_vancouver_surname_and_initials():
    authors = [Author("Ki Chang", "Nam"), Author("Dong Gyun", "Yim")]
    parsed = parse_statement("Conceptualization: Nam KC. Data curation: Yim DG.", authors)
    assert parsed.assignments == {(0, "conceptualization"), (1, "data-curation")}


def test_non_ascii_initials():
    authors = [Author("Hana", "Šigutová"), Author("Filip", "Harabiš")]
    parsed = parse_statement("Software: H.Š. and F.H.", authors)
    assert parsed.assignments == {(0, "software"), (1, "software")}


def test_given_name_first_wins_over_surname_first():
    authors = [Author("Hao", "Leng"), Author("Liang", "Hong")]
    assert resolve_initials("L.H.", authors) == 1


def test_particles_inside_initials():
    authors = [Author("Fernanda", "da Silva Nunes"), Author("João Antonio", "dos Santos-Silva")]
    parsed = parse_statement("Methodology, F.d.S.N. and J.A.d.S.-S.", authors)
    assert parsed.assignments == {(0, "methodology"), (1, "methodology")}


def test_initials_before_surname():
    authors = [Author("Brendan James", "Houston"), Author("Duc", "Merriner")]
    parsed = parse_statement("BJ Houston: data curation. D. Merriner: software.", authors)
    assert parsed.assignments == {(0, "data-curation"), (1, "software")}


def test_initials_first_name_is_not_read_inside_hyphenated_initials():
    authors = [Author("Xiao-Ming", "Li"), Author("Ming", "Li")]
    parsed = parse_statement("X.-M. Li: software; M. Li: validation.", authors)
    assert parsed.assignments == {(0, "software"), (1, "validation")}
    parsed = parse_statement("X.M. Li: software; M. Li: validation.", [Author("Xiao Ming", "Li"), Author("Ming", "Li")])
    assert parsed.assignments == {(0, "software"), (1, "validation")}


@pytest.mark.parametrize(
    ("authors", "text", "unresolved"),
    [
        ([Author("Hong", "Wang"), Author("Wei", "Zhang"), Author("Hao", "Wang")], "H Wang: software", ["H Wang"]),
        (
            [Author("Li", "Wang"), Author("Wang", "Li")],
            "Li Wang: software. Wang Li: validation.",
            ["Li Wang", "Wang Li"],
        ),
    ],
)
def test_a_name_two_authors_share_stays_unresolved(authors, text, unresolved):
    parsed = parse_statement(text, authors)
    assert parsed.assignments == set()
    assert parsed.unresolved == unresolved


def test_surname_comma_initials():
    parsed = parse_statement("A.B.: software; Dunn, C: writing - review and editing", THREE)
    assert parsed.assignments == {(0, "software"), (1, "writing-review-editing")}
    parsed = parse_statement("Software: Bell, Ann, Fox, E.", THREE)
    assert parsed.assignments == {(0, "software"), (2, "software")}


@pytest.mark.parametrize(
    ("text", "pairs"),
    [
        (
            "A.B. wrote the original draft. C.D. and E.F. reviewed and edited the manuscript.",
            {(0, "writing-original-draft"), (1, "writing-review-editing"), (2, "writing-review-editing")},
        ),
        (
            "The original draft was written by A.B. and reviewed and edited by C.D.",
            {(0, "writing-original-draft"), (1, "writing-review-editing")},
        ),
    ],
)
def test_reviewed_and_edited_is_review_and_editing(text, pairs):
    assert parse_statement(text, THREE).assignments == pairs


def test_unknown_name_does_not_inherit_the_previous_authors_roles():
    parsed = parse_statement("A.B.: software; Dunne, C: writing - review and editing", THREE)
    assert parsed.assignments == {(0, "software")}


def test_surname_comma_given_does_not_split_a_list_of_names():
    authors = [Author("Ajaya", "Sharma"), Author("Monica", "Sharma")]
    parsed = parse_statement("Data curation: Ajaya Sharma, Monica Sharma.", authors)
    assert parsed.assignments == {(0, "data-curation"), (1, "data-curation")}


def test_hyphenated_given_names():
    authors = [Author("Jun-Ho", "Kim"), Author("Wei-Jie", "Zhang")]
    parsed = parse_statement("J.-H. Kim: software. Zhang W.-J.: validation.", authors)
    assert parsed.assignments == {(0, "software"), (1, "validation")}
    parsed = parse_statement("Software: Kim J-H and W.-J. Zhang.", authors)
    assert parsed.assignments == {(0, "software"), (1, "software")}


def test_a_semicolon_inside_a_list_of_authors():
    authors = [
        Author("Tomás Andrés", "Ruiz-López"),
        Author("Carlos", "Ortiz-Pérez"),
        Author("José María", "García-Ruiz"),
    ]
    parsed = parse_statement("T.A.R.-L., C.O.-P.; J.M.G.-R.: software. T.A.R.-L.: validation.", authors)
    assert parsed.assignments == {(0, "software"), (1, "software"), (2, "software"), (0, "validation")}
    # A clause that names a role keeps its semicolon.
    parsed = parse_statement("Validation: T.A.R.-L.; C.O.-P.: software.", authors)
    assert parsed.assignments == {(0, "validation"), (1, "software")}


def test_vietnamese_initials_without_diacritics():
    authors = [Author("Ngọc Ánh", "Nguyễn"), Author("Văn Đức", "Trần"), Author("Nam", "Nguyen")]
    parsed = parse_statement("N.N.A.: software; TVD: validation; NN: investigation.", authors)
    assert parsed.assignments == {(0, "software"), (1, "validation"), (2, "investigation")}
    assert resolve_initials("D.D.", [Author("Đức", "Đặng")]) == 0
    assert resolve_initials("A.A.-A.", [Author("Ana", "Hernández-Martín"), Author("Ángel", "Arias-Arias")]) == 1


def test_initials_with_diacritics_match_as_written_first():
    # Folded, "ŞY" would fit the second author as well.
    parsed = parse_statement(
        "ŞY contributed to conceptualization, data curation, formal analysis, investigation, methodology, "
        "writing – original draft.SDY contributed to funding acquisition, supervision, writing – review & editing.",
        [Author("Şilan", "Yavuz"), Author("Sema", "Yılmaz")],
    )
    assert roles_of(parsed, 0) >= {"conceptualization", "data-curation", "methodology", "writing-original-draft"}
    assert not roles_of(parsed, 1)


def _split(*names):
    return [Author(*name.rsplit(" ", 1)) for name in names]


def test_a_semicolon_after_a_sentence_still_ends_the_clause():
    authors = _split(
        *("Preeti Singh", "Bandana Pahi", "Krishna T Sundaram", "Niranjani Gnanapragasam", "Sonali Vijay Habde"),
        *("Nandigam Vinay Kumar", "Namrata Devidas Patil", "Pronob J Paul", "Rakesh Singh Kushwah", "Sanjay P Singh"),
        *("Uma Maheshwar Singh", "Sanjay Kumar", "Arvind Kumar", "Ajay Kohli", "Vikas Kumar Singh"),
    )
    text = (
        "PS and VKS: conceptualization and supervision; Preeti S: formal analysis and writing original draft; "
        "Preeti S, BP, KTS, PS, and VKS: data interpretation; BP, NG, and KTS: bioinformatics work; "
        "PJP: data curation; RSK and SPS: phenotypic data generation; SVH, NDP, and NVK: NILs generation; "
        "UMS, SK, AK, and A. Kohli: review and editing."
    )
    parsed = parse_statement(text, authors)
    assert {i for i, slug in parsed.assignments if slug == "data-curation"} == {7}
    assert not {4, 5, 6} & {i for i, slug in parsed.assignments if slug == "writing-review-editing"}

    authors = _split(
        "Seungju Cha", "Minjeong Sohn", "Hyowon Yang", "Eric J. Yeh", "Ki-Hyun Baek", "Jeonghoon Ha", "Hyemin Ku"
    )
    text = (
        "SC, HY, EJY, HK was resposible for conception or design; SC, HK was responsible for acquisition, analysis, "
        "and interpretation of data; SC, HY was responsible for writing the original draft of this manuscript and "
        "SC, HY, EJY, HK were responsible for reviewing and revising the manuscript; SC, MS, HY, EJY, KHB, JH, HK "
        "read and approved the final manuscript."
    )
    assert parse_statement(text, authors).assignments == {(0, "writing-original-draft"), (2, "writing-original-draft")}

    text = (
        "S.A.D. and M.R. conceptualized the project; M.R. prepared the original draft and figures of the paper; "
        "S.A.D. revised the paper. All authors read and approved the final manuscript."
    )
    parsed = parse_statement(text, _split("Moritz Reese", "Sameer A. Dhayat"))
    assert parsed.assignments == {(0, "writing-original-draft")}


def test_full_names_do_not_close_a_clause_of_roles():
    text = (
        "Emmanuel Luciano, MD; conceptualization, methodology, writing original draft and final review and editing. "
        "Sarah Macek; conceptualization, methodology, writing original draft and final review and editing. "
        "Felipe Pacheco, MD; final review and editing. Wael Solh, MD; final review and editing."
    )
    parsed = parse_statement(text, _split("Emmanuel Luciano", "Sarah Macek", "Felipe Pacheco", "Wael Solh"))
    assert roles_of(parsed, 0) == {
        "conceptualization",
        "methodology",
        "writing-original-draft",
        "writing-review-editing",
    }
    assert roles_of(parsed, 2) == {"writing-review-editing"}
    parsed = parse_statement("Software, A.B.; visualization. CD; supervision. CD;", THREE)
    assert parsed.assignments == {(0, "software"), (1, "visualization"), (1, "supervision")}


def test_author_first_initials_before_a_semicolon_do_not_close_the_previous_roles():
    text = (
        "DP; performed the experiments, wrote the original draft, and participated in the data analysis. PP; conceived "
        "the idea, supervised the project, and reviewed and edited the manuscript. All authors read and approved the "
        "final manuscript."
    )
    assert parse_statement(text, _split("Duc-Vinh Pham", "Pil-Hoon Park")).assignments == {
        (0, "writing-original-draft"),
        (1, "writing-review-editing"),
    }
    text = (
        "S.C.; experimental design, investigation, formal analysis, prepared all figures, and drafted the original "
        "manuscript. T.S.; experimental design and methodology. C.N.; experimental design, methodology, and "
        "supervision. N.C.; conceptualization, experimental design, supervision, validation, data interpretation, "
        "critical review, prepared all figures, and final manuscript editing."
    )
    authors = _split("Sirinun Chaipunko", "Tichaporn Sookkua", "Chutikorn Nopparat", "Nuanchan Chutabhakdikul")
    parsed = parse_statement(text, authors)
    assert roles_of(parsed, 0) == {"investigation", "formal-analysis"}
    assert roles_of(parsed, 1) == {"methodology"}
    assert roles_of(parsed, 2) == {"methodology", "supervision"}


def test_initials_in_a_sentence_do_not_close_a_clause_of_roles():
    text = (
        "All authors (S.-J.P., A.S. and H.-J.L.) were involved in the conceptualisation, writing—original draft, "
        "review, and editing of the manuscript. All authors critically reviewed the manuscript. Funding was acquired "
        "by H.-J.L. All authors have read and agreed to the published version of the manuscript."
    )
    parsed = parse_statement(text, _split("Seon-Joo Park", "Anshul Sharma", "Hae-Jeung Lee"))
    roles = ("conceptualization", "writing-original-draft", "writing-review-editing")
    assert parsed.assignments == {(i, r) for i in range(3) for r in roles}

    text = (
        "Mr T.M.N. did the data collection and analysis and both authors did the conceptualisation and writing of the "
        "article. Prof. J.A.C.M. supervised Mr T.M.N."
    )
    parsed = parse_statement(text, _split("Thabani M. Noncungu", "Jennifer A. Chipps"))
    assert parsed.assignments == {(0, "conceptualization")}


@pytest.mark.parametrize(
    ("token", "author"),
    [
        ("JvdB", Author("Jan", "van der Berg")),
        ("AdS", Author("Ana", "da Silva")),
        ("CL", Author("Chiara", "De Luca")),
        ("JG", Author("José", "García López")),
        ("ZL", Author("Li", "Zhao")),  # surname first
        ("L.Z.", Author("Li-Jun", "Zhao")),  # first given name only
    ],
)
def test_initials_tiers(token, author):
    assert resolve_initials(token, [Author("Ann", "Bell"), author]) == 1


def test_a_stricter_tier_wins_over_particles():
    assert resolve_initials("CL", [Author("Chiara", "De Luca"), Author("Carlo", "Lanza")]) == 1


def test_full_names_in_any_case():
    parsed = parse_statement("ISIK DEMIR: methodology. bo wu: software.", [Author("Isik", "Demir"), Author("Bo", "Wu")])
    assert parsed.assignments == {(0, "methodology"), (1, "software")}


@pytest.mark.parametrize(
    "text",
    [
        "Software, A.B. All authors read and approved the manuscript.",
        "A.B.: software. All authors have read and approved the final manuscript.",
    ],
)
def test_approval_sentence_is_dropped(text):
    assert parse_statement(text, THREE).assignments == {(0, "software")}


_WORDINGS = {
    "conceptualization": ["Conceptualization", "conceptualisation"],
    "data-curation": ["Data curation"],
    "formal-analysis": ["Formal analysis", "formal analyses"],
    "funding-acquisition": ["Funding acquisition"],
    "investigation": ["Investigation"],
    "methodology": ["Methodology"],
    "project-administration": ["Project administration"],
    "resources": ["Resources"],
    "software": ["Software"],
    "supervision": ["Supervision"],
    "validation": ["Validation"],
    "visualization": ["Visualization", "visualisation"],
    "writing-original-draft": ["Original draft", "original draft preparation", "Writing, original draft"]
    + [f"Writing{d}original draft" for d in ("‐", "–", "—", "−", "-", " - ")],
    "writing-review-editing": [
        "review and edit",
        "Reviewing and editing",
        "review & editing",
        "review, and editing",
        "revision and editing",
        "Writing, review, and editing",
        "Writing Review Editing",
        "Writing: review and editing",
    ]
    + [f"Writing{d}review and editing" for d in ("‐", "–", "—", "−", "-", " - ")],
}


def test_every_role_has_wordings():
    assert set(_WORDINGS) == set(ROLE_PATTERNS)


@pytest.mark.parametrize(("slug", "wording"), [(s, w) for s, ws in _WORDINGS.items() for w in ws])
def test_role_wording(slug, wording):
    assert [s for _, _, s in find_roles(clean(f"AB: {wording}."))] == [slug]


@pytest.mark.parametrize(("slug", "wording"), [(s, ws[0]) for s, ws in _WORDINGS.items()])
def test_names_credit_only_for_distinctive_roles(slug, wording):
    common = {"investigation", "methodology", "resources", "software", "supervision", "validation"}
    assert names_credit(clean(wording)) is (slug not in common)


@pytest.mark.parametrize("text", [".", "x.", "hello world.", " . "])
def test_text_without_mentions_parses_to_nothing(text):
    parsed = parse_statement(text, AUTHORS)
    assert not parsed.assignments


def test_all_other_authors_leaves_out_the_authors_given_roles_before():
    parsed = parse_statement("A.B.: software. All other authors: validation.", THREE)
    assert parsed.assignments == {(0, "software"), (1, "validation"), (2, "validation")}
    # Heading a list item, it leaves out everyone the list named.
    parsed = parse_statement("A.B.: software. C.D.: methodology. All other authors: validation.", THREE)
    assert {i for i, s in parsed.assignments if s == "validation"} == {2}
    # After roles, only the authors just before it are left out.
    parsed = parse_statement("Software: A.B., C.D.; methodology: A.B.; validation: all other authors.", THREE)
    assert roles_of(parsed, 1) == {"software", "validation"}
    assert roles_of(parsed, 0) == {"software", "methodology"}
    # Beside named authors it is everyone.
    parsed = parse_statement("E.F.: software; A.B. and all the other authors: validation.", THREE)
    assert {i for i, s in parsed.assignments if s == "validation"} == {0, 1, 2}
    # Heading a list item, it leaves out authors named without roles too.
    parsed = parse_statement("A.B. and C.D. conceived the study. All other authors: validation.", THREE)
    assert parsed.assignments == {(2, "validation")}
    # After authors with no roles, no one is left out: the draft may be A.B.'s, so A.B. keeps it, and
    # C.D. and E.F. get it too, as before "all other authors" was read apart from "all authors".
    parsed = parse_statement("A.B. was the PI and all other authors wrote the original draft.", THREE)
    assert parsed.assignments == {(i, "writing-original-draft") for i in (0, 1, 2)}
    parsed = parse_statement("A.B.: software. All authors: validation.", THREE)
    assert parsed.assignments == {(0, "software"), (0, "validation"), (1, "validation"), (2, "validation")}


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        # Roles alone after it go to the same authors.
        ("A.B.: software. All other authors: validation; formal analysis.", {1, 2}),
        ("A.B.: software. All other authors: validation. Formal analysis.", {1, 2}),
        ("A.B., C.D.: software; all other authors: validation; formal analysis.", {2}),
        # A second one is set against the same authors as the first.
        ("Software: A.B.; validation: all other authors; formal analysis: all other authors.", {1, 2}),
        # After "all authors", there is no one else.
        ("All authors: software. All other authors: formal analysis.", set()),
    ],
)
def test_all_other_authors_stands_for_the_same_authors_later(text, expected):
    parsed = parse_statement(text, THREE)
    assert {i for i, s in parsed.assignments if s == "formal-analysis"} == expected


def test_all_other_authors_after_a_semicolon_in_a_list_of_authors():
    # The semicolon separates names, so Dunn is beside "all other authors" and everyone gets the role.
    parsed = parse_statement("Dunn, C.; All other authors: visualization.", THREE)
    assert parsed.assignments == {(i, "visualization") for i in (0, 1, 2)}
    parsed = parse_statement("A.B.: software; C.D.; all other authors: visualization.", THREE)
    assert {i for i, s in parsed.assignments if s == "visualization"} == {0, 1, 2}


@pytest.mark.parametrize(
    "text",
    [
        "A.B.: software. The remaining authors: validation.",
        "A.B.: software. All remaining authors: validation.",
        "Software: A.B.; validation: all the remaining authors.",
        "A.B.: software. Remaining authors: validation.",
    ],
)
def test_the_remaining_authors_reads_as_all_other_authors(text):
    parsed = parse_statement(text, THREE)
    assert parsed.assignments == {(0, "software"), (1, "validation"), (2, "validation")}


def test_the_other_authors_is_not_read_as_a_mention():
    # Mostly prose: read as "all other authors", it would give A.B.'s role to everyone.
    parsed = parse_statement("Formal analysis: A.B., with feedback from the other authors.", THREE)
    assert parsed.assignments == {(0, "formal-analysis")}


def test_the_remaining_authors_in_prose_is_not_read_as_a_mention():
    # Only where it opens or heads a clause: here it would give A.B.'s role to everyone.
    parsed = parse_statement("Formal analysis: A.B., with input from the remaining authors.", THREE)
    assert parsed.assignments == {(0, "formal-analysis")}


@pytest.mark.parametrize(
    "text",
    [
        "A.B.: software. The remaining authors, C.D., contributed to review and editing.",
        "A.B.: software. Remaining authors (C.D.) contributed to review and editing.",
        "A.B.: software; all other authors (C.D.): review and editing.",
    ],
)
def test_names_right_after_all_other_authors_say_who_it_means(text):
    # Beside named authors it would be everyone; here the names list who it is, so E.F. gets nothing.
    parsed = parse_statement(text, THREE)
    assert parsed.assignments == {(0, "software"), (1, "writing-review-editing")}


def test_all_other_authors_including_named_authors_is_still_everyone():
    parsed = parse_statement("A.B.: software. All other authors, including C.D., contributed to validation.", THREE)
    assert {i for i, s in parsed.assignments if s == "validation"} == {0, 1, 2}


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        # Only names that resolve to an author say who it means: not an acronym, a degree or a group.
        ("A.B.: software. All other authors (UCL): validation.", {1, 2}),
        ("A.B.: software. All other authors, MD, PhD: validation.", {1, 2}),
        ("A.B.: software. All other authors, PhD students, contributed to validation.", {1, 2}),
        # The first mention decides: unresolved, so it is beside named authors and means everyone.
        ("A.B.: software. All other authors (XY and C.D.): validation.", {0, 1, 2}),
        ("A.B.: software. All other authors, all authors: validation.", {0, 1, 2}),
        # An exception, not a list of who it means.
        ("All other authors, A.B. excepted, did validation.", {0, 1, 2}),
        ("Software: A.B.; validation: all other authors, C.D. excluded.", {0, 1, 2}),
        # Names after the comma are who it means, also after other names and into a list item.
        ("A.B. and all other authors, C.D.: validation.", {0, 1}),
        ("A.B.: software; all other authors, C.D.: validation; E.F.: visualization.", {1}),
    ],
)
def test_all_other_authors_before_other_mentions(text, expected):
    parsed = parse_statement(text, THREE)
    assert {i for i, s in parsed.assignments if s == "validation"} == expected


@pytest.mark.parametrize(
    "text",
    [
        "A.B.: software. All other authors (i.e. C.D.): validation.",
        "A.B.: software. All other authors (authors 2-2: C.D.): validation.",
        "A.B.: software. All other authors, i.e. C.D., contributed to validation.",
    ],
)
def test_a_word_before_the_names_after_all_other_authors_still_lists_who_it_means(text):
    parsed = parse_statement(text, THREE)
    assert {i for i, s in parsed.assignments if s == "validation"} == {1}


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        # Lower-case words between the initials and the role: the same clause.
        (
            "A.B.: software. E.F. contributed to the writing of the original draft.",
            {(0, "software"), (2, "writing-original-draft")},
        ),
        # A role right after, or a capital after the dot: a new clause.
        ("A.B. Methodology. E.F. Software.", {(0, "methodology"), (2, "software")}),
        # The author keeps a role it names, and "all other authors" do not share it.
        ("A.B. wrote the original draft and all other authors reviewed it.", {(0, "writing-original-draft")}),
    ],
)
def test_initials_followed_by_lower_case_words_and_a_role_stay_in_one_clause(text, expected):
    assert parse_statement(text, THREE).assignments == expected


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("A.B. did the formal analysis under supervision of C.D.", {(0, "formal-analysis"), (1, "supervision")}),
        (
            "A.B. did the formal analysis under the direct supervision of C.D. and E.F.",
            {(0, "formal-analysis"), (1, "supervision"), (2, "supervision")},
        ),
        # The supervisor does not take the next clause's roles, and the subject keeps them.
        (
            "A.B. did the formal analysis under the supervision of C.D., and wrote the original draft.",
            {(0, "formal-analysis"), (0, "writing-original-draft"), (1, "supervision")},
        ),
        # A name that is no author: no one supervised, and the subject did not.
        ("A.B. did the formal analysis under the supervision of Prof. Zed.", {(0, "formal-analysis")}),
        # The names end at the sentence: EF is not a supervisor.
        (
            "AB did the formal analysis under the supervision of CD. EF was involved in funding acquisition.",
            {(0, "formal-analysis"), (1, "supervision"), (2, "funding-acquisition")},
        ),
        # "supervision" with no "under ... of" before it is a role of the subject.
        ("A.B.: supervision.", {(0, "supervision")}),
    ],
)
def test_under_the_supervision_of_gives_the_role_to_the_supervisor(text, expected):
    assert parse_statement(text, THREE).assignments == expected


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("The experiments were supervised by A.B. and C.D.", {(0, "supervision"), (1, "supervision")}),
        # The subject keeps its own roles and does not get the supervision.
        ("E.F. did the formal analysis, supervised by A.B.", {(2, "formal-analysis"), (0, "supervision")}),
        (
            "E.F. did the formal analysis, supervised by A.B., and wrote the original draft.",
            {(2, "formal-analysis"), (2, "writing-original-draft"), (0, "supervision")},
        ),
        # A name that is no author: no one supervised, and the subject did not.
        ("E.F. did the formal analysis, supervised by Prof. Zed.", {(2, "formal-analysis")}),
        # The names end at the sentence: EF is not a supervisor.
        (
            "AB did the formal analysis, supervised by CD. EF was involved in funding acquisition.",
            {(0, "formal-analysis"), (1, "supervision"), (2, "funding-acquisition")},
        ),
        # The active verb is not read here.
        ("A.B. supervised the project.", set()),
    ],
)
def test_supervised_by_gives_the_role_to_the_supervisor(text, expected):
    assert parse_statement(text, THREE).assignments == expected


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (
            "A.B.: software. All of the authors contributed to validation.",
            {(0, "software"), (0, "validation"), (1, "validation"), (2, "validation")},
        ),
        (
            "A.B.: software. All of the other authors contributed to validation.",
            {(0, "software"), (1, "validation"), (2, "validation")},
        ),
        # Approval wording is still dropped.
        ("A.B.: software. All of the authors read and approved the manuscript.", {(0, "software")}),
    ],
)
def test_all_of_the_authors_is_all_authors(text, expected):
    assert parse_statement(text, THREE).assignments == expected


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (
            "The work was done under the supervision of A.B. and C.D. E.F. wrote the original draft.",
            {(0, "supervision"), (1, "supervision"), (2, "writing-original-draft")},
        ),
        (
            "A.B. did the formal analysis under the supervision of C.D. E.F. wrote the original draft.",
            {(0, "formal-analysis"), (1, "supervision"), (2, "writing-original-draft")},
        ),
        # A list missing its comma stays one clause.
        ("Software, A.B. C.D.; validation, E.F.", {(0, "software"), (1, "software"), (2, "validation")}),
        # A verb after the second part starts a sentence: C.D. is not in the list before it.
        (
            "Project administration, A.B. C.D. wrote the original draft.",
            {(0, "project-administration"), (1, "writing-original-draft")},
        ),
        # Every part must be a different author: "C.D. Z.Z." stays one unresolved token.
        ("C.D. Z.Z. wrote the original draft.", set()),
        ("C.D. C.D. wrote the original draft.", set()),
    ],
)
def test_adjacent_initials_that_are_no_author_together_are_split(text, expected):
    assert parse_statement(text, THREE).assignments == expected


def test_all_other_authors_before_ambiguous_initials_is_unchanged():
    # "A.B." fits two authors, so it does not say who it means.
    parsed = parse_statement("C.D.: software. All other authors (A.B.): validation.", [*THREE, Author("Amy", "Bloom")])
    assert {i for i, s in parsed.assignments if s == "validation"} == {0, 2, 3}


@pytest.mark.parametrize("word", ["crıtıcally", "crİtİcally"])
def test_approval_with_dotless_and_dotted_i_is_not_an_assignment(word):
    assert parse_statement(f"A.B.: software. All authors {word} reviewed the original draft.", THREE).assignments == {
        (0, "software")
    }


@pytest.mark.parametrize(
    ("word", "slug"), [("ınvestigation", "investigation"), ("İnvestigation", "investigation"), ("ſoftware", "software")]
)
def test_role_words_match_dotless_and_dotted_i(word, slug):
    # Python's case-insensitive match reads U+0131 and U+0130 as i, and U+017F as s; the app must match the same.
    assert parse_statement(f"A.B.: {word}.", THREE).assignments == {(0, slug)}


def test_the_remaining_authors_approving_is_not_an_assignment():
    text = (
        "A.B.: software. C.D.: validation. The remaining authors have read and approved the manuscript, "
        "including its original draft."
    )
    assert parse_statement(text, THREE).assignments == {(0, "software"), (1, "validation")}


def test_initials_without_nonspacing_marks():
    # U+0941, a Devanagari vowel sign, is a nonspacing mark of combining class 0: the app drops it as \p{Mn}.
    assert resolve_initials("सम", [Author("", "सुमन")]) == 0


def test_opens_with_name_matches_the_regex_it_replaces():
    regex = re.compile(rf"{_U}[^:;]*:\s*$")
    rng = random.Random(0)
    for _ in range(20_000):
        lead_in = "".join(rng.choices("Aaé1 :;,.\n", k=rng.randrange(12)))
        assert _opens_with_name(lead_in) == bool(regex.search(lead_in)), repr(lead_in)


@pytest.mark.parametrize("unit", [" ", "A", "A ", "A.", "é", ",", ":", ";", "-", "Software. ", "A.B.; "])
def test_long_runs_parse_in_linear_time(unit):
    """A run k times longer must take under 3k times as long (quadratic work takes about k² times).
    Best of 3, and under 500 ms never fails, so a GC pause or a busy CPU does not fail linear code."""

    def best(n: int) -> float:
        text = f"A.B.: methodology; {unit * n} software"
        timings = []
        for _ in range(3):
            start = time.perf_counter()
            parse_statement(text, THREE)
            timings.append(time.perf_counter() - start)
        return min(timings)

    small, k = 4_000, 8
    best(small)  # warm-up
    large = best(small * k)
    assert large < 0.5 or large < 3 * k * best(small)


FOUR = [Author("Anna", "Bell"), Author("Chen", "Dong"), Author("Eva", "Fox"), Author("Gus", "Hill")]


def pairs_of_four(text):
    return sorted(parse_statement(text, FOUR).assignments)


@pytest.mark.parametrize(
    "text",
    [
        "A.B.: investigation under the supervision of C.D.; E.F.: software. All other authors: writing – original draft.",
        "A.B.: investigation, supervised by C.D.; E.F.: software. All other authors: writing – original draft.",
    ],
)
def test_all_other_authors_counts_supervisors_as_named(text):
    assert (3, "writing-original-draft") in parse_statement(text, FOUR).assignments
    assert (1, "writing-original-draft") not in parse_statement(text, FOUR).assignments


@pytest.mark.parametrize("word", ["supervised", "supervısed", "SUPERVİSED"])
def test_supervised_by_reads_dotted_and_dotless_i(word):
    parsed = parse_statement(f"A.B. did the formal analysis, {word} by C.D.", FOUR)
    assert sorted(parsed.assignments) == [(0, "formal-analysis"), (1, "supervision")]


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        # A modifier letter counts as lower case, as in the TypeScript parser.
        ("Methodology, G.H. A.B. ª contributed to the investigation.", [(0, "investigation"), (3, "methodology")]),
        ("Investigation: A.B. C.D. ᵃdrafted; software: E.F.", [(0, "investigation"), (2, "software")]),
    ],
)
def test_modifier_letters_are_lower_case(text, expected):
    assert pairs_of_four(text) == expected


def test_apposition_digits_are_ascii():
    # Full-width digits are no author range: the remaining authors stay everyone else.
    text = "A.B.: investigation. The remaining authors (authors ２-３: C.D., E.F.): software."
    assert pairs_of_four(text) == [
        (0, "investigation"),
        (0, "software"),
        (1, "software"),
        (2, "software"),
        (3, "software"),
    ]


@pytest.mark.parametrize(
    "text",
    [
        "A.B. conceived the study. C.D. and E.F. did the investigation under the supervision of A.B. "
        "and G.H. wrote the original draft.",
        "A.B. conceived the study. C.D. and E.F. did the investigation, supervised by A.B. "
        "and G.H. wrote the original draft.",
    ],
)
def test_supervisor_list_stops_before_the_next_subject(text):
    assert pairs_of_four(text) == [
        (0, "supervision"),
        (1, "investigation"),
        (2, "investigation"),
        (3, "writing-original-draft"),
    ]


def test_a_full_name_in_brackets_after_equal_initials_names_the_author():
    # MDPI writes "G.M. (Giovanni Messina)" when two authors share initials.
    authors = [Author("Gabriella", "Marsala"), Author("Giovanni", "Messina"), Author("Rita", "Pace")]
    text = "Conceptualization, G.M. (Giovanni Messina) and R.P.; software, G.M. (Gabriella Marsala)."
    parsed = parse_statement(text + " Validation, G.M.", authors)
    assert parsed.assignments == {
        (1, "conceptualization"),
        (2, "conceptualization"),
        (0, "software"),
    }
    assert parsed.unresolved == ["G.M."]


def test_a_bracketed_name_takes_precedence_over_the_initials():
    authors = [Author("Ann", "Clark"), Author("Ana B.", "Coles")]
    parsed = parse_statement("Software, A.C. (Ana Coles). Validation, A.C.", authors)
    assert parsed.assignments == {(1, "software"), (0, "validation")}


def test_a_bracketed_name_matches_initials_of_a_hyphenated_surname():
    authors = [Author("Ada M.", "Harper-West"), Author("Anna Mae", "Hall-Wright")]
    parsed = parse_statement("Software, A.M.H.-W. (Ada M. Harper-West).", authors)
    assert parsed.assignments == {(0, "software")}
    assert parsed.unresolved == []


def test_a_name_with_fewer_given_names_or_another_middle_initial_spelling_still_names_the_author():
    authors = [
        Author("Eman M. G.", "Younis"),
        Author("Anneloes E", "Bohte"),
        Author("Wei", "Li"),
        Author("Wei Xi", "Li"),
    ]
    text = "Eman Younis: supervision. Anneloes E. Bohte: software. Wei Li: validation. Wei Xi Li: methodology."
    assert parse_statement(text, authors).assignments == {
        (0, "supervision"),
        (1, "software"),
        (2, "validation"),
        (3, "methodology"),
    }


def test_a_bracketed_name_joins_only_when_its_initials_follow_the_equal_initials():
    authors = [Author("Anna", "Brown"), Author("Dara", "Evans")]
    text = "Software: D.E. (A.B.). Validation: A.B."
    assert parse_statement(text, authors).assignments == {(1, "software"), (0, "validation")}
    text = "Software, D.E. (Anna Brown)"
    assert parse_statement(text, authors).assignments == {(1, "software")}


def test_a_shorter_name_that_fits_a_compound_surname_of_another_author_stays_unresolved():
    for authors, text in [
        ([Author("Ana Maria", "Silva"), Author("Ana", "Silva Costa")], "Ana Silva: software"),
        ([Author("Liam Paul", "Reyes"), Author("Liam", "Paul Reyes")], "Liam Reyes: software"),
        ([Author("Ana Maria", "Silva"), Author("Ana Julia", "Silva Costa")], "Ana Silva: software"),
        ([Author("Ana Maria", "Silva"), Author("Ana", "Silva-Costa")], "Ana Silva: software"),
    ]:
        assert parse_statement(text, authors).assignments == set()


def test_long_runs_of_dots_and_brackets_parse_quickly():
    import time

    authors = [Author("Ana " + "." * 5000 + "x", "Silva"), Author("Dara", "Evans")]
    start = time.perf_counter()
    parse_statement("A. " * 5000 + ". (" * 5000, authors)
    assert time.perf_counter() - start < 2


@pytest.mark.parametrize("group", ["authors", "coauthors", "co-authors", "co authors", "co‑authors"])
@pytest.mark.parametrize(
    "template",
    [
        "All {group}: validation.",
        "Writing - review and editing: all {group}.",
        "A.B.: software. All other {group}: validation.",
        "A.B.: software. All remaining {group}: validation.",
        "A.B.: software. The remaining {group}: validation.",
        "A.B.: software. All other {group} (C.D.): review and editing.",
        "All other {group}, A.B. excepted, did validation.",
        "Software: A.B.; validation: all other {group}, C.D. excluded.",
        "All {group}: software. All other {group}: validation.",
        "Formal analysis: A.B., with feedback from the other {group}.",
        "Formal analysis: A.B., with feedback from the remaining {group}.",
        "A.B.: software. All {group} have read and approved the final manuscript, including its original draft.",
        "A.B.: software. The remaining {group} have read and approved the final manuscript, including its original draft.",
        "A.B.: software. All {group} contributed to the investigation.",
        "All {group}: software. They performed validation.",
        "All {group} did not contribute to validation.",
    ],
)
def test_coauthors_keep_the_collective_author_semantics(group, template):
    baseline = parse_statement(template.format(group="authors"), THREE)
    parsed = parse_statement(template.format(group=group), THREE)
    assert parsed.assignments == baseline.assignments
    assert parsed.unresolved == baseline.unresolved
