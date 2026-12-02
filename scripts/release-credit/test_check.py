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


@pytest.mark.parametrize(
    ("filename", "key"),
    [
        ("CITATION.cff", "authors"),
        ("codemeta.json", "author"),
        (".zenodo.json", "creators"),
    ],
)
def test_one_missing_one_promoted(release, filename, key):
    root, review = release
    path = root / filename
    data = json.loads(path.read_text(encoding="utf-8"))
    data[key][1] = metadata_person(ACKNOWLEDGED, filename)
    write_json(path, data)
    assert {(filename, "missing-author"), (filename, "promoted-contributor")} <= codes(
        root, review
    )


def test_order_and_stale_version(release):
    root, review = release
    path = root / ".zenodo.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["creators"].reverse()
    data["version"] = "0.9.0"
    write_json(path, data)
    assert {
        (".zenodo.json", "author-order"),
        (".zenodo.json", "version-mismatch"),
    } <= codes(root, review)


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
