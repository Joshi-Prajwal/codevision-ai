"""Every route, from the app's own route table: who may call it, and that one user can never reach another's objects.

The table is read from the running app, so a route added later is covered without touching this file: it must be signed in, it must
refuse a cross-site write, and given another user's ids it must answer 403 or 404 with none of their data. A route that needs an
exception has to be listed here, with its reason, and in docs/security/endpoint-inventory.md."""

import re
import typing
import uuid
from pathlib import Path

import pytest
from fastapi.routing import APIRoute, APIWebSocketRoute
from conftest import FRONT, sign_in, sql
from pydantic import BaseModel
from starlette.websockets import WebSocketDisconnect
from test_oneshot import build_ready, change_set

from app.config import settings
from app.main import app

INVENTORY = Path(__file__).resolve().parents[3] / "docs" / "security" / "endpoint-inventory.md"
PUBLIC = {  # reachable with no session, on purpose
    ("GET", "/healthz"): "a load balancer's check: says ok or not, nothing else",
    ("GET", "/health/live"): "the process answers: nothing else is asked",
    ("GET", "/auth/{provider}/login"): "starts a sign-in",
    ("GET", "/auth/{provider}/callback"): "ends a sign-in: checks the state bound to the browser",
    ("GET", "/auth/{provider}/connect"): "redirects to /login without a session",
    ("POST", "/auth/logout"): "ends the session it was sent with, if any (same-origin only)",
}
SECRET_WORDS = ("github_token", "fernet", "session_secret", "api_key", "provider_user_id")


def routes() -> list:
    out = []
    for r in app.routes:
        for inner in getattr(getattr(r, "original_router", None), "routes", [r]):
            out.append(inner)
    return out


def http_routes() -> list[tuple[str, str, APIRoute]]:
    return sorted(((m, r.path, r) for r in routes() if isinstance(r, APIRoute) for m in r.methods - {"HEAD", "OPTIONS"}), key=lambda x: x[:2])


def _deps(dependant) -> set[str]:
    found = set()
    for d in dependant.dependencies:
        found.add(getattr(d.call, "__name__", ""))
        found |= _deps(d)
    return found


def test_the_table_is_not_empty_and_every_route_is_in_the_inventory():
    table = http_routes()
    assert len(table) > 100
    text = INVENTORY.read_text(encoding="utf-8")
    missing = [f"{m} {p}" for m, p, _ in table if f"`{m} {p}`" not in text]
    missing += [f"WS {r.path}" for r in routes() if isinstance(r, APIWebSocketRoute) and f"`WS {r.path}`" not in text]
    assert not missing, f"routes not documented in docs/security/endpoint-inventory.md: {missing}"


def test_every_route_needs_a_session_unless_it_is_listed_with_a_reason():
    open_routes = [(m, p) for m, p, r in http_routes() if not ({"current_user", "admin_user"} & _deps(r.dependant))]
    assert sorted(open_routes) == sorted(PUBLIC)


def test_every_state_changing_route_refuses_a_cross_site_request():
    missing = [(m, p) for m, p, r in http_routes() if m in ("POST", "PUT", "PATCH", "DELETE") and "same_origin" not in _deps(r.dependant)]
    assert missing == []


def test_every_admin_route_is_admin_only():
    assert [p for m, p, r in http_routes() if p.startswith("/admin") and "admin_user" not in _deps(r.dependant)] == []


def _sample(annotation, name: str, ids: dict):
    origin = typing.get_origin(annotation)
    args = typing.get_args(annotation)
    if name == "repoId":
        return ids["repo"]
    if name == "targetId":
        return ids["fix"]
    if name == "changeSetId":
        return ids["set"]
    if annotation is uuid.UUID:
        return ids["repo"]
    if origin is typing.Literal:
        return args[0]
    if origin is typing.Annotated:
        return _sample(args[0], name, ids)
    if origin in (typing.Union, __import__("types").UnionType):
        return _sample(next(a for a in args if a is not type(None)), name, ids)
    if origin is list:
        return []
    if origin is dict:
        return {}
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        return body_of(annotation, ids)
    return {str: "x", bool: True, int: 1, float: 1.0}.get(annotation, "x")


def body_of(model: type[BaseModel], ids: dict) -> dict:
    out = {name: _sample(f.annotation, name, ids) for name, f in model.model_fields.items() if f.is_required()}
    if "confirm" in model.model_fields:
        out["confirm"] = True
    if "findingIds" in model.model_fields:
        out["findingIds"] = [ids["finding"]]
    if "message" in model.model_fields:
        out["message"] = "hello"
    return out


def request_for(method: str, path: str, route: APIRoute, ids: dict) -> tuple[str, dict]:
    url = path
    for key, value in {
        "repo_id": ids["repo"], "scan_id": ids["job"], "job_id": ids["job"], "finding_id": ids["finding"], "fix_id": ids["fix"], "report_id": ids["report"],
        "set_id": ids["set"], "session_id": ids["session"], "action_id": ids["action"], "upload_id": ids["upload"], "number": "1", "sha": "abc1234", "owner": "octo",
        "name": "tiny", "provider": "github", "feedback_id": ids["feedback"], "user_id": ids["user"],
    }.items():
        url = url.replace("{" + key + "}", value)
    assert "{" not in url, url
    kwargs: dict = {"headers": {**FRONT, "X-Confirm-Delete": "octo/tiny"}}
    if method in ("POST", "PUT", "PATCH") and route.body_field is not None:
        annotation = route.body_field.field_info.annotation if hasattr(route.body_field, "field_info") else route.body_field.type_
        inner = next((a for a in typing.get_args(annotation) if isinstance(a, type) and issubclass(a, BaseModel)), annotation)
        kwargs["json"] = body_of(inner, ids) if isinstance(inner, type) and issubclass(inner, BaseModel) else {}
    params = {"path": "app.py", "repoId": ids["repo"], "line": 1, "sha": "abc1234", "scan": ids["job"], "base": ids["job"], "target": ids["job"], "head": ids["job"], "a": ids["job"], "b": ids["job"], "ref": "main", "start": 1, "end": 1}
    kwargs["params"] = params
    return url, kwargs


@pytest.fixture
def two_users(client, monkeypatch, tmp_path):
    """User A with one of everything; the client is left signed in as B."""
    world, ids, _, _, sid, events = build_ready(client, monkeypatch, tmp_path, "matrix-a")
    cs = change_set(events)
    a_cookie = client.cookies.get("cv_session")
    call = client.portal.call
    fix = call(sql, "insert into fix_suggestions (id, finding_id, file_path, diff, status, summary, content_hash) values (gen_random_uuid(), :f, 'app.py', '@@ -1 +1 @@\n-a\n+b\n', 'suggested', 'MATRIX-A-SUMMARY', 'h') returning id", {"f": world.finding_id})
    client.post(f"/repos/{world.repo_id}/reports", json={}, headers=FRONT)
    report = call(sql, "select id from reports where scan_job_id = :j limit 1", {"j": world.job_id})
    feedback = call(sql, "insert into feedback (id, user_id, type, status, description) values (gen_random_uuid(), :u, 'bug', 'new', 'MATRIX-A-FEEDBACK') returning id", {"u": world.user_id})
    action = call(sql, "select id from agent_actions where session_id = :s limit 1", {"s": sid})
    upload = call(sql, "insert into sarif_uploads (id, user_id, repository_id, scan_job_id, github_id, commit_sha, ref, status, results) values (gen_random_uuid(), :u, :r, :j, 'g', 'abc1234', 'refs/heads/main', 'pending', 0) returning id", {"u": world.user_id, "r": world.repo_id, "j": world.job_id})
    objects = {
        "repo": world.repo_id, "job": world.job_id, "finding": world.finding_id, "fix": str(fix), "report": str(report), "set": cs["id"], "session": sid,
        "action": str(action or uuid.uuid4()), "upload": str(upload), "feedback": str(feedback), "user": world.user_id,
    }
    b_id = sign_in(client, "matrix-b", provider="github", gh_token="gho_" + "b" * 36, scopes="read:user,repo,user:email")
    yield client, objects, a_cookie, b_id
    call(sql, "delete from feedback where id = :f", {"f": feedback})


def test_user_b_gets_none_of_user_a_on_any_route(two_users):
    client, ids, _, _ = two_users
    leaks, reached = [], 0
    allowed_shapes = {
        ("DELETE", "/repos/{repo_id}"),  # idempotent: says nothing about whether the repository exists; checked below that it stays
    }
    for method, path, route in http_routes():
        if not re.search(r"\{(?!provider\}|owner\}|name\})", path) or path.startswith("/admin"):
            continue
        url, kwargs = request_for(method, path, route, ids)
        r = client.request(method, url, follow_redirects=False, **kwargs)
        reached += 1
        body = r.text
        bad = "MATRIX-A" in body or "SQL built from user input" in body or any(ids[k] in body for k in ("finding", "job", "fix") if r.status_code < 300)
        if (r.status_code not in (403, 404) or bad) and (method, path) not in allowed_shapes:
            leaks.append((method, path, r.status_code, body[:120]))
    assert reached > 70
    assert client.portal.call(sql, "select count(*) from repositories where id = :r", {"r": ids["repo"]}) == 1
    assert client.portal.call(sql, "select count(*) from scan_jobs where id = :j and status = 'done'", {"j": ids["job"]}) == 1
    assert not leaks, " ## ".join(f"{m} {p} {c} {b[:90]}" for m, p, c, b in leaks)


def test_a_body_that_names_a_object_of_a_is_refused_too(two_users):
    client, ids, _, _ = two_users
    assert client.post("/scans", json={"repoId": ids["repo"]}, headers=FRONT).status_code == 404
    for kind, target in (("fix", ids["fix"]), ("change_set", ids["set"]), ("working_copy", ids["repo"])):
        assert client.post("/approvals", json={"kind": kind, "targetId": target}, headers=FRONT).status_code == 404
    assert client.post("/agent/sessions", json={"repoId": ids["repo"]}, headers=FRONT).status_code == 404


def test_list_endpoints_hold_no_row_of_user_a(two_users):
    client, ids, _, _ = two_users
    for path in ("/repos", "/history", "/usage", "/usage/limits", "/account/export"):
        r = client.get(path)
        assert r.status_code == 200, path
        assert ids["repo"] not in r.text and ids["job"] not in r.text and "MATRIX-A" not in r.text, path
    assert client.get("/agent/sessions", params={"repoId": ids["repo"]}).json() == {"sessions": []}


def test_a_socket_of_user_b_gets_nothing_of_user_a(two_users):
    client, ids, _, _ = two_users
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(f"/ws/scans/{ids['job']}", headers=FRONT) as ws:
            ws.receive_json()
    with client.websocket_connect("/ws/queue", headers=FRONT) as ws:
        first = ws.receive_json()
        assert first["type"] == "snapshot" and first["repos"] == [] and first["queue"] == []
        ws.send_json({"type": "watch", "repoId": ids["repo"], "branch": "main", "visible": True})  # ignored: not B's repository


def test_a_socket_from_another_site_is_refused_with_a_valid_cookie(two_users):
    client, ids, cookie, _ = two_users
    client.cookies.set("cv_session", cookie)
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/queue", headers={"origin": "https://evil.example"}) as ws:
            ws.receive_json()


def test_a_normal_user_is_refused_every_admin_route_and_it_is_audited(two_users):
    client, ids, _, b_id = two_users
    refused = 0
    for method, path, route in http_routes():
        if not path.startswith("/admin"):
            continue
        url, kwargs = request_for(method, path, route, ids)
        assert client.request(method, url, **kwargs).status_code == 403, path
        refused += 1
    assert refused >= 12
    assert client.portal.call(sql, "select count(*) from audit_log where user_id = :u and action = 'admin.denied'", {"u": b_id}) == refused


def test_without_a_session_every_protected_route_answers_401(two_users):
    client, ids, _, _ = two_users
    client.cookies.clear()
    wrong = []
    for method, path, route in http_routes():
        if (method, path) in PUBLIC:
            continue
        url, kwargs = request_for(method, path, route, ids)
        r = client.request(method, url, **kwargs)
        if r.status_code != 401:
            wrong.append((method, path, r.status_code))
    assert wrong == []


def test_without_an_origin_every_write_is_refused_even_with_a_session(two_users):
    client, ids, cookie, _ = two_users
    client.cookies.set("cv_session", cookie)
    wrong = []
    for method, path, route in http_routes():
        if method not in ("POST", "PUT", "PATCH", "DELETE"):
            continue
        url, kwargs = request_for(method, path, route, ids)
        for origin in ({}, {"origin": "https://evil.example"}, {"origin": "null"}, {"origin": settings.frontend_url + ".evil.example"}):
            r = client.request(method, url, params=kwargs.get("params"), json=kwargs.get("json"), headers=origin)
            if r.status_code != 403:
                wrong.append((method, path, origin, r.status_code))
    assert wrong == []


def test_the_response_schemas_hold_no_secret_field(two_users):
    client, ids, _, _ = two_users
    for path in ("/auth/me", "/auth/identities", "/repos", "/account/export"):
        text = client.get(path).text.lower()
        assert not [w for w in SECRET_WORDS if w in text and not (path == "/account/export" and w == "provider_user_id")], path
    assert "github_scopes" not in client.get("/auth/me").text
