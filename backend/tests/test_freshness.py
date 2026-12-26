"""Live GitHub freshness: the workspace says which commit it shows and how far the branch has moved, reads the head with an
ETag (an unchanged branch costs a 304), stays honest when GitHub limits requests or rejects the token, starts "Update to
latest" by itself after Refresh sees a CodeVision fix merged (a setting, on by default), and the update carries the security
findings over by fingerprint without pretending the security engine ran. GitHub is faked; nothing reaches the network."""

import json
import time

import httpx
import pytest
from ai_helpers import TOKEN, approve_fix, build_world, fix_reply, post, use_github, use_model
from conftest import FRONT, sql
from test_incremental import findings_of, repo  # noqa: F401 - the fixture of the incremental scan tests

from app import freshness, github, pipeline

SCANNED = "abc1234def5678"  # build_world's scan


class FreshGitHub:
    """A GitHub that knows a branch head (with an ETag), a comparison and one file, and can rate-limit or reject the token."""

    def __init__(self, head: str = SCANNED, private: bool = False):
        self.head, self.private = head, private
        self.calls: list[tuple[str, str | None, str | None]] = []  # (path, If-None-Match, Authorization)
        self.commits: list[dict] = []
        self.files: list[dict] = []
        self.limited = False
        self.reject_token = False
        self.latest = "print('new')\n"

    def etag(self) -> str:
        return f'W/"{self.head}"'

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        auth = request.headers.get("authorization")
        self.calls.append((path, request.headers.get("if-none-match"), auth))
        if self.limited:
            return httpx.Response(403, json={"message": "API rate limit exceeded"}, headers={"x-ratelimit-remaining": "0", "x-ratelimit-reset": str(int(time.time()) + 600)})
        if self.reject_token and auth:
            return httpx.Response(401, json={"message": "Bad credentials"})
        if self.private and not auth:
            return httpx.Response(404, json={"message": "Not Found"})
        base = "/repos/octo/tiny"
        if path == f"{base}/branches/main":
            if request.headers.get("if-none-match") == self.etag():
                return httpx.Response(304)
            return httpx.Response(200, json={"name": "main", "commit": {"sha": self.head}}, headers={"etag": self.etag()})
        if path.startswith(f"{base}/compare/"):
            return httpx.Response(200, json={"status": "ahead", "ahead_by": len(self.commits), "behind_by": 0, "commits": self.commits, "files": self.files})
        if path == f"{base}/git/ref/heads/main":
            return httpx.Response(200, json={"object": {"sha": self.head}})
        if path == f"{base}/contents/app.py":
            import base64
            return httpx.Response(200, json={"type": "file", "encoding": "base64", "size": len(self.latest), "content": base64.b64encode(self.latest.encode()).decode(), "sha": "b1"})
        return httpx.Response(404, json={"message": "Not Found"})


@pytest.fixture
def fake(monkeypatch):
    gh = FreshGitHub()
    monkeypatch.setattr(github, "transport", httpx.MockTransport(gh))
    monkeypatch.setattr(freshness, "_heads", {})
    monkeypatch.setattr(freshness, "_compares", {})
    monkeypatch.setattr(freshness, "_limited", {})
    return gh


def fresh(client, world) -> dict:
    r = client.get(f"/repos/{world.repo_id}/freshness")
    assert r.status_code == 200, r.text
    return r.json()


def test_head_unchanged_is_current_and_the_next_check_costs_a_304(client, tmp_path, fake):
    world = build_world(client, tmp_path)
    first = fresh(client, world)
    assert (first["state"], first["scanned"], first["head"], first["branch"]) == ("current", SCANNED[:7], SCANNED[:7], "main")
    again = fresh(client, world)
    assert again["state"] == "current"
    branch_calls = [c for c in fake.calls if c[0].endswith("/branches/main")]
    assert branch_calls[0][1] is None and branch_calls[1][1] == fake.etag()  # the second ask carries the ETag: GitHub answers 304
    assert not any("/compare/" in c[0] for c in fake.calls)  # nothing to compare


def test_head_moved_says_how_far_ahead_and_names_the_merged_fix_pull_request(client, tmp_path, fake):
    world = build_world(client, tmp_path)
    client.portal.call(sql, "insert into fix_suggestions (id, finding_id, file_path, diff, status, pr_number, pr_url) values (gen_random_uuid(), :f, 'app.py', 'x', 'pr_opened', 7, 'https://github.com/octo/tiny/pull/7')", {"f": world.finding_id})
    fake.head = "fff9999eee8888"
    fake.commits = [
        {"sha": "c1", "commit": {"message": "Tidy the README"}},
        {"sha": "c2", "commit": {"message": "Merge pull request #7 from octo/codevision/fix-1a2b3c4d\n\nFix: SQL built from user input"}},
        {"sha": "c3", "commit": {"message": "Bump version (#12)"}},  # #12 is not a CodeVision fix
    ]
    fake.files = [{"filename": "app.py", "status": "modified"}, {"filename": "README.md", "status": "modified"}]
    out = fresh(client, world)
    assert (out["state"], out["scanned"], out["head"], out["ahead"]) == ("behind", SCANNED[:7], "fff9999", 3)
    assert out["fixPrs"] == [{"number": 7, "url": "https://github.com/octo/tiny/pull/7"}]
    assert out["changedFiles"] == ["app.py", "README.md"]
    fresh(client, world)
    assert sum("/compare/" in c[0] for c in fake.calls) == 1  # a comparison of two commits never changes: asked once


def test_a_rate_limit_says_when_and_github_is_not_asked_again_until_then(client, tmp_path, fake):
    world = build_world(client, tmp_path)
    fake.limited = True
    out = fresh(client, world)
    assert out["state"] == "rate_limited" and out["retryAt"]
    asked = len(fake.calls)
    fake.limited = False
    assert fresh(client, world)["state"] == "rate_limited"
    assert len(fake.calls) == asked  # waits for the reset GitHub named


def test_a_private_repository_is_read_with_the_users_token_on_the_server_only(client, tmp_path, fake):
    world = build_world(client, tmp_path, private=True)
    fake.private = True
    fake.head = "fff9999eee8888"
    fake.commits = [{"sha": "c1", "commit": {"message": "work"}}]
    r = client.get(f"/repos/{world.repo_id}/freshness")
    assert r.json()["state"] == "behind"
    assert all(auth == f"Bearer {TOKEN}" for _, _, auth in fake.calls)
    assert TOKEN not in r.text


def test_a_revoked_token_says_reconnect_honestly(client, tmp_path, fake):
    world = build_world(client, tmp_path, private=True)
    fake.private, fake.reject_token = True, True
    out = fresh(client, world)
    assert out["state"] == "reconnect" and "Reconnect GitHub" in out["message"]
    assert "head" not in out  # nothing is guessed


def test_a_public_repository_is_still_read_without_a_revoked_token_and_says_reconnect(client, tmp_path, fake):
    world = build_world(client, tmp_path)
    fake.reject_token = True
    fake.head = "fff9999eee8888"
    out = fresh(client, world)
    assert out["state"] == "behind" and out["reconnect"] is True


def test_latest_file_is_read_only_and_masked_next_to_the_scanned_one(client, tmp_path, fake):
    world = build_world(client, tmp_path)
    fake.latest = 'KEY = "AKIAABCDEFGHIJKLMNOP"\nprint("new")\n'
    out = client.get(f"/repos/{world.repo_id}/latest-file", params={"path": "app.py"}).json()
    assert "AKIAABCDEFGHIJKLMNOP" not in out["latest"] and 'print("new")' in out["latest"]
    assert out["scanned"].startswith("import os") and out["scannedCommit"] == SCANNED[:7]
    assert client.get(f"/repos/{world.repo_id}/latest-file", params={"path": "../etc/passwd"}).status_code == 400


# ── Refresh sees the fix merged → Update to latest starts by itself ──────────


def merged_fix(client, monkeypatch, tmp_path, who: str):
    use_model(monkeypatch, fix_reply())
    gh = use_github(monkeypatch)
    world = build_world(client, tmp_path, who=who)
    fix = post(client, f"/findings/{world.finding_id}/fix").json()["fix"]
    opened = approve_fix(client, fix['id']).json()
    gh.merge(opened["prNumber"], gh.files["@" + opened["branch"]])
    return world, gh


def test_refresh_after_a_merged_fix_starts_the_update(client, monkeypatch, tmp_path):
    world, _ = merged_fix(client, monkeypatch, tmp_path, "auto-on")
    out = post(client, f"/repos/{world.repo_id}/fixes/refresh", {"force": True}).json()
    assert out["update"]["started"] is True and out["update"]["job"]["trigger"] == "update"
    assert out["update"]["job"]["engines"] == ["review"]
    again = post(client, f"/repos/{world.repo_id}/update").json()
    assert again["id"] == out["update"]["job"]["id"]  # one update at a time: the running one is followed


def test_the_setting_turns_the_automatic_update_off(client, monkeypatch, tmp_path):
    world, _ = merged_fix(client, monkeypatch, tmp_path, "auto-off")
    assert client.put("/settings", json={"autoUpdateAfterMerge": False}, headers=FRONT).status_code == 200
    out = post(client, f"/repos/{world.repo_id}/fixes/refresh", {"force": True}).json()
    assert out["update"] == {"started": False, "reason": "off"}
    assert client.portal.call(sql, "select count(*) from scan_jobs where repository_id = :r and trigger = 'update'", {"r": world.repo_id}) == 0
    # A finding is never Resolved by a merge or by starting an update: only a re-check says so.
    assert client.portal.call(sql, "select status from findings where id = :f", {"f": world.finding_id}) == "open"


# ── The update itself: an incremental scan that carries the security findings over ─────────


def test_the_update_reviews_changed_files_and_carries_security_findings_without_claiming_the_engine_ran(client, repo):  # noqa: F811
    rid, first = repo
    pipeline.run_scan(first)
    for path, line, snippet in (("src/util.js", 1, "export function parse(input) {"), ("src/app.py", 8, '    cur.execute(f"SELECT * FROM users WHERE id = {user_id}")')):
        client.portal.call(
            sql,
            "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, code_snippet, status, fingerprint) "
            "values (gen_random_uuid(), :j, 'security', 'injection', 'high', 'ai_suggestion', 'Sec in ' || :p, 'm', :p, :l, :l, 1, 10, :s, 'open', 'sec-' || :p)",
            {"j": first, "p": path, "l": line, "s": snippet},
        )
    client.portal.call(sql, "update scan_jobs set stages = jsonb_set(stages, '{security}', '{\"status\": \"done\", \"findings\": 2}') where id = :j", {"j": first})
    client.changed = ["src/app.py"]
    job = client.post(f"/repos/{rid}/update", headers=FRONT).json()
    assert job["trigger"] == "update" and job["engines"] == ["review"]
    pipeline.run_scan(job["id"])
    stages = json.loads(client.portal.call(sql, "select stages::text from scan_jobs where id = :j", {"j": job["id"]}))
    assert stages["security"]["status"] == "carried" and stages["security"]["findings"] == 2
    assert (stages["security"]["kept"], stages["security"]["unverified"]) == (1, 1)
    assert stages["review"]["changed"] == 1  # only the changed file went to the engine
    assert client.seen["engine"][-1] == ["src/app.py"]
    raws = {r["file_path"]: json.loads(r["raw"]) for r in json.loads(client.portal.call(sql, "select coalesce(json_agg(json_build_object('file_path', file_path, 'raw', raw::text)), '[]')::text from findings where scan_job_id = :j and engine = 'security'", {"j": job["id"]}))}
    assert "note" not in raws["src/util.js"]["carried"]  # unchanged: as it was
    assert "src/app.py changed since the scan" in raws["src/app.py"]["carried"]["note"]  # changed and no rule speaks for it: said, not hidden
    report = client.post(f"/repos/{rid}/reports", json={"scanId": job["id"]}, headers=FRONT).json()
    carried = next(x for x in report["notReviewed"]["stages"] if x["engine"] == "security")
    assert carried["status"] == "carried" and "didn't run on this update" in carried["message"]  # the report says so too
    listed = client.get(f"/repos/{rid}/findings").json()
    assert listed["job"]["analysis"] == "Code Review"  # the security engine did not run on this commit, and the label says so
    assert {f["title"] for f in findings_of(client, job["id"]) if f["title"].startswith("Sec in")} == {"Sec in src/util.js", "Sec in src/app.py"}
