"""The demo projects and samples are gone. Their routes answer the normal 404, and a repository the sample feature once added to
someone's list is an ordinary repository of theirs: listed, never scanned until they scan it, with nothing pre-scanned."""

import pytest
from conftest import FRONT, sign_in, sql


@pytest.mark.parametrize(
    ("method", "path"),
    [("GET", "/demo/templates"), ("GET", "/demo/templates/flask/zip"), ("POST", "/demo/projects"), ("GET", "/samples"), ("POST", "/samples/00000000-0000-0000-0000-000000000000/open")],
)
def test_the_old_demo_and_sample_routes_are_not_found(client, method, path):
    sign_in(client, "no-demo-routes")
    r = client.request(method, path, headers=FRONT, json={} if method == "POST" else None)
    assert r.status_code == 404 and r.json() == {"detail": "Not Found"}


def test_a_repository_once_added_as_a_sample_loads_as_a_normal_repository(client):
    uid = sign_in(client, "no-demo-sample")
    rid = client.portal.call(
        sql,
        "insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private, description) "
        "values (gen_random_uuid(), :u, 'pasted', 'github', 'stamparm', 'dsvw', 'https://github.com/stamparm/dsvw', 'master', false, 'Pre-scanned sample') returning id",
        {"u": uid},
    )
    [repo] = client.get("/repos").json()["repos"]
    assert repo["id"] == str(rid) and repo["fullName"] == "stamparm/dsvw"
    findings = client.get(f"/repos/{rid}/findings").json()
    assert findings["findings"] == [] and findings["job"] is None and "prescanned" not in findings
    assert client.get(f"/repos/{rid}/reports").json() == {"reports": []}
    assert client.post(f"/repos/{rid}/reports", json={}, headers=FRONT).status_code == 409  # nothing to report until it is scanned
