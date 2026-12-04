import hashlib
import http.client
import json
from urllib.parse import parse_qs, urlsplit

import duckdb
import pytest

from census import byline, cli, openalex, store

A = byline.Author
O1 = "0000-0001-2345-6789"
O2 = "0000-0002-2345-6789"


@pytest.mark.parametrize(
    ("local", "remote", "expected"),
    [
        ([A("Ari Mora"), A("Bo Ito")], [A("Ari Mora"), A("Bo Ito")], ("same_order", [1, 2])),
        ([A("Ari Mora"), A("Bo Ito")], [A("bo ito"), A("Ari-Mora")], ("reordered", [2, 1])),
        ([A("Ari Mora", O1)], [A("Mora, Ari", O1)], ("same_order", [1])),
        ([A("Ari Mora", O1)], [A("Ari Mora", O2)], ("different_orcids", None)),
        ([A("Ari Mora")], [A("Bo Ito")], ("unresolved", None)),
        ([A("किरन")], [A("करन")], ("unresolved", None)),
        ([A("Ari Mora"), A("Ari Mora")], [A("Ari Mora"), A("Ari Mora")], ("unresolved", None)),
        ([A(""), A("")], [A(""), A("")], ("unresolved", None)),
        ([A("Ari Mora", O1), A("Bo Ito", O1)], [A("Ari Mora", O1), A("Bo Ito", O1)], ("unresolved", None)),
        ([A("Ari Mora")], [], ("different_count", None)),
    ],
)
def test_alignment(local, remote, expected):
    assert byline.align(local, remote) == expected


def work(doi, names, roles):
    return {
        "doi": doi,
        "is_authors_truncated": False,
        "authorships": [
            {
                "raw_author_name": name,
                "author": {"display_name": "Ari Mora", "orcid": f"https://orcid.org/{O1}"},
                "contributor_roles": [{"id": role} for role in rs],
            }
            for name, rs in zip(names, roles, strict=True)
        ],
    }


def test_audit_separates_identity_roles_and_live_drift(monkeypatch):
    doi = "10.0000/example"
    article = byline.Article("PMC1", doi, [A("Ari Mora"), A("Bo Ito")], {(2, "software")}, {(1, "software")})
    works = {doi: [work(doi, ["Bo Ito", "Ari Mora"], [["software"], []])]}
    monkeypatch.setattr(byline, "_lookup", lambda _: works)
    report = byline.audit([article])
    assert report["byline"] == {"reordered": 1}
    assert report["stable_role_articles"] == 1
    assert report["changed_role_articles"] == 1
    assert report["reassigned_pairs"] == 1
    assert report["shared_pairs_before"] == 0
    assert report["shared_pairs_after"] == 1
    works[doi][0]["authorships"][1]["contributor_roles"] = [{"id": "validation"}]
    assert byline.audit([article])["role_drift_articles"] == 1
    assert byline.audit([article])["changed_role_articles"] == 0
    works[doi].append(works[doi][0])
    assert byline.audit([article])["byline"] == {"ambiguous_work": 1}
    works.clear()
    assert byline.audit([article])["byline"] == {"no_exact_work": 1}


def test_audit_excludes_a_truncated_byline_even_when_the_prefix_matches(monkeypatch):
    doi = "10.0000/example"
    names = [f"Contributor {i}" for i in range(100)]
    pairs = {(1, "software")}
    article = byline.Article("PMC1", doi, [A(name) for name in names], pairs, pairs)
    listed = work(doi, names, [["software"], *([[]] * 99)])
    listed["is_authors_truncated"] = True
    monkeypatch.setattr(byline, "_lookup", lambda _: {doi: [listed]})

    report = byline.audit([article])

    assert report["byline"] == {"truncated_byline": 1}
    assert report["stable_role_articles"] == report["compared_role_articles"] == 0
    assert report["role_drift_articles"] == report["exact_articles_after"] == 0


def test_audit_remaps_by_raw_orcids_when_names_do_not_match(monkeypatch):
    doi = "10.0000/example"
    article = byline.Article("PMC1", doi, [A("Ari Mora", O1), A("Bo Ito", O2)], {(2, "software")}, {(1, "software")})
    listed = work(doi, ["Ito, Bo", "Mora, Ari"], [["software"], []])
    listed["authorships"][0]["raw_orcid"] = f"https://orcid.org/{O2}"
    listed["authorships"][1]["raw_orcid"] = O1
    monkeypatch.setattr(byline, "_lookup", lambda _: {doi: [listed]})

    report = byline.audit([article])

    assert report["byline"] == {"reordered": 1}
    assert report["exact_articles_before"] == 0
    assert report["exact_articles_after"] == 1


def test_frame_uses_valid_doi_multi_author_and_pinned_roles():
    with duckdb.connect() as con:
        con.execute(store.SCHEMA)
        con.execute(openalex.TABLE)
        con.execute("INSERT INTO meta VALUES ('openalex_roles_sha256', 'pinned')")
        for i, (n, doi, cache, source_n) in enumerate(
            [
                (2, "10.0000/example", "pinned", 2),
                (1, "10.0000/solo", "pinned", 1),
                (2, "10.0000/old", "old", 2),
                (2, "10.0000/different", "pinned", 3),
                (2, "10.0000/,bad", "pinned", 2),
                (2, "10.0000/no-local-role", "pinned", 2),
                (2, "10.0000/eligible-a", "pinned", 2),
                (2, "10.0000/eligible-b", "pinned", 2),
            ],
            1,
        ):
            pmcid = f"PMC{i}"
            con.execute(
                "INSERT INTO articles (pmcid, doi, style, authors, n_authors) VALUES (?, ?, 'jats4r', ?, ?)",
                [pmcid, doi, ["Ari Mora", "Bo Ito"][:n], n],
            )
            if i != 6:
                con.execute("INSERT INTO assignments VALUES (?, 1, 'validation')", [pmcid])
            con.execute("INSERT INTO openalex_assignments VALUES (?, 2, 'software', ?, ?)", [pmcid, source_n, cache])
        report, sample = byline.sample(con, 2)
    assert report["eligible_articles"] == 3
    assert report["sample_sha256"] == hashlib.sha256(b"PMC8\nPMC1").hexdigest()
    assert sample == [
        byline.Article(
            "PMC8", "10.0000/eligible-b", [A("Ari Mora"), A("Bo Ito")], {(1, "validation")}, {(2, "software")}
        ),
        byline.Article("PMC1", "10.0000/example", [A("Ari Mora"), A("Bo Ito")], {(1, "validation")}, {(2, "software")}),
    ]


def test_lookup_only_sends_public_dois_and_never_uses_a_key(monkeypatch):
    doi = "10.0000/example"
    exact = work("https://doi.org/" + doi, ["Ari Mora"], [["software"]])
    version = work("https://doi.org/" + doi + ".2", ["Bo Ito"], [["software"]])
    monkeypatch.setenv("OPENALEX_API_KEY", "not-sent")

    def get(url, **kwargs):
        assert parse_qs(urlsplit(url).query) == {
            "filter": ["doi:" + doi],
            "select": ["doi,authorships,is_authors_truncated"],
            "per-page": ["100"],
        }
        assert kwargs["give_up"] == {429}
        return json.dumps({"meta": {"count": 2}, "results": [exact, version]})

    monkeypatch.setattr(byline.net, "get", get)
    assert byline._lookup([doi, doi]) == {doi: [exact]}


def test_moved_roles_can_leave_the_position_set_unchanged(monkeypatch):
    doi = "10.0000/example"
    pairs = {(1, "software"), (2, "software")}
    article = byline.Article("PMC1", doi, [A("Ari Mora"), A("Bo Ito")], pairs, pairs)
    works = {doi: [work(doi, ["Bo Ito", "Ari Mora"], [["software"], ["software"]])]}
    monkeypatch.setattr(byline, "_lookup", lambda _: works)
    report = byline.audit([article])
    assert report["reassigned_pairs"] == 2
    assert report["changed_role_articles"] == 0
    assert report["exact_articles_before"] == report["exact_articles_after"] == 1


def test_cli_rejects_nonpositive_sample(capsys):
    with pytest.raises(SystemExit) as result:
        cli.main(["byline-audit", "--sample", "0"])
    assert result.value.code == 2
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "--sample: must be a positive integer" in captured.err


@pytest.mark.parametrize(
    ("response", "code"),
    [
        pytest.param(b'{"meta":{"count":0},"results":[]}', 0, id="empty-results"),
        pytest.param(TimeoutError(), 2, id="timeout"),
        pytest.param(b"{", 2, id="invalid-json"),
        pytest.param(b'{"meta":{"count":1},"results":[]}', 2, id="page-overflow"),
        pytest.param(b'{"meta":{"count":1},"results":null}', 2, id="malformed-results"),
        pytest.param(http.client.IncompleteRead(b"", 10), 2, id="incomplete-read"),
    ],
)
def test_cli_lookup_exit_code(tmp_path, monkeypatch, capsys, response, code):
    db = tmp_path / "census.duckdb"
    with duckdb.connect(str(db)):
        pass
    doi = "10.0000/example"
    article = byline.Article("PMC1", doi, [A("Ari Mora"), A("Bo Ito")], {(2, "software")}, {(1, "software")})
    monkeypatch.setattr(byline, "sample", lambda *_: ({}, [article]))

    def get(*args, **kwargs):
        if isinstance(response, Exception):
            raise response
        return response

    monkeypatch.setattr(byline.net, "get", get)
    assert cli.main(["byline-audit", "--db", str(db)]) == code
    captured = capsys.readouterr()
    if code == 0:
        assert json.loads(captured.out)["byline"] == {"no_exact_work": 1}
        assert captured.err == ""
    else:
        assert captured.out == ""
        assert len(captured.err.splitlines()) == 1
        assert "could not finish the byline audit" in captured.err
