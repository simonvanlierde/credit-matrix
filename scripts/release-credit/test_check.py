import json

import pytest
from check import audit, main, read_review

AUTHORS = ["Josiah Carberry", "Marie Skłodowska-Curie"]
ACKNOWLEDGED = "Antonie van Leeuwenhoek"
PEOPLE = {
    AUTHORS[0]: ("Josiah", "Carberry"),
    AUTHORS[1]: ("Marie", "Skłodowska-Curie"),
    ACKNOWLEDGED: ("Antonie", "van Leeuwenhoek"),
}
ORCID = "0000-0002-1825-0097"


def pick(name):
    result = {"name": name}
    if name == AUTHORS[0]:
        result["orcid"] = ORCID
    return result


def metadata_person(name, fmt):
    given, family = PEOPLE[name]
    if fmt == "CITATION.cff":
        result = {"given-names": given, "family-names": family}
        id_key = "orcid"
    elif fmt == "codemeta.json":
        result = {"@type": "Person", "givenName": given, "familyName": family}
        id_key = "@id"
    else:
        result = {"name": f"{family}, {given}"}
        id_key = "orcid"
    if name == AUTHORS[0]:
        result[id_key] = (
            f"https://orcid.org/{ORCID}" if fmt == "codemeta.json" else ORCID
        )
    return result


def write_json(path, data):
    path.write_text(json.dumps(data), encoding="utf-8")


@pytest.fixture
def release(tmp_path):
    reviewed = tmp_path / "review.json"
    write_json(
        reviewed,
        {
            "schema_version": 1,
            "release": "carberry-demo/v1.0.0",
            "version": "1.0.0",
            "authors": [pick(name) for name in AUTHORS],
            "acknowledged": [pick(ACKNOWLEDGED)],
        },
    )
    write_json(
        tmp_path / "CITATION.cff",
        {
            "cff-version": "1.2.0",
            "version": "1.0.0",
            "type": "software",
            "authors": [metadata_person(name, "CITATION.cff") for name in AUTHORS],
        },
    )
    write_json(
        tmp_path / "codemeta.json",
        {
            "@context": "https://w3id.org/codemeta/3.0",
            "@type": "SoftwareSourceCode",
            "version": "1.0.0",
            "author": [metadata_person(name, "codemeta.json") for name in AUTHORS],
            "contributor": [metadata_person(ACKNOWLEDGED, "codemeta.json")],
        },
    )
    write_json(
        tmp_path / ".zenodo.json",
        {
            "version": "1.0.0",
            "upload_type": "software",
            "creators": [metadata_person(name, ".zenodo.json") for name in AUTHORS],
            "contributors": [
                metadata_person(ACKNOWLEDGED, ".zenodo.json") | {"type": "Other"}
            ],
        },
    )
    return tmp_path, reviewed


def codes(root, review):
    return {(r.file, r.code) for r in audit(root, read_review(review))}


def test_passing_release_and_no_writes(release):
    root, review = release
    before = {p.name: p.read_bytes() for p in root.iterdir()}
    assert main([str(root), str(review)]) == 0
    assert {p.name: p.read_bytes() for p in root.iterdir()} == before
    assert codes(root, review) == {("CITATION.cff", "unsupported-acknowledgements")}


AUTHOR_FIELDS = [
    ("CITATION.cff", "authors"),
    ("codemeta.json", "author"),
    (".zenodo.json", "creators"),
]


@pytest.mark.parametrize(("filename", "key"), AUTHOR_FIELDS)
def test_one_missing_one_promoted(release, filename, key):
    root, review = release
    path = root / filename
    data = json.loads(path.read_text(encoding="utf-8"))
    data[key][1] = metadata_person(ACKNOWLEDGED, filename)
    write_json(path, data)
    assert {(filename, "missing-author"), (filename, "promoted-contributor")} <= codes(
        root, review
    )
    assert main([str(root), str(review)]) == 1


@pytest.mark.parametrize(
    ("filename", "key", "entry"),
    [
        (*AUTHOR_FIELDS[0], {"affiliation": "Unknown"}),
        (*AUTHOR_FIELDS[1], {"affiliation": "Unknown"}),
        (*AUTHOR_FIELDS[2], {"affiliation": "Unknown"}),
        (*AUTHOR_FIELDS[1], {"@id": "https://example.org/other-person"}),
    ],
)
def test_extra_unreadable_author_does_not_pass(release, filename, key, entry, capsys):
    root, review = release
    path = root / filename
    data = json.loads(path.read_text(encoding="utf-8"))
    data[key].insert(1, entry)
    write_json(path, data)
    assert main([str(root), str(review)]) == 3
    assert f"{filename}: {key}[2]" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("filename", "key", "entity"),
    [
        (*AUTHOR_FIELDS[0], {"name": AUTHORS[1]}),
        (*AUTHOR_FIELDS[1], {"@type": "Organization", "name": AUTHORS[1]}),
        (
            *AUTHOR_FIELDS[1],
            {"@type": ["https://schema.org/Organization"], "name": AUTHORS[1]},
        ),
    ],
)
def test_organization_cannot_stand_in_for_a_person(release, filename, key, entity):
    root, review = release
    path = root / filename
    data = json.loads(path.read_text(encoding="utf-8"))
    data[key][1] = entity
    write_json(path, data)
    assert (filename, "extra-author") in codes(root, review)
    assert main([str(root), str(review)]) == 1


def test_codemeta_role_annotation_is_not_an_extra_author(release):
    root, review = release
    path = root / "codemeta.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["author"].append(
        {
            "@type": "Role",
            "roleName": "Software",
            "schema:author": f"https://orcid.org/{ORCID}",
        }
    )
    write_json(path, data)
    assert ("codemeta.json", "role-details-not-checked") in codes(root, review)
    assert main([str(root), str(review)]) == 0


@pytest.mark.parametrize(("filename", "key"), AUTHOR_FIELDS)
@pytest.mark.parametrize("change", ["order", "version"])
def test_order_and_version_disagree_independently(release, filename, key, change):
    root, review = release
    path = root / filename
    data = json.loads(path.read_text(encoding="utf-8"))
    if change == "order":
        data[key].reverse()
        code = "author-order"
    else:
        data["version"] = "0.9.0"
        code = "version-mismatch"
    write_json(path, data)
    assert (filename, code) in codes(root, review)
    assert main([str(root), str(review)]) == 1


def test_bad_input_is_not_a_credit_disagreement(release, capsys):
    root, review = release
    (root / ".zenodo.json").unlink()
    assert main([str(root), str(review)]) == 3
    assert ".zenodo.json" in capsys.readouterr().err


def test_plain_name_does_not_replace_a_conflicting_id(release):
    root, review = release
    path = root / "CITATION.cff"
    data = json.loads(path.read_text(encoding="utf-8"))
    # Move the known ID to the other name. No invented ORCID is needed.
    data["authors"][1]["orcid"] = data["authors"][0].pop("orcid")
    write_json(path, data)
    assert ("CITATION.cff", "orcid-name-mismatch") in codes(root, review)


@pytest.mark.parametrize(
    ("filename", "key"),
    [("codemeta.json", "contributor"), (".zenodo.json", "contributors")],
)
def test_acknowledgements_can_be_recorded_in_release_notes(release, filename, key):
    root, review = release
    path = root / filename
    data = json.loads(path.read_text(encoding="utf-8"))
    data.pop(key)
    write_json(path, data)
    findings = [
        item for item in audit(root, read_review(review)) if item.file == filename
    ]
    assert [(item.code, item.blocking) for item in findings] == [
        ("missing-contributor", False)
    ]
    assert main([str(root), str(review)]) == 0
