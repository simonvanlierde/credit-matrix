# /// script
# requires-python = ">=3.13"
# dependencies = ["citesync==0.9.0"]
# ///
"""Compare release metadata with a decision already made by people."""

import argparse
import json
import re
import sys
from dataclasses import dataclass, replace
from pathlib import Path

from citesync.codecs import orcid_decode
from citesync.errors import CheckError, UnreadableError
from citesync.formats import (
    CITATION_FILES,
    Person,
    load,
    read_doc,
    role_entries,
    same_name,
)
from citesync.formats import (
    person as decode_person,
)
from citesync.mapping import Mapping, load_mapping

UNSAFE = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069\ud800-\udfff]")


@dataclass(frozen=True)
class Review:
    release: str
    version: str
    authors: tuple[Person, ...]
    acknowledged: tuple[Person, ...]


@dataclass(frozen=True)
class Finding:
    file: str
    code: str
    detail: str
    blocking: bool = True


def display(person: Person) -> str:
    name = person.name or "(no name)"
    return f"{name} [{person.orcid}]" if person.orcid else name


def required_text(value: object, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be a non-empty string")
    return value.strip()


def review_people(value: object, field: str) -> tuple[Person, ...]:
    if not isinstance(value, list):
        raise ValueError(f"{field} must be a list")
    result = []
    for n, item in enumerate(value, 1):
        if not isinstance(item, dict) or set(item) - {"name", "orcid"}:
            raise ValueError(f"{field}[{n}] must contain a name and optional ORCID")
        name = required_text(item.get("name"), f"{field}[{n}].name")
        orcid = orcid_decode(item.get("orcid"))
        if "orcid" in item and orcid is None:
            raise ValueError(f"{field}[{n}].orcid is not an ORCID")
        result.append(Person(name, orcid=orcid))
    return tuple(result)


def candidates(person: Person, reviewed: tuple[Person, ...]) -> list[int]:
    if person.organization:
        return []
    if person.orcid:
        by_id = [i for i, wanted in enumerate(reviewed) if wanted.orcid == person.orcid]
        if by_id:
            return by_id
    return [
        i
        for i, wanted in enumerate(reviewed)
        if not (wanted.orcid and person.orcid) and same_name(wanted, person)
    ]


def read_review(path: Path) -> Review:
    raw = json.loads(path.read_text(encoding="utf-8"))
    fields = {"schema_version", "release", "version", "authors", "acknowledged"}
    if (
        not isinstance(raw, dict)
        or set(raw) != fields
        or type(raw["schema_version"]) is not int
        or raw["schema_version"] != 1
    ):
        raise ValueError(
            f"{path}: expected review schema 1 with {', '.join(sorted(fields))}"
        )
    release = required_text(raw["release"], "release")
    version = required_text(raw["version"], "version")
    authors = review_people(raw["authors"], "authors")
    acknowledged = review_people(raw["acknowledged"], "acknowledged")
    if not authors:
        raise ValueError("authors must list at least one approved software author")
    all_people = authors + acknowledged
    if any(len(candidates(person, all_people)) != 1 for person in all_people):
        raise ValueError("the review lists a person more than once or in both groups")
    return Review(release, version, authors, acknowledged)


def compare_people(
    filename: str,
    observed: tuple[Person, ...],
    expected: tuple[Person, ...],
    other: tuple[Person, ...],
    *,
    term: str,
) -> list[Finding]:
    findings = []
    seen = []
    group = expected + other
    for person in observed:
        matches = candidates(person, group)
        label = display(person)
        if len(matches) > 1:
            findings.append(
                Finding(
                    filename,
                    "ambiguous-identity",
                    f"{term}: {label} matches multiple reviewed names",
                )
            )
        elif not matches:
            findings.append(Finding(filename, f"extra-{term}", label))
        else:
            index = matches[0]
            match = group[index]
            if not same_name(match, person):
                findings.append(
                    Finding(
                        filename, "orcid-name-mismatch", f"{label} vs {display(match)}"
                    )
                )
            elif match.orcid and not person.orcid:
                findings.append(
                    Finding(
                        filename,
                        "orcid-not-recorded",
                        f"{term}: {label} matches by name only",
                        False,
                    )
                )
            if index >= len(expected):
                code = (
                    "promoted-contributor"
                    if term == "author"
                    else "author-listed-as-contributor"
                )
                findings.append(Finding(filename, code, label))
            elif index in seen:
                findings.append(Finding(filename, f"duplicate-{term}", label))
            else:
                seen.append(index)
    for i, person in enumerate(expected):
        if i not in seen:
            findings.append(
                Finding(
                    filename,
                    f"missing-{term}",
                    display(person),
                    blocking=term == "author",
                )
            )
    if term == "author" and seen != sorted(seen):
        findings.append(
            Finding(
                filename, "author-order", "approved authors appear in a different order"
            )
        )
    return findings


def read_authors(root: Path, filename: str, mapping: Mapping) -> tuple[Person, ...]:
    """Read each author entry so an undecodable entry cannot disappear."""
    fmt = CITATION_FILES[filename]
    parent = mapping[fmt, "author"]
    if parent is None:
        raise UnreadableError(filename, "no author field in the metadata mapping")
    key = parent.removesuffix("[]")
    raw = load(root / filename, filename, mapping=mapping).get(key, [])
    if fmt == "codemeta" and isinstance(raw, dict):
        raw = [raw]
    if not isinstance(raw, list):
        raise UnreadableError(filename, f"{key} must list authors")
    roles = role_entries({key: raw}) if fmt == "codemeta" else []
    authors = []
    for index, entry in enumerate(raw, 1):
        if entry in roles:
            continue
        author = decode_person(fmt, entry, parent, mapping, "author")
        if author is None or author.name is None:
            raise UnreadableError(
                filename, f"{key}[{index}] has no readable author name"
            )
        if fmt == "codemeta" and isinstance(entry, dict):
            kind = entry.get("@type", entry.get("type"))
            types = kind if isinstance(kind, list) else [kind]
            if any(
                value
                in (
                    "Organization",
                    "schema:Organization",
                    "http://schema.org/Organization",
                    "https://schema.org/Organization",
                )
                for value in types
            ):
                author = replace(author, organization=True)
        authors.append(author)
    return tuple(authors)


def audit(root: Path, review: Review) -> list[Finding]:
    mapping = load_mapping()
    findings = []
    for filename in CITATION_FILES:
        doc = read_doc(root, filename, mapping)
        if doc.is_dataset:
            raise ValueError(
                f"{filename}: dataset metadata cannot stand in for the software release"
            )
        version = doc.record.get("version")
        if version != review.version:
            found = str(version) if version is not None else "(absent)"
            findings.append(
                Finding(
                    filename,
                    "version-mismatch",
                    f"{found}, approved version {review.version}",
                )
            )
        findings.extend(
            compare_people(
                filename,
                read_authors(root, filename, mapping),
                review.authors,
                review.acknowledged,
                term="author",
            )
        )
        if "contributor" in doc.slots:
            findings.extend(
                compare_people(
                    filename,
                    doc.record.get("contributor", ()),
                    review.acknowledged,
                    review.authors,
                    term="contributor",
                )
            )
        elif review.acknowledged:
            findings.append(
                Finding(
                    filename,
                    "unsupported-acknowledgements",
                    "no separate contributor field",
                    False,
                )
            )
        if doc.roles:
            findings.append(
                Finding(
                    filename,
                    "role-details-not-checked",
                    "compared people, not CodeMeta Role labels",
                    False,
                )
            )
    return findings


def safe(text: str) -> str:
    return UNSAFE.sub(lambda match: f"\\u{ord(match[0]):04x}", text)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check who a software release credits against a reviewed decision. Changes no files.",
        epilog="Exit codes: 0 no disagreement, 1 findings, 2 usage error, 3 could not check.",
        allow_abbrev=False,
    )
    parser.add_argument(
        "--version", action="version", version="release-credit-check 0.1.0"
    )
    parser.add_argument(
        "metadata_dir",
        type=Path,
        help="directory with CITATION.cff, codemeta.json and .zenodo.json",
    )
    parser.add_argument("review", type=Path, help="reviewed release credit JSON")
    args = parser.parse_args(argv)
    try:
        review = read_review(args.review)
        findings = audit(args.metadata_dir, review)
    except (OSError, ValueError, CheckError) as err:
        print(safe(f"error: cannot check release credit: {err}"), file=sys.stderr)
        return 3
    for finding in findings:
        level = "finding" if finding.blocking else "note"
        print(safe(f"{level}: {finding.file}: {finding.code}: {finding.detail}"))
    errors = sum(finding.blocking for finding in findings)
    notes = len(findings) - errors
    print(
        safe(f"{review.release}: checked 3 files, {errors} finding(s), {notes} note(s)")
    )
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
