"""The 14 CRediT roles, keyed by the slug in their credit.niso.org URL, and how free text names them."""

import re

# Slug -> regex for the wording publishers use, matched case-insensitively on `clean`ed text. Only
# CRediT wording counts: "conceived the study" or "data analysis" stay unmatched, so prose statements
# show up as unparsed rather than guessed.
ROLE_PATTERNS: dict[str, str] = {
    "conceptualization": r"conceptuali[sz]ation",
    "data-curation": r"data curation",
    "formal-analysis": r"formal analys[ie]s",
    "funding-acquisition": r"funding acquisition",
    "investigation": r"investigation",
    "methodology": r"methodology",
    "project-administration": r"project administration",
    "resources": r"resources",
    "software": r"software",
    "supervision": r"supervision",
    "validation": r"validation",
    "visualization": r"visuali[sz]ation",
    # Bare "writing" only as a label, never "writing of the manuscript"; `find_roles` keeps it only beside
    # other CRediT wording.
    "writing-original-draft": r"(?:writing(?: ?- ?| ?: ?|,? ))?original draft(?: preparation)?"
    r"|writing(?:(?<=^writing)|(?<=[;:.,(]writing)|(?<=[;:.,(] writing))"
    r"(?! ?[,:]? ?(?:and )?(?:review|revision|edit|original))(?= ?(?:[,;:.)]|$))",
    # "Writing, review, and editing" and "writing review editing" also match; the statement parser decides
    # whether they include the original draft (`statement._EITHER`).
    "writing-review-editing": r"(?:writing(?: ?- ?| ?: ?|,? ))?(?:review(?:ing|ed)?|revision),? and edit(?:ing|ed)?"
    r"|writing,? review,? editing",
}
_BARE_WRITING = len("writing")

# One group per role, in ROLE_PATTERNS order; the patterns themselves capture nothing.
_SLUGS = list(ROLE_PATTERNS)
# The lookahead on the letters a role can start with skips the 14 branches at every other position: about
# 2.5 times faster on the corpus.
ROLE_RE = re.compile(
    "(?=[cdfimoprsvw])(?:" + "|".join(rf"(\b(?:{pattern})\b)" for pattern in ROLE_PATTERNS.values()) + ")",
    re.IGNORECASE,
)

# Terms prose rarely uses. "Supervision", "software" or "investigation" alone turn up in narrative
# statements ("under the supervision of NS") and ICMJE lists, which are not CRediT.
_DISTINCT = {
    "conceptualization",
    "data-curation",
    "formal-analysis",
    "funding-acquisition",
    "project-administration",
    "visualization",
    "writing-original-draft",
    "writing-review-editing",
}

_URL_RE = re.compile(r"credit\.niso\.org/contributor-roles/([a-z-]+)")
_DASHES = re.compile("\\s*[\\u2010-\\u2015\\u2212-]+\\s*")  # hyphen to horizontal bar, minus, ASCII hyphen
SPACES = re.compile(r"[\s\ufeff]+")


def clean(text: str) -> str:
    """One kind of dash, single spaces, "&" as "and". Keeps case, which initials need."""
    # Spaces collapse first: `_DASHES` takes quadratic time on a long run of spaces.
    text = _DASHES.sub(" - ", SPACES.sub(" ", text.replace("&", " and ")))
    return SPACES.sub(" ", text).strip()


def slug_from_url(url: str) -> str | None:
    """The role slug in a credit.niso.org role URL, or None for anything else."""
    match = _URL_RE.search(url)
    return match.group(1) if match and match.group(1) in ROLE_PATTERNS else None


def names_credit(text: str) -> bool:
    """Whether `clean`ed text uses CRediT's own vocabulary, not just a common word that is also a role."""
    return any(slug in _DISTINCT for _, _, slug in find_roles(text))


def find_roles(text: str) -> list[tuple[int, int, str]]:
    """(start, end, slug) for each role named in `clean`ed text, in order. Bare "writing" counts only in text
    that also uses CRediT's own wording: "data collection, writing, and revision" is an ICMJE-style list. Beside
    an explicit original draft, it means review and editing."""
    roles = [(m.start(), m.end(), _SLUGS[m.lastindex - 1]) for m in ROLE_RE.finditer(text) if m.lastindex]
    bare = [_bare(r) for r in roles]
    if any(bare) and not any(slug in _DISTINCT and not b for (_, _, slug), b in zip(roles, bare, strict=True)):
        return [r for r, b in zip(roles, bare, strict=True) if not b]
    if any(bare) and any(
        slug == "writing-original-draft" and not b for (_, _, slug), b in zip(roles, bare, strict=True)
    ):
        # Beside an explicit original draft, bare "writing" is the other writing role.
        return [
            (s, e, "writing-review-editing") if b else (s, e, slug) for (s, e, slug), b in zip(roles, bare, strict=True)
        ]
    return roles


def _bare(role: tuple[int, int, str]) -> bool:
    start, end, slug = role
    return slug == "writing-original-draft" and end - start == _BARE_WRITING
