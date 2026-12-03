import re
from pathlib import Path

import pytest
from helpers import article, contrib
from lxml import etree

from census.jats import PARSER, parse_article
from census.roles import ROLE_PATTERNS


def test_role_slugs_match_the_app():
    # CI's changes job runs the census tests on a PR that touches only this file.
    ts = (Path(__file__).parents[2] / "src/core/credit-roles.ts").read_text()
    assert set(re.findall(r"contributor-roles/([a-z-]+)/", ts)) == set(ROLE_PATTERNS)


def test_plos_uri():
    a = parse_article(
        article(
            contrib(
                "Ann",
                "Smith",
                '<role content-type="http://credit.niso.org/contributor-roles/software/">Software</role>'
                '<contrib-id contrib-id-type="orcid">https://orcid.org/0000-0002-1825-0097</contrib-id>',
            )
        )
    )
    assert (a.style, a.assignments, a.year, a.doi) == ("plos_uri", {(0, "software")}, 2024, "10.1/x")
    assert a.authors[0].orcid == "0000-0002-1825-0097"  # stored bare
    assert a.license == "https://creativecommons.org/licenses/by/4.0/"


def test_jats4r_wins_over_free_text():
    a = parse_article(
        article(
            contrib(
                "Ann",
                "Smith",
                '<role vocab="credit" vocab-term-identifier="https://credit.niso.org/contributor-roles/validation/">'
                "Validation</role><role>Software</role>",
            )
        )
    )
    assert (a.style, a.assignments) == ("jats4r", {(0, "validation")})


def test_contrib_text_from_role_and_linked_footnote():
    a = parse_article(
        article(
            contrib("Ann", "Smith", "<role>Conceptualization, Writing – original draft</role>", attrs="")
            + contrib("Bo", "Jones", '<xref ref-type="fn" rid="con2"/>')
            + contrib("Ed", "Itor", "<role>Software</role>", attrs='contrib-type="editor"'),
            '<fn-group><fn fn-type="con" id="con2"><p>Data curation.</p></fn></fn-group>',
        )
    )
    assert a.style == "contrib_text"
    assert len(a.authors) == 2  # the editor is left out
    assert a.assignments == {(0, "conceptualization"), (0, "writing-original-draft"), (1, "data-curation")}


def test_unlinked_con_footnotes_map_by_author_order():
    editors = f'</contrib-group><contrib-group content-type="editor">{contrib("Ed", "Itor", attrs="")}'
    a = parse_article(
        article(
            contrib("Ann", "Smith") + contrib("Bo", "Jones") + editors,
            '<sec><title>Author contributions</title><fn-group><fn id="con2"><p>Validation.</p></fn>'
            '<fn id="con1"><p>Software, performed the assays.</p></fn></fn-group></sec>',
        )
    )
    assert (a.style, a.assignments) == ("contrib_text", {(0, "software"), (1, "validation")})


@pytest.mark.parametrize(
    "back",
    [
        '<notes notes-type="author-contribution"><p>A.S.: software; B.J.: visualization.</p></notes>',
        "<sec><title>CRediT authorship contribution statement</title><p>Ann Smith: Software. Bo Jones: Visualization.</p></sec>",
        "<fn-group><fn><p><bold>Contributors:</bold> AS: software. BJ: visualization.</p></fn></fn-group>",
    ],
)
def test_statement_text(back):
    a = parse_article(article(contrib("Ann", "Smith") + contrib("Bo", "Jones"), back))
    assert a.style == "statement_text"
    assert a.assignments == {(0, "software"), (1, "visualization")}
    assert a.statement


def test_unparsed_statement_is_kept():
    back = "<sec><title>Author contributions</title><p>Software and validation by the team.</p></sec>"
    a = parse_article(article(contrib("Ann", "Smith"), back))
    assert (a.style, a.assignments) == ("none", set())
    assert a.statement == "Software and validation by the team."


def test_contrib_text_keeps_its_source_text():
    a = parse_article(article(contrib("Ann", "Smith", "<role>Software, Validation</role>") + contrib("Bo", "Jones")))
    assert a.statement == "1: Software, Validation"  # positions, not names: the labelling CSV lists the authors


def test_contribution_to_the_field_is_not_a_statement():
    back = "<sec><title>Contribution to the field</title><p>AS: software.</p></sec>"
    a = parse_article(article(contrib("Ann", "Smith"), back))
    assert (a.style, a.statement) == ("none", None)


def test_consortium_members_are_not_authors():
    members = contrib("Mia", "Member") + contrib("Max", "Member")
    group = f"<contrib><collab>The Study Group<contrib-group>{members}</contrib-group></collab></contrib>"
    a = parse_article(article(contrib("Ann", "Smith") + group))
    assert [x.name for x in a.authors] == ["Ann Smith", "The Study Group"]


def test_malformed_role_url_keeps_its_style():
    roles = (
        '<role vocab="credit" vocab-term="Formal analysis" '
        'vocab-term-identifier="https://credit.niso.org/contributor-roles/formal analysis/">Formal analysis</role>'
        '<role vocab="credit" vocab-term-identifier="https://credit.niso.org/contributor-roles/software/">Software</role>'
    )
    a = parse_article(article(contrib("Ann", "Smith", roles)))
    assert (a.style, a.assignments) == ("jats4r", {(0, "formal-analysis"), (0, "software")})


def test_back_matter_statement_beats_a_body_contribution_section():
    xml = article(
        contrib("Ann", "Smith"),
        '<notes notes-type="author-contribution"><p>AS: software, visualization.</p></notes>',
    ).replace(b"</front>", b"</front><body><sec><title>Contribution</title><p>Software matters.</p></sec></body>")
    a = parse_article(xml)
    assert (a.style, a.assignments) == ("statement_text", {(0, "software"), (0, "visualization")})


def test_list_items_are_not_glued_together():
    back = (
        "<sec><title>Author contributions</title><list><list-item><p>AS: formal analysis</p></list-item>"
        "<list-item><p>BJ: software</p></list-item></list></sec>"
    )
    a = parse_article(article(contrib("Ann", "Smith") + contrib("Bo", "Jones"), back))
    assert a.assignments == {(0, "formal-analysis"), (1, "software")}


def test_impossible_year_is_dropped():
    a = parse_article(article(contrib("Ann", "Smith")).replace(b"<year>2024</year>", b"<year>20225</year>"))
    assert a.year is None


def test_double_encoded_text_is_repaired():
    mojibake = "Ann Smith: writingâ\u0080\u0094review and editing; â\u0080\u009cquotedâ\u0080\u009d"
    a = parse_article(
        article(contrib("Ann", "SmÄ\u0083th"), f"<sec><title>Author contributions</title><p>{mojibake}</p></sec>")
    )
    assert a.authors[0].surname == "Smăth"
    assert a.statement == "Ann Smith: writing—review and editing; “quoted”"
    assert parse_article(article(contrib("Zoë", "Café"))).authors[0].name == "Zoë Café"  # real Latin-1 stays
    # continuation bytes Python counts as whitespace: "\xa0" in "à", "\x85" in "Å"
    assert parse_article(article(contrib("NicolÃ ", "Ã\u0085berg"))).authors[0].name == "Nicolà Åberg"


@pytest.mark.parametrize("title", ["Green credit policy", "Author gender", "Authorship criteria and credit"])
def test_body_sections_about_credit_or_authors_are_not_statements(title):
    xml = article(contrib("Ann", "Smith")).replace(
        b"</front>", f"</front><body><sec><title>{title}</title><p>AS: formal analysis.</p></sec></body>".encode()
    )
    assert parse_article(xml).statement is None


def test_prose_naming_only_common_role_words_is_not_credit():
    back = "<sec><title>Authors' contributions</title><p>AS performed the review under the supervision of BJ.</p></sec>"
    a = parse_article(article(contrib("Ann", "Smith") + contrib("Bo", "Jones"), back))
    assert (a.style, a.assignments) == ("none", set())
    assert a.statement


def test_a_body_contributions_section_is_the_papers_not_the_authors():
    role = '<role vocab="credit" vocab-term-identifier="https://credit.niso.org/contributor-roles/software/">S</role>'
    xml = article(contrib("Ann", "Smith", role)).replace(
        b"</front>", b"</front><body><sec><title>Contributions</title><p>We release software.</p></sec></body>"
    )
    assert parse_article(xml).statement is None
    back = "<sec><title>Contributions</title><p>AS: software, visualization.</p></sec>"
    assert parse_article(article(contrib("Ann", "Smith"), back)).style == "statement_text"


@pytest.mark.parametrize(
    ("raw", "repaired"),
    [
        ("Ä\u0083", "ă"),  # second byte a C1 control
        ("Å ", "Š"),
        ("Î±", "α"),
        ("Ð\u00a0", "\u0420"),  # a no-break space after a Cyrillic first byte
        ("SzleÌ¨k", "Szlęk"),  # a combining mark, composed by NFC
        ("ð\u009f\u0098\u0080", "\U0001f600"),  # four bytes
        ("à\u0080\u0080", "à\u0080\u0080"),  # not valid UTF-8: left as it is
        ("J. Groß and A. JOSÉ GARCÍA", "J. Groß and A. JOSÉ GARCÍA"),
        ("5×±2", "5×±2"),
        ("Ö¿", "Ö¿"),
        ("2 Å²", "2 Å²"),  # square ångström
    ],
)
def test_only_plausible_double_encoding_is_repaired(raw, repaired):
    assert parse_article(article(contrib("Ann", raw))).authors[0].surname == repaired


def test_decomposed_accents_are_composed():
    back = "<sec><title>Author contributions</title><p>Formal analysis: H.S\u030c.</p></sec>"
    a = parse_article(article(contrib("Hana", "S\u030cigutova\u0301"), back))
    assert a.authors[0].surname == "\u0160igutov\u00e1"
    assert a.assignments == {(0, "formal-analysis")}


@pytest.mark.parametrize("title", ["Author statement", "Contributions of the authors", "Authorship"])
def test_statement_titles(title):
    back = f"<sec><title>{title}</title><p>AS: formal analysis.</p></sec>"
    assert parse_article(article(contrib("Ann", "Smith"), back)).assignments == {(0, "formal-analysis")}


def test_a_statement_title_without_roles_gives_way_to_the_next():
    back = (
        "<sec><title>Author contributions</title><p>All authors wrote the paper.</p></sec>"
        "<sec><title>CRediT authorship contribution statement</title><p>AS: formal analysis.</p></sec>"
    )
    a = parse_article(article(contrib("Ann", "Smith"), back))
    assert (a.style, a.assignments) == ("statement_text", {(0, "formal-analysis")})


def test_back_matter_statement_beats_a_body_statement():
    xml = article(
        contrib("Ann", "Smith"), '<notes notes-type="author-contribution"><p>AS: formal analysis.</p></notes>'
    ).replace(
        b"</front>", b"</front><body><sec><title>Author contributions</title><p>AS: visualization.</p></sec></body>"
    )
    assert parse_article(xml).assignments == {(0, "formal-analysis")}


def test_earliest_publication_year_wins():
    dates = b"<pub-date><year>2025</year></pub-date><pub-date><year>2023</year></pub-date><pub-date><year>2024</year></pub-date>"
    a = parse_article(article(contrib("Ann", "Smith")).replace(b"<pub-date><year>2024</year></pub-date>", dates))
    assert a.year == 2023


def test_license_from_ali_license_ref():
    lic = (
        b'<license><ali:license_ref xmlns:ali="http://www.niso.org/schemas/ali/1.0/">'
        b"https://creativecommons.org/licenses/by-nc/4.0/</ali:license_ref></license>"
    )
    xml = article(contrib("Ann", "Smith")).replace(
        b'<license xlink:href="https://creativecommons.org/licenses/by/4.0/"/>', lic
    )
    assert parse_article(xml).license == "https://creativecommons.org/licenses/by-nc/4.0/"


def test_entities_are_not_expanded_and_comments_stay_out_of_text():
    bomb = b'<!DOCTYPE a [<!ENTITY x "xxxxxxxxxx"><!ENTITY y "&x;&x;&x;&x;&x;&x;&x;&x;&x;&x;">]><a>&y;</a>'
    assert "xxxxxxxxxx" not in "".join(etree.fromstring(bomb, PARSER).itertext())
    secret = b'<!DOCTYPE a [<!ENTITY s SYSTEM "file:///etc/os-release">]><a>&s;</a>'
    assert "NAME=" not in "".join(etree.fromstring(secret, PARSER).itertext())
    xml = article(contrib("Ann", "Sm<!-- note -->ith<?pi x?>"))
    assert parse_article(xml).authors[0].name == "Ann Smith"


def test_name_alternatives_give_the_western_name_and_keep_the_roles():
    alternatives = (
        '<contrib contrib-type="author"><name-alternatives>'
        '<name name-style="eastern" xml:lang="zh"><surname>李</surname><given-names>安</given-names></name>'
        '<name name-style="western"><surname>Li</surname><given-names>An</given-names></name>'
        "</name-alternatives><role>Software</role></contrib>"
    )
    a = parse_article(article(contrib("Ann", "Smith", "<role>Validation</role>") + alternatives))
    assert [(x.given, x.surname) for x in a.authors] == [("Ann", "Smith"), ("An", "Li")]
    assert a.assignments == {(0, "validation"), (1, "software")}


def test_an_xref_to_several_footnotes_reads_them_all():
    a = parse_article(
        article(
            contrib("Ann", "Smith", '<xref ref-type="fn" rid="con1 con2"/>')
            + contrib("Bo", "Jones", '<xref ref-type="fn" rid="con3"/>'),
            '<fn-group><fn fn-type="con" id="con1"><p>Software.</p></fn>'
            '<fn fn-type="con" id="con2"><p>Validation.</p></fn>'
            '<fn fn-type="con" id="con3"><p>Data curation.</p></fn></fn-group>',
        )
    )
    assert a.assignments == {(0, "software"), (0, "validation"), (1, "data-curation")}


def _with_body(xml: bytes, body: str) -> bytes:
    return xml.replace(b"</front>", f"</front><body>{body}</body>".encode())


_TWO = contrib("Ann", "Smith") + contrib("Bo", "Jones")


@pytest.mark.parametrize(
    ("body", "back"),
    [
        # ACG Case Reports: under DISCLOSURES or CONFLICTS OF INTEREST in the body
        (
            "<sec><title>DISCLOSURES</title><p>Financial disclosure: None.</p>"
            "<p>Author contributions: A. Smith: software. B. Jones: visualization.</p></sec>",
            "",
        ),
        (
            "<sec><title>CONFLICTS OF INTEREST</title>"
            "<p>\u2028<bold><italic>Specific author contributions</italic>:</bold> A.S.: software; B.J.: visualization.</p></sec>",
            "",
        ),
        ("", "<sec><p>Authors’ contributions. AS: software. BJ: visualization.</p></sec>"),
        (
            "",
            "<sec><title>Notes</title><p><bold>Author contribution statement</bold>: AS: software. BJ: visualization.</p></sec>",
        ),
        ("", "<sec><title>Acknowledgements</title><p>Contributions: AS: software. BJ: visualization.</p></sec>"),
        ("<p>CRediT authorship contribution statement: Ann Smith: Software. Bo Jones: Visualization.</p>", ""),
    ],
)
def test_a_paragraph_that_opens_with_a_statement_lead_is_read_in_any_section(body, back):
    a = parse_article(_with_body(article(_TWO, back), body))
    assert (a.style, a.assignments) == ("statement_text", {(0, "software"), (1, "visualization")})
    assert a.statement and "ontribut" not in a.statement  # the lead phrase is dropped


@pytest.mark.parametrize(
    "body",
    [
        # Nature's pointer to the online statement
        "<sec><title>Online content</title><p>Any methods, additional references, source data, supplementary"
        " information, acknowledgements, peer review information; details of author contributions and competing"
        " interests; and statements of data and code availability are available at https://doi.org/10.1/x.</p></sec>",
        # JAMA: the access sentence is no role
        "<sec><title>Conclusions</title><p><bold>Author contributions:</bold> Ann Smith had full access to all the"
        " data in the study and takes responsibility for the integrity of the data and the accuracy of the data"
        " analysis.</p></sec>",
        "<sec><title>Methods</title><p>For each article we coded its author contributions: conceptualization,"
        " software and visualization.</p></sec>",
        # A bare "Contributions" in the body is the paper's own
        "<sec><title>Introduction</title><p>Contributions: we release software and a visualization tool.</p></sec>",
    ],
)
def test_text_that_only_mentions_contributions_is_not_a_statement(body):
    assert parse_article(_with_body(article(_TWO), body)).statement is None


def test_a_correction_notice_lends_no_roles_to_its_own_record():
    body = (
        "<p>The Author Contributions section now reads:</p><p>Author contributions: AS: software. BJ: validation.</p>"
    )
    xml = _with_body(article(_TWO), body).replace(b"<article ", b'<article article-type="correction" ')
    a = parse_article(xml)
    assert (a.article_type, a.style, a.statement) == ("correction", "none", None)


def test_a_titled_statement_wins_over_a_lead_paragraph():
    body = "<sec><title>DISCLOSURES</title><p>Author contributions: AS: visualization.</p></sec>"
    back = "<sec><title>Author contributions</title><p>AS: formal analysis.</p></sec>"
    a = parse_article(_with_body(article(contrib("Ann", "Smith"), back), body))
    assert (a.statement, a.assignments) == ("AS: formal analysis.", {(0, "formal-analysis")})


@pytest.mark.parametrize(
    "lead",
    [
        "<bold>Author</bold> <bold>contributions:</bold>",
        "*<bold>Author contributions:</bold>",
        "<italic/><bold>Author contributions:</bold>",
        '<xref ref-type="fn" rid="n1">a</xref><bold>Author contributions:</bold>',
        "Author contributions —",
    ],
)
def test_lead_phrases_split_or_marked_by_markup(lead):
    back = f"<sec><title>Notes</title><p>{lead} AS: software. BJ: visualization.</p></sec>"
    a = parse_article(article(_TWO, back))
    assert (a.style, a.assignments) == ("statement_text", {(0, "software"), (1, "visualization")})


_LEADING = "<p>Author contributions: AS: software. BJ: visualization.</p>"


@pytest.mark.parametrize(
    ("where", "xml"),
    [
        ("reference list", article(_TWO, f"<ref-list><title>References</title>{_LEADING}</ref-list>")),
        (
            "abstract",
            article(_TWO).replace(
                b"<contrib-group>",
                b"<abstract><p>Contributions: we release open software and a visualization tool.</p></abstract>"
                b"<contrib-group>",
            ),
        ),
        (
            "reply",
            article(_TWO).replace(
                b"</article>",
                f'<sub-article article-type="reply"><front-stub/><body>{_LEADING}</body></sub-article></article>'.encode(),
            ),
        ),
        (
            "correction sub-article",
            article(_TWO).replace(
                b"</article>",
                f'<sub-article article-type="correction"><front-stub/><body>{_LEADING}</body></sub-article></article>'.encode(),
            ),
        ),
    ],
)
def test_paragraphs_outside_the_articles_own_matter_are_not_read(where, xml):
    assert parse_article(xml).statement is None, where


def test_a_lead_paragraph_in_author_notes_is_read():
    notes = f"<author-notes><fn>{_LEADING}</fn></author-notes>".encode()
    xml = article(_TWO).replace(b"<pub-date>", notes + b"<pub-date>")
    assert parse_article(xml).assignments == {(0, "software"), (1, "visualization")}


@pytest.mark.parametrize("kind", ["correction", "partial-retraction", "removal"])
def test_notice_types_get_no_lead_paragraph_read(kind):
    xml = _with_body(article(_TWO), _LEADING).replace(b"<article ", f'<article article-type="{kind}" '.encode())
    assert parse_article(xml).statement is None


def test_a_back_matter_lead_paragraph_beats_one_in_the_body():
    body = "<sec><title>Methods</title><p>Authors' contributions: AS: visualization.</p></sec>"
    back = "<sec><title>Notes</title><p>Author contributions: AS: formal analysis.</p></sec>"
    a = parse_article(_with_body(article(contrib("Ann", "Smith"), back), body))
    assert a.assignments == {(0, "formal-analysis")}


@pytest.mark.parametrize(
    "lead",
    [
        "\n" + " " * 64 + "<bold>Author contributions:</bold>",  # indentation before the first child
        "<italic>Author contributions</italic>—",  # JBC: an em dash with no space after it
    ],
)
def test_lead_after_indentation_or_before_a_tight_dash(lead):
    back = f"<sec><title>Notes</title><p>{lead}AS: software. BJ: visualization.</p></sec>"
    a = parse_article(article(_TWO, back))
    assert (a.style, a.assignments) == ("statement_text", {(0, "software"), (1, "visualization")})


def test_a_hyphenated_compound_is_no_lead():
    back = "<sec><title>Notes</title><p>Author contribution-based weights: AS: software. BJ: visualization.</p></sec>"
    assert parse_article(article(_TWO, back)).statement is None


@pytest.mark.parametrize(
    "xml",
    [
        # a translation's own abstract
        article(_TWO).replace(
            b"</article>",
            b'<sub-article article-type="translation"><front-stub><abstract><p>Contributions. We did'
            b" conceptualization, software and visualization.</p></abstract></front-stub></sub-article></article>",
        ),
        # a JATS reply to the article
        article(_TWO).replace(b"</article>", f"<response><body>{_LEADING}</body></response></article>".encode()),
    ],
)
def test_translation_abstracts_and_responses_are_not_read(xml):
    assert parse_article(xml).statement is None


def test_a_lead_paragraph_in_front_notes_is_read():
    xml = article(_TWO).replace(b"</article-meta>", f"</article-meta><notes>{_LEADING}</notes>".encode())
    assert parse_article(xml).assignments == {(0, "software"), (1, "visualization")}


@pytest.mark.parametrize(
    "back",
    [
        "<p>Author contributions: Ann Smith wrote the manuscript.</p>",
        "<sec><title>Author contributions</title><p>Ann Smith wrote the manuscript.</p></sec>",
        "<fn><p><bold>Contributors:</bold> Ann Smith wrote the manuscript.</p></fn>",
        '<notes notes-type="author-contribution"><p>Ann Smith wrote the manuscript.</p></notes>',
    ],
)
def test_prose_statement_is_kept_for_the_encoder_without_rule_roles(back):
    a = parse_article(article(_TWO, back))
    assert (a.statement, a.style, a.assignments, a.unresolved, a.paired) == (
        "Ann Smith wrote the manuscript.",
        "none",
        set(),
        [],
        None,
    )


@pytest.mark.parametrize(
    "text",
    [
        "",
        "A. Smith had full access to all the data in the study.",
        "Drs Smith and Jones had full access to all of the data in the study and take complete responsibility for the integrity of the data and the accuracy of the data analysis.",
        "Ann Smith had full access to all the data in the study and takes responsibility for the integrity of the data and the accuracy of the data analysis.",
        "See the supplementary appendix for details.",
        "See Supplementary File 1 for author contributions.",
        "Details of author contributions are available in the online supplementary material.",
        "Please refer to <xref ref-type='supplementary-material' rid='s1'>Supplementary Table 1</xref>.",
        "<xref ref-type='supplementary-material' rid='s1'>Supplementary Table 1</xref>",
        "Each coauthor satisfied the four criteria as defined by ICMJE.",
        "Ann Smith and Bo Jones contributed equally to this work.",
    ],
)
@pytest.mark.parametrize("titled", [False, True])
def test_prose_fallback_skips_empty_access_only_and_pointer_only_text(text, titled):
    back = (
        f"<sec><title>Author contributions</title><p>{text}</p></sec>"
        if titled
        else f"<p>Author contributions: {text}</p>"
    )
    a = parse_article(article(_TWO, back))
    assert (a.style, a.statement, a.assignments) == ("none", None, set())


@pytest.mark.parametrize(
    "section",
    [
        "<p>See Supplementary File 1 for author contributions.</p>"
        "<ref-list><ref><mixed-citation>Smith and Jones. How we wrote the manuscript.</mixed-citation></ref></ref-list>",
        "<p><ref-list><ref><mixed-citation>Smith and Jones. How we wrote the manuscript.</mixed-citation>"
        "</ref></ref-list></p>",
        "<p>A. Smith had full access to the data. Both authors contributed equally to this work.</p>",
        "<p>Dr. Ann Smith had full access to the data.</p><p>Both authors contributed equally to this work.</p>",
        "<p>Ann Smith had full access to the data</p><p>Both authors contributed equally to this work</p>",
    ],
)
def test_non_task_section_does_not_hide_later_prose(section):
    back = (
        f"<sec><title>Author contributions</title>{section}</sec>"
        "<p>Author contributions: Ann Smith wrote the manuscript.</p>"
    )
    a = parse_article(article(_TWO, back))
    assert a.prose_fallback and a.statement == "Ann Smith wrote the manuscript."


def test_prose_keeps_tasks_next_to_boilerplate_and_excludes_references():
    back = (
        "<sec><title>Author contributions</title><p>Ann Smith had full access to the data.</p>"
        "<sec><ref-list><ref><mixed-citation>Smith and Jones. The prior paper.</mixed-citation></ref></ref-list>"
        "<p>Bo Jones wrote the manuscript.</p></sec></sec>"
    )
    a = parse_article(article(_TWO, back))
    assert a.prose_fallback and a.statement == "Ann Smith had full access to the data. Bo Jones wrote the manuscript."


def test_legacy_statement_still_reads_nested_references():
    back = (
        "<sec><title>Author contributions</title><p>AS: formal analysis.</p>"
        "<ref-list><ref><mixed-citation>Smith and Jones. The prior paper.</mixed-citation></ref></ref-list></sec>"
    )
    a = parse_article(article(_TWO, back))
    assert a.statement == "AS: formal analysis. Smith and Jones. The prior paper."
    assert a.assignments == {(0, "formal-analysis")} and not a.prose_fallback


@pytest.mark.parametrize(
    "back",
    [
        "<p>Author contributions: Ann Smith wrote the manuscript.</p>",
        "<sec><title>Author contributions</title><p>Ann Smith wrote the manuscript.</p></sec>",
    ],
)
def test_correction_notices_get_no_prose_fallback(back):
    xml = article(_TWO, back).replace(b"<article ", b'<article article-type="correction" ')
    assert parse_article(xml).statement is None


def test_existing_titled_statement_on_a_correction_is_unchanged():
    back = "<sec><title>Author contributions</title><p>AS: formal analysis.</p></sec>"
    xml = article(_TWO, back).replace(b"<article ", b'<article article-type="correction" ')
    a = parse_article(xml)
    assert (a.statement, a.style, a.assignments) == ("AS: formal analysis.", "statement_text", {(0, "formal-analysis")})


@pytest.mark.parametrize(
    "statement",
    [
        "Ann Smith had full access to the data and wrote the manuscript.",
        "Ann Smith wrote the manuscript. Both authors contributed equally to this work.",
        "Supplementary experiments were performed by Ann Smith.",
    ],
)
def test_prose_fallback_skips_contact_details_but_keeps_tasks(statement):
    back = (
        "<sec><title>Contributor Information</title><p>Ann Smith, Email: as@example.org.</p></sec>"
        f"<p>Author contributions: {statement}</p>"
    )
    a = parse_article(article(_TWO, back))
    assert a.statement == statement


def test_existing_lead_statement_wins_over_titled_prose():
    back = (
        "<sec><title>Author contributions</title><p>Ann Smith wrote the manuscript.</p></sec>"
        "<p>Author contributions: BJ: formal analysis.</p>"
    )
    a = parse_article(article(_TWO, back))
    assert (a.statement, a.style, a.assignments) == ("BJ: formal analysis.", "statement_text", {(1, "formal-analysis")})


def test_tagged_articles_do_not_get_a_prose_fallback():
    role = '<role vocab="credit" vocab-term-identifier="https://credit.niso.org/contributor-roles/software/">S</role>'
    a = parse_article(article(contrib("Ann", "Smith", role), "<p>Author contributions: Ann Smith wrote the paper.</p>"))
    assert (a.statement, a.style, a.assignments, a.paired) == (None, "jats4r", {(0, "software")}, None)
