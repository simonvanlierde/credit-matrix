"""Extract per-author CRediT roles from a JATS article, whichever markup the publisher used."""

import re
import unicodedata
from collections.abc import Iterator
from dataclasses import dataclass, field

from lxml import etree

from census.roles import SPACES, clean, find_roles, names_credit, slug_from_url
from census.statement import Author, parse_statement

# Entities stay unexpanded and nothing is fetched; comments and processing instructions are dropped,
# as ElementTree did, so they never reach the text of a name or statement.
PARSER = etree.XMLParser(resolve_entities=False, no_network=True, remove_comments=True, remove_pis=True)
XLINK = "{http://www.w3.org/1999/xlink}"
ALI = "{http://www.niso.org/schemas/ali/1.0/}"

# Strongest first: an article with several gets the first one it has.
STYLES = ("jats4r", "plos_uri", "contrib_text", "statement_text", "none")
"""
- jats4r: <role vocab="credit" vocab-term-identifier="https://credit.niso.org/...">
- plos_uri: <role content-type="http://credit.niso.org/...">
- contrib_text: free text per author, in <role> (older Frontiers) or a linked <fn fn-type="con"> (eLife)
- statement_text: one free-text statement naming authors by initials or name
- none: no CRediT roles found
"""

# "Author contributions", "CRediT authorship contribution statement", "Contributors", "Author statement",
# "Authorship"; not Frontiers' "Contribution to the field", nor a body section on "Green credit policy"
# or "Author gender".
_STATEMENT_TITLE_RE = re.compile(
    r"author'?s?'?\W+contribution|contributions? of (?:the )?authors|(?-i:\bCRediT\b)|contributor"
    r"|author\w*\W+statement|^\W*authorship\W*$",
    re.IGNORECASE,
)
# A bare "Contributions" outside the body: in the body it is the paper's own contribution.
_BARE_TITLE_RE = re.compile(r"^\W*contributions?\W*$", re.IGNORECASE)
_TITLE_WORD_RE = re.compile(r"author|contribut|credit", re.IGNORECASE)
"""A word every match of the two title patterns holds."""
_CON_ID_RE = re.compile(r"con\d+")
_CANDIDATE_TAGS = {"sec", "fn-group", "notes", "fn"}
# A paragraph that opens with its own heading, in any section ("DISCLOSURES", "Notes", none): "Author
# contributions:", "Specific author contributions.", "Authors' contributions:", "Contributions:", "Author
# contribution statement:", "CRediT authorship contribution statement:", then a colon, full stop or dash
# (JBC prints "Author contributions—Y. W."; a hyphen only before a space, never "contribution-based").
# A footnote marker may come first ("*", "a"). A bare "Contributions:" in the body is the paper's own, as
# with _BARE_TITLE_RE.
_LEAD_RE = re.compile(
    r"[\W\d]*(?:(?:[a-z]\W+)?(?:specific )?(?P<who>(?:the )?authors?\W{0,3} ?|credit authorship )|(?:specific )?)"
    r"contributions?(?: statement)? ?(?:[:.\u2013\u2014]|-(?=\s|$))",
    re.IGNORECASE,
)
# A notice about another article: its roles belong to that article.
_NOTICE_TYPES = {
    "correction",
    "erratum",
    "retraction",
    "partial-retraction",
    "removal",
    "expression-of-concern",
    "addendum",
}
_PROSE_TITLE_RE = re.compile(
    r"(?:(?:credit authorship |(?:specific )?(?:the )?author(?:s?['\u2019]?|['\u2019]s) )?"
    r"contributions?(?: statement)?|contributions? of (?:the )?authors|contributors?"
    r"|authors?['\u2019]? statements?|authorship|credit)",
    re.IGNORECASE,
)
_ACCESS_OR_EQUAL_RE = re.compile(
    r"(?P<subject>[^:;]+?) (?:(?:had|has|have) (?:full )?access to (?:all (?:of )?)?(?:the )?(?:study )?data"
    r"(?: (?:in|of|for) (?:this|the) (?:study|project))?"
    r"(?: and (?:takes?|took|accepts?) (?:full |complete )?responsibility for (?:the )?integrity of the data"
    r"(?: and (?:the )?accuracy of the data analysis)?)?"
    r"|contributed equally(?: to (?:this|the) (?:work|study|article))?)",
    re.IGNORECASE,
)
_POINTER_ONLY_RE = re.compile(
    r"(?:(?:please )?(?:see|refer to) |"
    r"(?:(?:the )?(?:details of )?authors?['\u2019]? contributions?(?: (?:details|statement))?|details) "
    r"(?:is|are|can be) (?:available|described|provided|reported|found|given|listed) (?:in|at|online at) )?"
    r"(?:the )?(?:online )?(?:(?:(?:suppl(?:ementary|emental)?\.?|supporting) )?"
    r"(?:supplement|appendix|materials?|information|files?|tables?|figures?|data|text|notes?|content)"
    r"(?: [A-Z]?\d+)?(?: for (?:more )?(?:details|authors?['\u2019]? contributions?))?|https?://\S+)",
    re.IGNORECASE,
)
_NO_TASK_RE = re.compile(
    r"(?:not applicable|(?:the )?authors have nothing to report"
    r"|(?:each|all) (?:co)?authors? (?:met|satisfied|fulfil(?:l)?ed) (?:all |the )?(?:four |4 )?"
    r"(?:authorship |ICMJE )?criteria(?: as defined by (?:the )?ICMJE)?)",
    re.IGNORECASE,
)


def _lead(p: etree._Element) -> bool:
    """Could `p` open with _LEAD_RE? Looks at its first 60 characters only, read across children when its
    own text is shorter, so most paragraphs cost a substring test."""
    head = (p.text or "").lstrip()
    if len(head) < 60 and len(p):
        head = ""
        for chunk in p.itertext():
            head = (head + chunk).lstrip()
            if len(head) >= 60:
                break
    return "ontribut" in head[:60].lower()


def _lead_statement(p: etree._Element) -> str | None:
    """The text of `p` after its lead phrase, if `p` opens with one and belongs to the article's own matter:
    not a reference list, not front matter but its notes, not a reply or a sub-article other than a
    translation."""
    if not _lead(p) or not (match := _LEAD_RE.match(text := _text(p))):
        return None
    tags = set()
    for a in p.iterancestors():
        if a.tag in ("ref-list", "response") or (
            a.tag == "sub-article" and a.get("article-type") not in (None, "translation")
        ):
            return None
        tags.add(a.tag)
    front = "front" in tags or "front-stub" in tags
    if (front and not tags & {"author-notes", "notes"}) or (not match.group("who") and "body" in tags):
        return None
    return text[match.end() :].strip()


@dataclass
class Article:
    article_type: str | None = None
    doi: str | None = None
    journal: str | None = None
    issn: list[str] = field(default_factory=list)
    publisher: str | None = None
    year: int | None = None
    license: str | None = None
    authors: list[Author] = field(default_factory=list)
    style: str = "none"
    assignments: set[tuple[int, str]] = field(default_factory=set)
    """(author index, role slug) pairs."""
    statement: str | None = None
    """The free text the roles were read from (for contrib_text, "1: text" per author position, without
    names), parsed or not. Kept for labelling."""
    prose_fallback: bool = False
    """Keep fallback text out of existing encoder batches, whose scores depend on batch shape."""
    unresolved: list[str] = field(default_factory=list)
    paired: set[tuple[int, str]] | None = None
    """For an article whose roles are tagged (jats4r, plos_uri) and that also prints a statement: what
    the statement parser reads from that statement. Scored against `assignments`, it measures the
    parser without hand labels."""


_ORCID_RE = re.compile(r"\d{4}-\d{4}-\d{4}-\d{3}[\dX]")


# UTF-8 bytes that were read as Latin-1 and encoded again: Europe PMC's bulk files store "—" as
# "â\x80\x94" and "ă" as "Ä\x83" in about two in three articles. A second byte from \x80-\x9f is a
# control character no real text holds. One from \xa0-\xbf is a printable Latin-1 character, so a
# pair is repaired only after the first bytes real double encoding produces there (Â, Ã: Latin-1;
# Ä-Ó: Latin Extended, IPA, combining marks, Greek, Cyrillic; Ø-Û: Arabic), only into a letter, mark
# or punctuation, and a no-break space only after Greek and Cyrillic first bytes. That leaves
# "JOSÉ\xa0", "Groß\xa0", "Ö¿", a multiplication sign before "±", and "Å²" (square ångström) alone.
_MOJIBAKE_RE = re.compile(
    "[\xc2-\xdf][\x80-\x9f]|[\xc2\xc3][\xa0-\xbf]|Å[\xa0-\xb1\xb4-\xbf]|[\xc4\xc6-\xd3\xd8-\xdb][\xa1-\xbf]"
    "|[\xce-\xd1]\xa0|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf4][\x80-\xbf]{3}"
)


def _repair(match: re.Match[str]) -> str:
    raw = match.group()
    try:
        char = raw.encode("latin-1").decode("utf-8")
    except UnicodeDecodeError:
        return raw
    if len(raw) == 2 and raw[0] not in "ÂÃ" and raw[1] >= "\xa0" and unicodedata.category(char)[0] not in "LMP":
        return raw
    return char


def _squash(text: str) -> str:
    # Repair first: some continuation bytes are whitespace to Python ("\xa0" in "à", "\x85" in "Å").
    # NFC so a letter and its accent are one character: initials and names match either way.
    return unicodedata.normalize("NFC", SPACES.sub(" ", _MOJIBAKE_RE.sub(_repair, text)).strip())


def _text(el: etree._Element | None) -> str:
    # Joined with spaces: list items, paragraphs and <break/> otherwise glue words ("analysisS.").
    return _squash(" ".join(el.itertext())) if el is not None else ""


def _own_text(el: etree._Element, skip: str) -> str:
    """Text of `el` without what sits inside its `skip` children (a consortium's member list)."""
    parts = [el.text or ""]
    for child in el:
        if child.tag != skip:
            parts.append(_text(child))
        parts.append(child.tail or "")
    return _squash(" ".join(parts))


def _author(contrib: etree._Element) -> Author:
    name = contrib.find("name")
    if name is None:
        # <name-alternatives> holds a name per script or style: take the western one, else the first.
        alternatives = contrib.findall("name-alternatives/name")
        western = (n for n in alternatives if n.get("name-style", "western") == "western")
        name = next(western, alternatives[0] if alternatives else None)
    ids = (_ORCID_RE.search(_text(c)) for c in contrib.findall("contrib-id") if c.get("contrib-id-type") == "orcid")
    orcid = next((m.group() for m in ids if m), None)  # bare form: http and https URIs both occur
    if name is not None:
        return Author(_text(name.find("given-names")), _text(name.find("surname")), orcid)
    collab = contrib.find("collab")
    return Author(
        "", _own_text(collab, "contrib-group") if collab is not None else _text(contrib.find("string-name")), orcid
    )


def _contrib_roles(contrib: etree._Element, fns: dict[str, str]) -> tuple[list[tuple[str, str]], list[str]]:
    """(style, slug) for each role tagged on one author, and the free text it came from."""
    found, texts = [], []
    for role in contrib.findall("role"):
        url = role.get("vocab-term-identifier", "") if role.get("vocab") == "credit" else role.get("content-type", "")
        style = "jats4r" if role.get("vocab") == "credit" else "plos_uri"
        if style == "plos_uri" and not re.search(r"credit|casrai", url):
            texts.append(_text(role))
        elif slug := slug_from_url(url):
            found.append((style, slug))
        else:
            # A malformed role URL ("contributor-roles/formal analysis/", casrai.org): read the term,
            # the URL's last segment or the text, and keep the tagged style.
            fallback = " ".join([role.get("vocab-term", ""), url.rstrip("/").rsplit("/", 1)[-1], _text(role)])
            found += [(style, s) for s in {s for _, _, s in find_roles(clean(fallback))}]
    # rid is IDREFS: one xref may point at several footnotes ("con1 con2").
    texts += [fns[rid] for x in contrib.findall("xref") for rid in x.get("rid", "").split() if rid in fns]
    found += [("contrib_text", s) for t in texts for _, _, s in find_roles(clean(t))]
    return found, texts


def _statement_texts(
    root: etree._Element, nodes: list[etree._Element]
) -> Iterator[tuple[str, etree._Element, str | None]]:
    """Candidate text, source element and heading (None for a lead paragraph), in reader order."""
    back, body = root.find("back"), root.find("body")
    in_body: set[etree._Element] | None = None
    hits = []
    for el in nodes:
        if el.tag == "notes" and "contribution" in (el.get("notes-type") or ""):
            hits.append((el, ""))
            continue
        # BMJ: <fn><p><bold>Contributors:</bold> ...
        title_el = el.find("p/bold" if el.tag == "fn" else "title")
        raw = " ".join(title_el.itertext()) if title_el is not None else ""
        if raw.isascii() and not _TITLE_WORD_RE.search(raw):
            continue  # _squash leaves ASCII as is but for spaces, so neither title pattern can match
        title = _squash(raw)
        if _STATEMENT_TITLE_RE.search(title):
            hits.append((el, title))
        elif _BARE_TITLE_RE.search(title):
            if in_body is None:
                in_body = {e for tag in _CANDIDATE_TAGS for e in body.iter(tag)} if body is not None else set()
            if el not in in_body:
                hits.append((el, title))
    if len(hits) > 1:  # rare: walk the whole article only to put the hits in order
        in_back = set(back.iter()) if back is not None else set()
        position = {el: n for n, el in enumerate(root.iter())}
        hits.sort(key=lambda hit: (hit[0] not in in_back, position[hit[0]]))
    for el, title in hits:
        yield " ".join(_text(child) for child in el if child.tag != "title"), el, title
    if root.get("article-type") in _NOTICE_TYPES:
        return
    # After every titled hit, so an article that has one reads the same; back matter first, as for those.
    for part in ([back] if back is not None else []) + [child for child in root if child is not back]:
        for p in part.iter("p"):
            if text := _lead_statement(p):
                yield text, p, None


def _statement_candidates(root: etree._Element, nodes: list[etree._Element]) -> Iterator[str]:
    """The existing role-gated candidates, including the printed counterpart to tagged roles."""
    for text, _, _ in _statement_texts(root, nodes):
        if find_roles(clean(text)):
            yield text


def _outside_prose(el: etree._Element) -> bool:
    return el.tag in {"article", "abstract", "trans-abstract", "ref-list", "response"} or (
        el.tag == "sub-article" and el.get("article-type") not in (None, "translation")
    )


def _prose_paragraphs(el: etree._Element) -> list[str]:
    parts: list[list[str]] = [[]]

    def collect(node: etree._Element) -> None:
        if node.text:
            parts[-1].append(node.text)
        for child in node:
            if not _outside_prose(child) and (node is not el or child.tag != "title"):
                if child.tag == "p":
                    parts.append([])
                collect(child)
                if child.tag == "p":
                    parts.append([])
            if child.tail:
                parts[-1].append(child.tail)

    collect(el)
    return [text for part in parts if (text := _squash(" ".join(part)))]


def _non_task(text: str) -> bool:
    clause = text.strip(" .!?;")
    if (
        not any(char.isalnum() for char in clause)
        or _POINTER_ONLY_RE.fullmatch(clause)
        or _NO_TASK_RE.fullmatch(clause)
    ):
        return True
    pledge = _ACCESS_OR_EQUAL_RE.fullmatch(clause)
    return pledge is not None and all(
        word[0].isupper()
        or word.lower() in {"all", "both", "the", "authors", "coauthors", "and"}
        or not any(char.isalnum() for char in word)
        for word in pledge["subject"].split()
    )


def _boilerplate_only(text: str) -> bool:
    start = 0
    for boundary in re.finditer(r"[.!?;] +", text):
        # Only split after a recognized pledge or pointer, not at a period in an author's initials.
        if _non_task(text[start : boundary.start()]):
            start = boundary.end()
    return _non_task(text[start:])


def _prose_statement(root: etree._Element, el: etree._Element, title: str | None) -> str | None:
    # The older title matcher also accepts headings such as "Contributor Information".
    if title and not _PROSE_TITLE_RE.fullmatch(title.strip(" :.\u2013\u2014")):
        return None
    tags = {el.tag}
    for ancestor in el.iterancestors():
        if ancestor is root:
            break
        if _outside_prose(ancestor):
            return None
        tags.add(ancestor.tag)
    if tags & {"front", "front-stub"} and not tags & {"author-notes", "notes"}:
        return None
    if not (parts := _prose_paragraphs(el)):
        return None
    head = parts[0]
    if title and el.tag == "fn":
        head = head.removeprefix(title).strip()
    if lead := _LEAD_RE.match(head):
        head = head[lead.end() :].strip()
    elif title is None:
        return None
    parts[0] = head
    return None if all(map(_boilerplate_only, parts)) else " ".join(filter(None, parts))


def parse_article(xml: bytes) -> Article:
    return parse_element(etree.fromstring(xml, PARSER))


def parse_element(root: etree._Element) -> Article:
    """Parse one <article> element, as a bulk file's iterparse hands it over."""
    meta = root.find("front/article-meta")
    if meta is None:
        raise ValueError("no front/article-meta")
    ids = {i.get("pub-id-type"): _text(i) for i in meta.findall("article-id")}
    # A sane range keeps a mistyped year ("20225") out of an INTEGER column.
    years = [int(y) for y in (_text(d.find("year")) for d in meta.findall("pub-date")) if y.isdigit()]
    years = [y for y in years if 1900 <= y <= 2100]
    lic = meta.find("permissions/license")
    article = Article(
        article_type=root.get("article-type"),
        doi=ids.get("doi"),
        journal=_text(root.find("front/journal-meta/journal-title-group/journal-title")) or None,
        issn=[_text(i) for i in root.findall("front/journal-meta/issn") if _text(i)],
        publisher=_text(root.find("front/journal-meta/publisher/publisher-name")) or None,
        year=min(years) if years else None,
        license=(lic.get(f"{XLINK}href") or _text(lic.find(f"{ALI}license_ref")) or None) if lic is not None else None,
    )

    # Springer Nature and Frontiers leave contrib-type out; editors and reviewers have one, or sit in a
    # contrib-group marked as theirs (eLife).
    # Direct children only: a <collab> holds its own contrib-group of consortium members.
    contribs = [
        c
        for group in meta.findall("contrib-group")
        if group.get("content-type", "author") in {"author", "authors"}
        for c in group.findall("contrib")
        if c.get("contrib-type", "author") == "author"
    ]
    article.authors = [_author(c) for c in contribs]
    # One walk for the footnotes and the statement candidates: each walk visits the whole article. lxml
    # filters the tags, about 7 times faster than testing each element in Python.
    nodes = list(root.iter(*_CANDIDATE_TAGS))
    fns = {
        fn.get("id", ""): _text(fn)
        for fn in nodes
        if fn.tag == "fn" and (fn.get("fn-type") == "con" or _CON_ID_RE.fullmatch(fn.get("id", "")))
    }
    per_author = [_contrib_roles(c, fns) for c in contribs]
    # Older eLife: one <fn id="conN"> per author, in author order, with no link from the author.
    if not any(found for found, _ in per_author) and len(fns) == len(contribs) and all(map(_CON_ID_RE.fullmatch, fns)):
        ordered = [t for _, t in sorted(fns.items(), key=lambda kv: int(kv[0][3:]))]
        per_author = [([("contrib_text", s) for _, _, s in find_roles(clean(t))], [t]) for t in ordered]
    tagged = [(i, style, slug) for i, (found, _) in enumerate(per_author) for style, slug in found]
    if tagged:
        article.style = min((style for _, style, _ in tagged), key=STYLES.index)
        article.assignments = {(i, slug) for i, style, slug in tagged if style == article.style}
        if article.style == "contrib_text":
            article.statement = "; ".join(
                f"{i + 1}: {' '.join(texts)}" for i, (_, texts) in enumerate(per_author) if texts
            )
        elif text := next(_statement_candidates(root, nodes), None):
            article.statement = text
            article.paired = parse_statement(text, article.authors).assignments
        return article

    # Keep the first role-gated statement even if the rules cannot assign roles. Prose is a last resort.
    prose = None
    allow_prose = article.article_type not in _NOTICE_TYPES
    for text, el, title in _statement_texts(root, nodes):
        normal = clean(text)
        if find_roles(normal):
            parsed = parse_statement(text, article.authors)
            article.statement, article.unresolved = text, parsed.unresolved
            if parsed.assignments and names_credit(normal):
                article.style, article.assignments = "statement_text", parsed.assignments
            return article
        if allow_prose and prose is None:
            prose = _prose_statement(root, el, title)
    article.statement = prose
    article.prose_fallback = prose is not None
    return article
