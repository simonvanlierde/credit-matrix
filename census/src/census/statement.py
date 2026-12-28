"""Rule-based parser for free-text CRediT statements, matched against the article's author list.

Handles the two layouts publishers use, whatever the punctuation:

- author first: "AP: conceptualization, methodology; NZ, LS: writing - original draft."
- role first (MDPI): "Conceptualization, A.B. and C.D.; Methodology, A.B."

It finds every author mention (full name, surname plus initials, or initials resolved against the
author list) and every role name, splits the text into clauses, and within each clause groups
neighbours of the same kind into runs and pairs each run of the kind that comes first with the run
that follows it. Working per clause keeps a clause with no CRediT wording ("CD: drew the figures")
from shifting the pairs after it. Prose ("A.B. conceived the study") names no CRediT role, so it
yields nothing rather than a guess.
"""

import json
import re
import unicodedata
from bisect import bisect_left
from dataclasses import dataclass, field
from functools import lru_cache
from importlib.resources import files
from itertools import pairwise

from census.roles import clean, find_roles


@dataclass(frozen=True)
class Author:
    given: str
    surname: str
    orcid: str | None = None

    @property
    def name(self) -> str:
        return f"{self.given} {self.surname}".strip()


@dataclass
class Parsed:
    assignments: set[tuple[int, str]] = field(default_factory=set)
    """(author index, role slug) pairs."""
    unresolved: list[str] = field(default_factory=list)
    """Initials-like tokens that matched no author, or more than one."""


ALL_AUTHORS = -1
UNRESOLVED = -2
"""Holds an unresolved author's place, so the roles next to it are not paired with a neighbour."""
OTHER_AUTHORS = -3
""""All other authors": every author but the ones it is set against. Heading a list item ("A.B.: software.
All other authors: validation"), those are everyone named before it, with roles or without, and "all
authors" among them leaves no one. Anywhere else ("draft, A.B.; review and editing, all other authors"),
they are the authors given roles just before it, or no one when the authors just before it have no roles
("A.B. was the PI and all other authors wrote the draft"), as the roles may be theirs. Beside named
authors ("A.B. and all other authors"), it is everyone. Followed by names, in brackets or after a comma
("the remaining authors (C.D., E.F.)", "the remaining authors, C.D. and E.F., ..."), it adds no one: the
names are who it means, if the first resolves to an author and is not an exception ("C.D. excepted").
Roles alone after it go to the same authors, and a second "all other authors" is set
against the same ones as the first."""

# Initials such as "AP", "Q.M.L.", "H.Š.", "YiL" (Frontiers adds letters to tell authors apart), "L. - J. Z.".
# A capital is any letter but a-z (Python's re has no Unicode-category classes); tokens that start
# lower-case are skipped later. A space after a dot only continues the token before another initial
# with a dot, so "EF. AB is the guarantor" stops at "EF.".
_U = r"[^\W\d_a-z]"
# Lower-case particles between dots ("F.d.S.N." for Fernanda da Silva Nunes) belong to the token.
_PARTICLES = r"(?:\.[a-z](?=\.))*"


# Reject a truncated initial token so the length cap falls back to the previous name boundary.
@lru_cache(maxsize=32)
def _initials_re(maximum: int) -> re.Pattern[str]:
    # Compact runs keep their six-initial limit so uppercase prose stays outside a name token.
    initial = rf"(?!(?:{_U}[a-z]{{0,2}}){{7}}){_U}[a-z]{{0,2}}{_PARTICLES}"
    return re.compile(
        rf"(?<![\w.]){initial}"
        rf"(?:(?:\.(?! )|\. (?={_U}\.)|\.? - )?{initial}){{0,{maximum - 1}}}"
        rf"(?!\.(?: - )?(?:{_U}[a-z]{{0,2}}){{1,6}}(?!\w))\.?(?!\w)"
    )


# "(The) remaining authors" reads as "all other authors" where it opens a clause or heads one ("Remaining
# authors: validation"), and "all remaining authors" anywhere. Elsewhere it is prose ("with input from the
# remaining authors"), and so is "the other authors": read as mentions, they would hand the roles nearby to
# everyone else.
_ALL_RE = re.compile(
    r"\ball (?:(?:of )?the )?(?:(other|remaining) )?(?:co(?: - | )?)?authors\b"
    r"|(?:^|(?<=[,;:.])|(?<=[,;:.] ))((?:the )?remaining (?:co(?: - | )?)?authors)\b"
    r"|\b((?:the )?remaining (?:co(?: - | )?)?authors)(?=\s*:)",
    re.IGNORECASE,
)
# The closing "All authors read and approved the manuscript." is not a role assignment, nor is "The remaining
# authors read and approved it". "All authors contributed to the investigation" is, so only approval wording
# is dropped.
_APPROVAL_RE = re.compile(
    r"\b(?:all (?:(?:of )?the )?(?:remaining )?|(?:the )?remaining )(?:co(?: - | )?)?authors (?:have |has )?"
    r"(?:read|approved|agreed|critically reviewed|reviewed and approved|gave)"
    r"[^;]*?(?:\.(?=\s|$)|;|$)",
    re.IGNORECASE,
)


_NAME_PARTS = json.loads(files("census").joinpath("name-parts.json").read_text(encoding="utf-8"))
_PARTICLE_RE = re.compile("|".join(re.escape(p) for p in _NAME_PARTS["particles"]))

type Parts = tuple[str, ...]


@lru_cache(maxsize=4096)
def _name_parts(author: Author) -> tuple[Parts, Parts, Parts, Parts]:
    """Given-name parts, surname parts without lower-case particles ("de", "van" rarely get an initial
    of their own), every surname word, and the surname without particles in any case ("De Luca")."""
    given = tuple(p for p in re.split(r"[\s.-]+", author.given) if p)
    words = tuple(p for p in re.split(r"[\s-]+", author.surname) if p)
    surname = tuple(p for p in words if not p.islower())
    core = tuple(
        p for p in words if not _PARTICLE_RE.fullmatch(p.casefold().replace("\u2019", "'").replace("\u02bc", "'"))
    )
    return given, surname, words, core or words


# Đ has no decomposition; Vietnamese statements write it as D, like Á as A.
_UNMARKED = str.maketrans("Đđ", "Dd")


def _fold(text: str) -> str:
    """`text` without diacritics: initials often drop them ("N.N.A." for Nguyễn Ngọc Ánh, "A.A.-A." for Ángel
    Arias-Arias). Drops nonspacing marks (category Mn), the set the app's `\\p{Mn}` drops."""
    return "".join(c for c in unicodedata.normalize("NFKD", text) if unicodedata.category(c) != "Mn").translate(
        _UNMARKED
    )


@lru_cache(maxsize=4096)
def _folded_parts(author: Author) -> tuple[Parts, Parts, Parts, Parts]:
    given, surname, words, core = (tuple(_fold(p) for p in parts) for parts in _name_parts(author))
    return given, surname, words, core


def _fits(chunks: list[str], parts: Parts) -> bool:
    return len(chunks) == len(parts) and all(
        p.casefold().startswith(c.casefold()) for c, p in zip(chunks, parts, strict=True)
    )


def _fits_loosely(chunks: list[str], given: Parts, surname: Parts) -> bool:
    """Initials for a given name written as one word: "Q.M. Li" for Qinming Li."""
    head, tail = chunks[: -len(surname) or None], chunks[-len(surname) :]
    if not head or not surname or not _fits(tail, surname):
        return False
    rest = "".join(given).casefold()
    if not rest.startswith(head[0].casefold()):
        return False
    pos = len(head[0])
    for chunk in head[1:]:
        pos = rest.find(chunk.casefold(), pos)
        if pos < 0:
            return False
        pos += len(chunk)
    return True


def _chunks(token: str) -> list[str]:
    """ "YiL" -> ["Yi", "L"], "Q.M.L." -> ["Q", "M", "L"]: a new chunk at each capital."""
    chunks: list[str] = []
    for ch in re.sub(r"(?<=\.)[a-z](?=\.)", "", token):  # drop particles: "F.d.S.N." -> F, S, N
        if ch.isalpha():
            if ch.isupper() or not chunks:
                chunks.append(ch)
            else:
                chunks[-1] += ch
    return chunks


def resolve_initials(token: str, authors: list[Author]) -> int | None:
    """Index of the one author whose initials `token` spells, or None if none or several do.

    Orders are tried in turn, most usual first: given then surname, surname then given, first given
    name plus surname, initials from a one-word given name; then particles as lower-case initials
    ("JvdB" for Jan van der Berg), the surname without particles ("CL" for Chiara De Luca), and the first surname word,
    with or without a particle ("JG" for José García López, "AA" for Anna Al Bell).
    The first order any author fits decides, so "L.H." is Liang Hong even when
    Hao Leng fits surname-first.
    """
    hits = _initials_candidates(token, authors)
    return hits[0] if len(hits) == 1 else None


def _initials_candidates(token: str, authors: list[Author]) -> list[int]:
    chunks = _chunks(token)
    if not chunks:
        return []
    # Without diacritics only when no author fits as written: folded, "ŞY" for Şilan Yavuz fits Sema Y. too.
    hits = _hits(chunks, [_name_parts(a) for a in authors])
    if not hits:
        folded = [_fold(c) for c in chunks]
        # Nothing to fold on either side: the second pass would only repeat the first.
        if folded != chunks or any(_folded_parts(a) != _name_parts(a) for a in authors):
            hits = _hits(folded, [_folded_parts(a) for a in authors])
    return hits


def _hits(chunks: list[str], parts: list[tuple[Parts, Parts, Parts, Parts]]) -> list[int]:
    """Authors fitting the first order in `resolve_initials` that any author fits."""
    letters = "".join(chunks)
    tiers = (
        lambda g, s, w, c: (bool(s) or not w) and _fits(chunks, g + s),
        lambda g, s, w, c: (bool(s) or not w) and _fits(chunks, s + g),
        lambda g, s, w, c: (bool(s) or not w) and _fits(chunks, g[:1] + s),
        lambda g, s, w, c: _fits_loosely(chunks, g, s),
        lambda g, s, w, c: letters == "".join(p[0] for p in g + w) or (len(s) < len(w) and _fits(chunks, g + w)),
        lambda g, s, w, c: _fits(chunks, g + c),
        lambda g, s, w, c: _fits(chunks, g + c[:1]) or _fits(chunks, g[:1] + c[:1]),
        lambda g, s, w, c: bool(w) and w[0] != c[0] and (_fits(chunks, g + w[:1]) or _fits(chunks, g[:1] + w[:1])),
    )
    for fits in tiers:
        if hits := [i for i, p in enumerate(parts) if fits(*p)]:
            return hits
    return []


def _mask(text: str, spans: list[tuple[int, int]]) -> str:
    """`text` with each (start, end) span, in order and apart, as spaces: one copy, however many spans."""
    if not spans:
        return text
    parts, at = [], 0
    for start, end in spans:
        parts += [text[at:start], " " * (end - start)]
        at = end
    return "".join([*parts, text[at:]])


def _given_spellings(given: str) -> set[str]:
    """Given names as written, with or without dots on initials, or shortened to the first full name."""
    words = given.split()
    if len(words) < 2:
        return {given}
    dotted = " ".join(w + "." if len(w) == 1 and w.isalpha() else w for w in words)
    bare = " ".join(w.rstrip(".") if len(w.rstrip(".")) == 1 else w for w in words)
    spellings = {given, dotted, bare}
    if len(words[0].rstrip(".")) > 1:
        spellings.add(words[0])
    return spellings


def _one_surname_word(author: Author) -> set[str]:
    """Reserve each part of a compound surname so another author cannot claim an ambiguous spelling."""
    _, _, parts, _ = _name_parts(author)
    if len(parts) < 2 or not author.given:
        return set()
    return {clean(f"{g} {w}") for g in _given_spellings(author.given) for w in parts}


def _shorter_names(author: Author) -> set[str]:
    """Full names that leave out some given names or change their dots, e.g. "Eman Younis"."""
    if not author.surname:
        return set()
    return {clean(f"{g} {author.surname}") for g in _given_spellings(author.given)} - {clean(author.name)}


def _name_variants(author: Author) -> tuple[set[str], set[str]]:
    """Full names, matched in any case: "Ann Smith", "Smith Ann", "Smith, Ann". And initials forms,
    matched as written: Vancouver style "Smith AB" / "Smith A.B." / "Smith, A.B.", initials first
    "AB Smith" / "A.B. Smith" (Life Science Alliance), and hyphenated given names as "Kim J-H" or
    "J.-H. Kim"."""
    surname, given = author.surname, author.given
    if not surname:
        return set(), set()
    names = {author.name, f"{surname} {given}", f"{surname}, {given}"} if given else {surname}
    initials = "".join(g[0] for g in _name_parts(author)[0])
    hyphened = ["-".join(p[0] for p in word.split("-") if p) for word in given.split()]
    dotted = "".join(f"{h.replace('-', '.-')}." for h in hyphened)
    forms = {initials, f"{'.'.join(initials)}.", "".join(hyphened), dotted}
    short = {v for f in forms if f.strip(".") for v in (f"{surname} {f}", f"{surname}, {f}", f"{f} {surname}")}
    return {clean(v) for v in names}, {clean(v) for v in short}


_AFTER_INITIAL_RE = re.compile(rf"(?<!\w){_U}(?:\.|\.? - )$")
_CAPITAL_RE = re.compile(_U)
_COLON_RE = re.compile(r"\s*:")
_APPOSITION_RE = re.compile(r"\s*[(,]\s*(?:authors? [0-9]+\s*[-\u2013]\s*[0-9]+\s*:\s*)?", re.IGNORECASE)
_NEW_CLAUSE_WORD_RE = re.compile(r"\b(?:under|by|with|from)\b")
_EXCEPTED_RE = re.compile(r"\s*(?:excepted|excluded|aside)\b")
_UNDER_RE = re.compile(r"\bunder\s+(?:the\s+)?(?:\w+\s+)?$", re.IGNORECASE)
_OF_RE = re.compile(r"\s+of\s+", re.IGNORECASE)
# Not a role pattern: that would move the census role counts and style detection.
_SUPERVISED_BY_RE = re.compile(r"\bsupervised\s+by\s+", re.IGNORECASE)
_LIST_JOIN_RE = re.compile(r"\s*(?:,(?:\s*and\b)?|and\b)\s*", re.IGNORECASE)  # a comma or "and", not a full stop
_SEMICOLON_AND_RE = re.compile(r";\s*and\s+")
_LIST_END_RE = re.compile(r"\s*(?:[;.]|$)")
_CLAUSE_STOP_RE = re.compile(r"[;.]")
_SPACE_RE = re.compile(r"\s+")
# "Writing, review, and editing" or "writing review editing" without a dash: review and editing, plus the
# original draft unless the statement names someone for it. Stands in for the slug until the end of a parse.
_EITHER = "writing"
_EITHER_RE = re.compile(r"writing(?! - | ?:)", re.IGNORECASE)


def _opens_with_name(lead_in: str) -> bool:
    """Whether a clause opens with a name the parser did not recognise: "Dunn, C: writing". A capital
    between the last colon or semicolon and a closing colon; a scan, as a regex backtracks on long text."""
    colon = len(lead_in.rstrip()) - 1
    if colon < 0 or lead_in[colon] != ":":
        return False
    start = max(lead_in.rfind(":", 0, colon), lead_in.rfind(";", 0, colon)) + 1
    return _CAPITAL_RE.search(lead_in, start, colon) is not None


def _bracket_name_of(initials: str, name: str) -> bool:
    """Whether `name` is a full name whose initials are `initials`: "G.M." and "Giovanni Messina"."""
    words = [w for w in re.split(r"[\s-]+", name) if w]
    letters = "".join(c for c in initials if c.isalpha())
    return len(words) > 1 and "".join(w[0] for w in words).casefold() == letters.casefold()


def _bounded(text: str, start: int, end: int) -> bool:
    """No word character on either side of text[start:end], nor an initial and a dot or dash before it:
    "M. Li" is not inside "X.M. Li" or "X. - M. Li"."""
    return (
        (not start or not (text[start - 1].isalnum() or text[start - 1] == "_"))
        and not _AFTER_INITIAL_RE.search(text, max(0, start - 6), start)
        and (end == len(text) or not (text[end].isalnum() or text[end] == "_"))
    )


def _find(hay: str, needle: str, text: str):
    """Start of each occurrence of `needle` in `hay` (`text` or its `_lower`) bounded in `text`, left to
    right without overlaps."""
    start = hay.find(needle)
    while start >= 0:
        end = start + len(needle)
        if _bounded(text, start, end):
            yield start
            start = hay.find(needle, end)
        else:
            start = hay.find(needle, start + 1)


def _lower(text: str) -> str:
    """Lower case of the same length, so positions stay the same: the few characters that lower to two keep
    the first ("İ" to "i")."""
    lower = text.lower()
    return lower if len(lower) == len(text) else "".join(c.lower()[0] for c in text)


_NEXT_LETTER_RE = re.compile(r"\s*(?!and\b)([^\W\d_])")  # "and" continues a list; a lower-case word is a verb


def _verb_follows(text: str, pos: int) -> bool:
    letter = _NEXT_LETTER_RE.match(text, pos)
    return bool(letter and letter[1].islower())


def _clause_ends(text: str, mentions: list[tuple[int, int, str, int | str]], initials: re.Pattern[str]) -> list[int]:
    """Positions where one assignment clause ends: a semicolon; a full stop after a lower-case word
    ("draft. NZ:"); and a full stop after an author ("Nam KC. Data curation", "A.B. Methodology",
    "EF. AB is the guarantor"), but not "C.D.: writing", where the colon ties the author to the roles
    after it. `mentions` is sorted."""
    ends = [m.start() for m in re.finditer(";", text)]
    for m in re.finditer(r"\.(?=\s|$)", text):
        before = text[m.start() - 1] if m.start() else ""
        if before.islower() or before in ")]":
            ends.append(m.start())
    ordered = mentions
    for (_, end, kind, _), (start, nend, next_kind, next_value) in pairwise(ordered):
        if kind != "A":
            continue
        between = text[end:start]
        if (
            next_kind == "A"
            and next_value not in (ALL_AUTHORS, OTHER_AUTHORS)
            and _verb_follows(text, end)
            and re.search(r"\band\s*$", between)
            and not _AUTHOR_GAP_RE.fullmatch(between)
        ):
            ends.append(start - 1)
            continue
        gap = text[end - 1 : start]
        if "." not in gap or ":" in gap:
            continue
        if next_kind == "R":
            # A role after lower-case words ("E.B. contributed to the writing") belongs to the author, not a
            # new clause, unless they name someone else's part ("C.D. ran it under the supervision of E.F.").
            after = gap.partition(".")[2]
            if next((c for c in after if c.isalnum()), "").islower() and _NEW_CLAUSE_WORD_RE.search(after) is None:
                continue
        elif re.search(r"[,;]|\band\b", gap):
            # "A.B. Methodology" ends a role-first clause; "EF. AB is the guarantor" starts a new sentence,
            # unless a comma, semicolon or "and" joins the two authors ("C.D. and E.F.").
            continue
        elif gap == ". " and text[start + 1 : start + 2] == "." and not _verb_follows(text, nend):
            # Two initials with only ". " between them were one token before they were split ("M.S.B. D.K.;
            # ..."), unless a verb follows the second ("H.M. R.L. wrote ..." starts a sentence).
            continue
        ends.append(end)
    # Mentions and semicolons are looked up by position, so a long statement stays linear.
    starts = [s for s, _, _, _ in ordered]
    semicolons = [m.start() for m in re.finditer(";", text)]
    kept: list[int] = []
    for pos in sorted(ends):
        if not _joins(text, ordered, starts, semicolons, kept[-1] if kept else 0, pos, initials):
            kept.append(pos)
    return kept


type Mentions = list[tuple[int, int, str, int | str]]
_AUTHOR_GAP_RE = re.compile(r"(?:[\s.,]|\band\b)*")


def _joins(
    text: str,
    ordered: Mentions,
    starts: list[int],
    semicolons: list[int],
    start: int,
    pos: int,
    initials: re.Pattern[str],
) -> bool:
    """Whether the end at `pos` falls inside one clause after all, given the clause so far from `start`:
    a semicolon inside a list of authors ("T.A.R.-L., C.O.-P.; J.M.G.-R.: software"), or the full stop
    between a clause of roles and the initials that close it in a role-first statement ("Investigation,
    methodology. S.H.;"). `starts` holds the start of each of `ordered`, `semicolons` their positions."""
    if text[pos] == ";":
        following = bisect_left(starts, pos + 1)
        if following == len(ordered) or ordered[following][2] != "A":
            return False
        # "methodology, Y.-C.Z.; and Y.D.;": "and" adds one last name to the list. Not "; and Y.D., software" or
        # "; and Y.D. wrote", which open a clause.
        and_ = _SEMICOLON_AND_RE.match(text, pos)
        end = ordered[following][1]
        if and_ and and_.end() == ordered[following][0]:
            if _LIST_END_RE.match(text, end):
                return True
            # In a role-first statement, a dotted name also ends it before a new clause ("; and N.Z. Methodology,
            # K.I."), but not before more names or "; and W.Z. Visualization.", which reads author first.
            # Spaces, not a colon, which takes the roles as the name's own; a blanked approval sentence leaves many.
            space = _SPACE_RE.match(text, end)
            if (
                ordered[0][2] == "R"
                and text[end - 1] == "."
                and space
                and _opens_clause(text, ordered, starts, space.end())
            ):
                return True
        return _only_authors(text, ordered, starts, start + 1 if start else 0, pos)
    # A dotted author can close a comma list before its shared verb.
    following = bisect_left(starts, pos + 1 if text[pos] == "." else pos)
    if (text[pos] == "." or (pos > 0 and text[pos - 1] == ".")) and following < len(ordered):
        s, e, kind, _ = ordered[following]
        if (
            kind == "A"
            and "." in text[s:e]
            and initials.fullmatch(text[s:e])
            and _verb_follows(text, e)
            and _AUTHOR_GAP_RE.fullmatch(text[pos + 1 if text[pos] == "." else pos : s])
            and _only_authors(text, ordered, starts, start, pos)
        ):
            first = bisect_left(starts, start)
            if any("," in text[ordered[i - 1][1] : ordered[i][0]] for i in range(first + 1, following)):
                return True
    # Role-first statements only: in "DP; wrote the original draft. PP; conceived ..." the initials open a clause.
    if text[pos] != "." or not ordered or ordered[0][2] != "R":
        return False
    i = bisect_left(starts, start)
    if i == len(ordered) or starts[i] >= pos:
        return False
    while i < len(ordered) and starts[i] < pos:
        if ordered[i][2] != "R":
            return False
        i += 1
    k = bisect_left(semicolons, pos)
    stop = semicolons[k] if k < len(semicolons) else len(text)
    if not _only_authors(text, ordered, starts, pos + 1, stop):
        return False
    # Only resolved initials close it: "editing. Sarah Macek;" or "MD;" opens the next clause.
    i = bisect_left(starts, pos + 1)
    while i < len(ordered) and starts[i] < stop:
        s, e, _, value = ordered[i]
        if value in (UNRESOLVED, ALL_AUTHORS, OTHER_AUTHORS) or not initials.fullmatch(text[s:e]):
            return False
        i += 1
    return True


def _opens_clause(text: str, ordered: Mentions, starts: list[int], pos: int) -> bool:
    """Whether a clause of a role-first statement opens at `pos`: roles before their names ("Methodology, K.I.",
    "Supervision: F.D.", "Methodology, Software, K.I.") or a sentence about all authors. Roles with no name
    before the next semicolon or full stop ("Methodology, Software.") are the last author's own."""
    if text.startswith("All ", pos):
        return True
    first = i = bisect_left(starts, pos)
    if i == len(ordered) or starts[i] != pos:
        return False
    while ordered[i][2] == "R":
        if i + 1 == len(ordered) or _CLAUSE_STOP_RE.search(text, ordered[i][1], ordered[i + 1][0]):
            return False
        i += 1
    # The loop stops at an author, the only other kind of mention.
    return i > first


def _only_authors(text: str, ordered: Mentions, starts: list[int], start: int, stop: int) -> bool:
    """Whether text[start:stop] names authors and holds nothing else but commas, "and", full stops and spaces:
    "S.A.D. and M.R. conceptualized the project;" or "Funding was acquired by H.-J.L." is a sentence."""
    i = bisect_left(starts, start)
    if i == len(ordered) or starts[i] >= stop:
        return False
    at = start
    while i < len(ordered) and starts[i] < stop:
        s, e, kind, _ = ordered[i]
        if kind != "A" or not _AUTHOR_GAP_RE.fullmatch(text[at:s]):
            return False
        at = e
        i += 1
    return bool(_AUTHOR_GAP_RE.fullmatch(text[at:stop]))


def parse_statement(text: str, authors: list[Author]) -> Parsed:
    """Role assignments in a free-text statement. Author indices refer to `authors`."""
    original = _APPROVAL_RE.sub(lambda m: " " * len(m.group()), clean(text))
    text = original
    parsed = Parsed()
    mentions: list[tuple[int, int, str, int | str]] = [
        (
            s,
            e,
            "R",
            _EITHER
            if slug == "writing-review-editing" and e - s > len(_EITHER) and _EITHER_RE.match(text, s)
            else slug,
        )
        for s, e, slug in find_roles(text)
    ]
    # Mask roles so their capitals ("Writing") are not read as initials.
    text = _mask(text, [(start, end) for start, end, _, _ in mentions])

    # Each spelling maps to every author it fits; one two authors share stays unresolved. Longest first,
    # and "Surname, Given" forms last, so they cannot take a name out of a list: "Ann Lee, Bo Wu".
    variants: dict[tuple[str, bool], set[int]] = {}
    for i, a in enumerate(authors):
        names, short = _name_variants(a)
        for v in names:
            variants.setdefault((_lower(v), True) if " " in v else (v, False), set()).add(i)
        for v in short:
            variants.setdefault((v, False), set()).add(i)
    # A shorter spelling is no author's own full name: "Wei Li" stays Wei Li though "Wei Xi Li" shortens to it.
    shorter: dict[tuple[str, bool], set[int]] = {}
    for i, a in enumerate(authors):
        for v in _shorter_names(a):
            if (key := (_lower(v), True)) not in variants:
                shorter.setdefault(key, set()).add(i)
    # Nor may it equal a shortened form of another author's compound surname: "Ana Silva" for "Ana Maria" Silva
    # and "Ana" "Silva Costa" stays unresolved.
    blocked = {_lower(v) for a in authors for v in _one_surname_word(a)}
    variants.update({k: h for k, h in shorter.items() if k[0] not in blocked})
    bracket_names: dict[int, tuple[int, int, int]] = {}
    lower = _lower(text)
    for (needle, any_case), hits in sorted(variants.items(), key=lambda kv: ("," in kv[0][0], -len(kv[0][0]), kv[0])):
        spans = [(start, start + len(needle)) for start in _find(lower if any_case else text, needle, text)]
        for start, end in spans:
            if len(hits) == 1:
                author = next(iter(hits))
                if original[start - 2 : start] == " (" and original[end : end + 1] == ")":
                    bracket_names[start] = (len(mentions), end, author)
                mentions.append((start, end, "A", author))
            else:
                mentions.append((start, end, "A", UNRESOLVED))
                parsed.unresolved.append(text[start:end])
        text, lower = _mask(text, spans), _mask(lower, spans)
    spans = []
    for m in _ALL_RE.finditer(text):
        other = m.group(1) or m.group(2) or m.group(3)
        mentions.append((m.start(), m.end(), "A", OTHER_AUTHORS if other else ALL_AUTHORS))
        spans.append(m.span())
    text = _mask(text, spans)
    # One compact given name can supply several initials ("Qinming" -> "QM").
    maximum = max(6, max((sum(c.isalpha() for c in a.name) for a in authors), default=0))
    initials = _initials_re(maximum)
    resolved: dict[str, list[int]] = {}  # role-first statements repeat each author's initials per role
    pending = [(m.start(), m.end(), False) for m in initials.finditer(text)]
    pending.reverse()
    while pending:
        token_start, token_end, fragment = pending.pop()
        if fragment:
            while token_start < token_end and not text[token_start].isupper():
                token_start += 1
            while token_end > token_start and text[token_end - 1] in " -":
                token_end -= 1
        token = text[token_start:token_end]
        if not token:
            continue
        if not token[0].isupper():
            continue
        # "G.M. (Giovanni Messina)" names one person, even when the bare initials fit someone else.
        start = token_end + 2
        if bracket := bracket_names.get(start):
            index, end, author = bracket
            if _bracket_name_of(token, original[start:end]):
                mentions[index] = (token_start, end + 1, "A", author)
                continue
        if token not in resolved:
            resolved[token] = _initials_candidates(token, authors)
        hits = resolved[token]
        i = hits[0] if len(hits) == 1 else None
        if not hits and ". " in token:
            # "R.L. H.W." joins two people; "Q. M. L." is one. Split only when every part is a different author.
            cuts = [0, *(c.end() for c in re.finditer(r"\. ", token)), len(token)]
            parts = [(token_start + a, token[a:b].rstrip()) for a, b in pairwise(cuts)]
            ids = [resolve_initials(part, authors) for _, part in parts]
            if None not in ids and len(set(ids)) == len(ids):
                mentions.extend(
                    (at, at + len(part), "A", j) for (at, part), j in zip(parts, ids, strict=True) if j is not None
                )
                continue
        # Wide tokens can join a known author to unknown initials; retry complete smaller tokens.
        if not hits and not fragment and len(_chunks(token)) > 6:
            fragments = []
            at = token_start
            for part in _initials_re(6).finditer(text, token_start, token_end):
                if any(c.isupper() for c in text[at : part.start()]):
                    fragments.append((at, part.start(), True))
                fragments.append((*part.span(), True))
                at = part.end()
            if any(c.isupper() for c in text[at:token_end]):
                fragments.append((at, token_end, True))
            if fragments and any((a, b) != (token_start, token_end) for a, b, _ in fragments):
                pending.extend(reversed(fragments))
                continue
        if i is not None:
            mentions.append((token_start, token_end, "A", i))
        elif fragment or sum(c.isupper() for c in token) >= 2:
            mentions.append((token_start, token_end, "A", UNRESOLVED))
            parsed.unresolved.append(token)

    # "The remaining authors (C.D., E.F.)": names right after it say who it means, so it adds no one. Only
    # when the first is an author ("(UCL)", "PhD students" are not) and not an exception ("A.B. excepted").
    mentions.sort()
    mentions = [
        m
        for m, after in zip(mentions, [*mentions[1:], None], strict=False)
        if not (
            m[3] == OTHER_AUTHORS
            and after
            and after[2] == "A"
            and int(after[3]) >= 0
            and _APPOSITION_RE.fullmatch(original, m[1], after[0])
            and not _EXCEPTED_RE.match(original, after[1])
        )
    ]

    # "under the supervision of C.D." and "supervised by C.D.": the role is C.D.'s, not the subject's. The
    # names after it leave the clause so they do not pair with its other roles; a name that is no author
    # leaves no one with it. Clause ends are found with them still in, as a full stop after the last name
    # ends the clause.
    # "All other authors:" means everyone named before it, supervisors included, so that is read first.
    listed: dict[int, set[int | str]] = {}  # start of each "all other authors:" -> the authors named before it
    named: set[int | str] = set()
    for start, end, kind, value in mentions:
        if value == OTHER_AUTHORS and _COLON_RE.match(original, end):
            listed[start] = set(named)
        if kind == "A":
            named.add(value)
    ends = _clause_ends(original, mentions, initials)
    supervised_by = {m.end() for m in _SUPERVISED_BY_RE.finditer(original)}  # where the names after it start
    if supervised_by or any(kind == "R" and value == "supervision" for _, _, kind, value in mentions):
        kept_mentions: list[tuple[int, int, str, int | str]] = []
        skip = 0
        for n, mention in enumerate(mentions):
            start, end, kind, value = mention
            if n < skip:
                continue
            of = _OF_RE.match(original, end) if value == "supervision" and kind == "R" else None
            if of and _UNDER_RE.search(original[max(0, start - 40) : start]):
                open_, skip = of.end(), n + 1
            elif kind == "A" and start in supervised_by:
                open_, skip = start, n
            else:
                kept_mentions.append(mention)
                continue
            at = open_
            while (
                skip < len(mentions)
                and mentions[skip][2] == "A"
                and (_LIST_JOIN_RE.fullmatch(original, at, mentions[skip][0]) or at == open_ == mentions[skip][0])
                # A later name with a verb after it is the next clause's subject: "of A.B. and G.H. wrote ...".
                and (at == open_ or not _verb_follows(original, mentions[skip][1]))
            ):
                at = mentions[skip][1]
                if int(mentions[skip][3]) >= 0:
                    parsed.assignments.add((int(mentions[skip][3]), "supervision"))
                skip += 1
        mentions = kept_mentions

    clauses: dict[int, list[tuple[int, str, int | str]]] = {}
    for start, _, kind, value in mentions:
        clauses.setdefault(bisect_left(ends, start), []).append((start, kind, value))

    drafted = False
    previous_people: list[int | str] = []
    previous_paired: list[int | str] = []  # previous_people, if their clause gave them roles
    previous_against: list[int | str] | None = None  # what previous_people's "all other authors" was set against
    for k, clause in sorted(clauses.items()):
        runs: list[tuple[str, list[int | str]]] = []
        starts: list[int] = []
        for start, kind, value in clause:
            if runs and runs[-1][0] == kind:
                runs[-1][1].append(value)
            else:
                runs.append((kind, [value]))
                starts.append(start)
        # "A.B.: conceptualization; methodology": a clause of roles alone goes to the people before it,
        # unless it opens with a name the parser did not recognise.
        lead_in = text[ends[k - 1] if k else 0 : clause[0][0]]  # names found are masked
        against: dict[int, list[int | str]] = {}  # run -> what its "all other authors" was set against
        if [kind for kind, _ in runs] == ["R"] and previous_people and not _opens_with_name(lead_in):
            runs.insert(0, ("A", previous_people))
            starts.insert(0, -1)
            if previous_against is not None:
                against[0] = previous_against
        # A trailing run with no partner (authors named after the last roles) is dropped by zip.
        for n, (lead, follow) in enumerate(zip(runs[::2], runs[1::2], strict=False)):
            people, slugs = (lead[1], follow[1]) if lead[0] == "A" else (follow[1], lead[1])
            indices = [int(i) for i in people if int(i) >= 0]
            if ALL_AUTHORS in people or (OTHER_AUTHORS in people and indices):
                indices = range(len(authors))
            elif OTHER_AUTHORS in people:
                at = 2 * n if lead[0] == "A" else 2 * n + 1
                if starts[at] in listed:
                    before = list(listed[starts[at]])
                elif at >= 2:
                    before = against.get(at - 2, runs[at - 2][1])
                else:
                    before = previous_against if previous_against is not None else previous_paired
                indices = [] if ALL_AUTHORS in before else [i for i in range(len(authors)) if i not in before]
                # Later clauses see the authors it stands for, not the placeholder.
                runs[at] = ("A", list(indices))
                against[at] = before
            if "writing-original-draft" in slugs and (indices or UNRESOLVED in people):
                drafted = True
            parsed.assignments |= {(i, str(s)) for i in indices for s in slugs}
        people_runs = [n for n, (kind, _) in enumerate(runs) if kind == "A"]
        if people_runs:
            last = people_runs[-1]
            previous_people = runs[last][1]
            previous_paired = previous_people if last < len(runs) // 2 * 2 else []
            previous_against = against.get(last)
    if any(slug == _EITHER for _, slug in parsed.assignments):
        either = {i for i, slug in parsed.assignments if slug == _EITHER}
        slugs = ["writing-review-editing"] if drafted else ["writing-review-editing", "writing-original-draft"]
        parsed.assignments = {p for p in parsed.assignments if p[1] != _EITHER} | {
            (i, s) for i in either for s in slugs
        }
    return parsed
