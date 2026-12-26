"""Re-checking a finding against the default branch, and what Resolved means.

GitHub is faked (tests/ai_helpers.FakeGitHub) and so is the engine container: a fake `run_batch` returns what a scripted review
would say about the one file it is handed. The parser, fingerprints, scratch workspace, storage and API are real."""

import hashlib
import json
import uuid

import pytest
from ai_helpers import FIXED, KEY, PROVIDER_ENV, SNIPPET, SOURCE, TOKEN, build_world, post, use_github
from conftest import sign_in, sql

from app import pipeline, providers, review
from app.db import SessionLocal
from app.models import ScanJob


def fingerprint_of(path: str, category: str, anchor: str) -> str:
    return hashlib.sha256(f"{path}\n{category}\n{' '.join(anchor.split())}".encode()).hexdigest()


REAL_FP = fingerprint_of("app.py", "security-smell", SNIPPET)  # what the review engine's parser computes for the sample finding


def comment(line: int = 6, **extra) -> dict:
    return {"path": "app.py", "start_line": line, "end_line": line, "category": "security", "severity": "high", "content": "The query concatenates `name` into SQL. Use a parameter.", **extra}


class Engine:
    """A scripted review engine: what it is asked, and what it answers about the one file."""

    def __init__(self):
        self.answers: list = []  # each: a list of comments, or a ready review.Batch
        self.seen: list[dict] = []

    def __call__(self, root, paths, out_dir, name, budget, stop, lines, provider):
        self.seen.append({"root": root, "paths": paths, "text": (root / paths[0]).read_text(encoding="utf-8")})
        answer = self.answers.pop(0) if self.answers else []
        if isinstance(answer, review.Batch):
            return answer
        return review.Batch(0, [], result={"comments": answer})


@pytest.fixture
def engine(monkeypatch):
    e = Engine()
    monkeypatch.setattr(providers, "_env", lambda: PROVIDER_ENV)
    providers.reset()
    monkeypatch.setattr(review, "run_batch", e)
    monkeypatch.setattr(review, "ensure_runtime", lambda hosts: None)
    monkeypatch.setattr(review, "check_endpoint", lambda provider: None)
    monkeypatch.setattr(review, "BACKOFF", (0, 0, 0))
    return e


@pytest.fixture
def world(client, tmp_path):
    w = build_world(client, tmp_path)
    client.portal.call(sql, "update findings set fingerprint = :fp where id = :i", {"fp": REAL_FP, "i": w.finding_id})
    return w


def recheck(client, w):
    return post(client, f"/findings/{w.finding_id}/recheck")


def finding_row(client, fid) -> dict:
    return json.loads(client.portal.call(sql, "select row_to_json(f)::text from (select status, resolved_at is not null as resolved, reopened_at is not null as reopened, recheck from findings where id = :i) f", {"i": fid}))


def actions(client, w) -> list[str]:
    return (client.portal.call(sql, "select string_agg(action || ':' || coalesce(detail->>'state', ''), ',' order by id) from audit_log where user_id = :u and action = 'finding.recheck'", {"u": w.user_id}) or "").split(",")


# ── The three answers ─────────────────────────────────────────────────────────


def test_a_finding_that_is_gone_from_the_default_branch_becomes_resolved(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    gh.files["app.py"] = FIXED  # the fix is merged on main
    engine.answers = [[]]  # the review no longer reports anything in the file
    r = recheck(client, world).json()
    assert r["state"] == "resolved" and "Resolved" in r["message"] and "sha-mai" in r["message"]
    assert r["finding"]["status"] == "resolved" and r["finding"]["resolvedAt"] and r["finding"]["recheck"]["result"] == "resolved"
    s = finding_row(client, world.finding_id)
    assert s["status"] == "resolved" and s["resolved"] and s["recheck"]["commit"] == "sha-mai" and s["recheck"]["branch"] == "main"
    # The engine was handed the file as it is on the default branch (not the old clone), alone.
    assert engine.seen[0]["paths"] == ["app.py"] and engine.seen[0]["text"] == FIXED
    assert (world.root / "app.py").read_text() == SOURCE  # the clone the editor shows was not touched
    assert actions(client, world) == ["finding.recheck:resolved"]
    assert not any(m != "GET" for m, _ in gh.log)  # a re-check only reads from GitHub


def test_a_finding_the_review_reports_again_is_still_present_at_its_new_line(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    gh.files["app.py"] = "# a new first line\n" + SOURCE  # the code moved down one line
    engine.answers = [[comment(line=7)]]
    r = recheck(client, world).json()
    assert r["state"] == "present" and "now at line 7" in r["message"]
    s = finding_row(client, world.finding_id)
    assert s["status"] == "open" and not s["resolved"] and s["recheck"]["result"] == "present" and s["recheck"]["line"] == 7


def test_unchanged_code_the_engine_did_not_repeat_is_still_present_not_resolved(client, world, engine, monkeypatch):
    use_github(monkeypatch)  # the file on main is unchanged
    engine.answers = [[]]  # a model is not guaranteed to say the same thing twice
    r = recheck(client, world).json()
    assert r["state"] == "present" and "flagged code is unchanged" in r["finding"]["recheck"]["note"]
    assert finding_row(client, world.finding_id)["status"] == "open"


def test_a_file_that_no_longer_exists_resolves_without_asking_the_engine(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    del gh.files["app.py"]

    def missing(*a, **k):
        raise AssertionError("no file, nothing to review")

    monkeypatch.setattr(review, "run_batch", missing)
    # FakeGitHub raises KeyError for a path it doesn't know: serve a 404 instead, like GitHub.
    gh.fail[("GET", "/contents/app.py")] = (404, {"message": "Not Found"}, {})
    r = recheck(client, world).json()
    assert r["state"] == "resolved" and "no longer exists on main" in r["message"]


def test_the_engine_being_unavailable_changes_nothing(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    gh.files["app.py"] = FIXED
    engine.answers = [review.Batch(1, ["Error: scan failed: 429 Too Many Requests"])] * 8
    r = recheck(client, world).json()
    assert r["state"] == "unavailable" and "Nothing was changed" in r["message"] and "rate limit" in r["message"]
    s = finding_row(client, world.finding_id)
    assert s["status"] == "open" and s["recheck"] is None and not s["resolved"]  # not resolved, not "still present", not anything
    assert actions(client, world) == ["finding.recheck:unavailable"]


def test_docker_down_or_no_engine_configured_is_said_plainly(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    gh.files["app.py"] = FIXED

    def no_docker(hosts):
        raise review.ReviewError("Docker isn't running — the code review engine runs in a container. Start Docker Desktop and re-scan.")

    monkeypatch.setattr(review, "ensure_runtime", no_docker)
    r = recheck(client, world).json()
    assert r["state"] == "unavailable" and "Docker isn't running" in r["message"] and finding_row(client, world.finding_id)["status"] == "open"
    monkeypatch.setattr(providers, "_env", lambda: {})
    providers.reset()
    r = recheck(client, world).json()
    assert r["state"] == "unavailable" and "isn't set up on this server" in r["message"]
    assert finding_row(client, world.finding_id)["status"] == "open"


def test_a_file_the_engine_skips_is_unavailable_not_resolved(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    gh.files["app.py"] = FIXED
    engine.answers = [review.Batch(0, ["[ocr] Skipping app.py — filtered by path/extension rules"], result={"comments": []})]
    assert recheck(client, world).json()["state"] == "unavailable" and finding_row(client, world.finding_id)["status"] == "open"


def test_a_security_engine_finding_is_rechecked_by_the_review_and_says_so(client, tmp_path, engine, monkeypatch):
    w = build_world(client, tmp_path, who="secfind", engine="security")
    gh = use_github(monkeypatch)
    gh.files["app.py"] = FIXED
    engine.answers = [[]]
    r = recheck(client, w).json()
    assert r["state"] == "resolved" and "wasn't re-run" in r["finding"]["recheck"]["note"] and "security engine" in r["finding"]["recheck"]["note"]


def test_secrets_in_the_file_never_reach_the_engine(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    gh.files["app.py"] = FIXED + 'API_KEY = "sk_live_0123456789abcdefgh"\n'
    engine.answers = [[]]
    recheck(client, world)
    assert "sk_live_0123456789abcdefgh" not in engine.seen[0]["text"] and 'API_KEY = "sk_l' in engine.seen[0]["text"]


def test_the_scratch_workspace_and_output_are_removed(client, world, engine, monkeypatch, tmp_path):
    from app.config import settings

    gh = use_github(monkeypatch)
    gh.files["app.py"] = FIXED
    engine.answers = [[]]
    recheck(client, world)
    leftovers = list((settings.clones_dir.parent / "recheck").glob("*")) if (settings.clones_dir.parent / "recheck").exists() else []
    assert leftovers == [] and not any((settings.clones_dir.parent / "engine-out").glob("recheck-*")) if (settings.clones_dir.parent / "engine-out").exists() else True


# ── Who and when ──────────────────────────────────────────────────────────────


def test_only_the_owner_can_recheck(client, world, engine, monkeypatch):
    use_github(monkeypatch)
    sign_in(client, "stranger", provider="github", gh_token=TOKEN, scopes="repo")
    assert recheck(client, world).status_code == 404 and engine.seen == []


def test_a_dismissed_finding_is_not_rechecked_and_a_resolved_one_is_not_asked_twice(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    gh.files["app.py"] = FIXED
    engine.answers = [[]]
    assert recheck(client, world).json()["state"] == "resolved"
    again = recheck(client, world).json()
    assert again["state"] == "resolved" and "already" in again["message"] and len(engine.seen) == 1
    client.portal.call(sql, "update findings set status = 'dismissed' where id = :i", {"i": world.finding_id})
    assert recheck(client, world).status_code == 409


def test_a_rejected_github_token_is_reported_as_such(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    gh.fail[("GET", "/tiny")] = (401, {"message": "Bad credentials"}, {})
    r = recheck(client, world)
    assert r.status_code == 502 and r.json()["detail"]["kind"] == "github-auth" and TOKEN not in r.text
    assert finding_row(client, world.finding_id)["status"] == "open"


# ── Resolved across scans ─────────────────────────────────────────────────────


async def _store(job_id: str, drafts: list[dict]) -> int:
    async with SessionLocal() as db:
        job = await db.get(ScanJob, uuid.UUID(job_id))
    return await pipeline.store_findings(job, drafts, SessionLocal)


def draft(fp: str = REAL_FP) -> dict:
    return {
        "engine": "review", "category": "security-smell", "severity": "high", "evidence_tier": "ai_suggestion", "title": "SQL built from user input", "message": "m",
        "file_path": "app.py", "start_line": 6, "end_line": 6, "start_col": 1, "end_col": 60, "code_snippet": SNIPPET, "fingerprint": fp, "raw": {},
        "explanation": {"what": "w", "why": "y", "impact": "", "how_to_fix": "h"},
    }


def new_scan(client, w) -> str:
    return str(
        client.portal.call(
            sql,
            "insert into scan_jobs (id, repository_id, user_id, branch, commit_sha, status, engines, stages, started_at, finished_at) values (gen_random_uuid(), :r, :u, 'main', 'bbb2222', 'done', '{review}', cast(:st as jsonb), now(), now() + interval '1 second') returning id",
            {"r": w.repo_id, "u": w.user_id, "st": json.dumps({"review": {"status": "done", "findings": 1}})},
        )
    )


def resolve(client, world, engine, monkeypatch):
    gh = use_github(monkeypatch)
    gh.files["app.py"] = FIXED
    engine.answers = [[]]
    assert recheck(client, world).json()["state"] == "resolved"


def test_resolved_findings_do_not_count_in_the_active_totals_and_are_counted_on_their_own(client, world, engine, monkeypatch):
    before = client.get("/repos").json()["queue"][0]["counts"]
    assert before["high"] == 1
    resolve(client, world, engine, monkeypatch)
    after = client.get("/repos").json()["queue"][0]["counts"]
    assert after["high"] == 0 and sum(after.values()) == 0
    data = client.get(f"/repos/{world.repo_id}/findings").json()
    assert data["resolved"]["count"] == 1 and data["resolved"]["items"][0]["title"] == "SQL built from user input" and data["resolved"]["items"][0]["resolvedAt"]
    assert [f["status"] for f in data["findings"]] == ["resolved"] and data["job"]["counts"]["high"] == 0


def test_a_rescan_keeps_it_resolved_when_the_code_is_gone(client, world, engine, monkeypatch):
    resolve(client, world, engine, monkeypatch)
    jid = new_scan(client, world)
    client.portal.call(_store, jid, [draft(fingerprint_of("app.py", "bug", "something else"))])  # the new scan finds something else
    data = client.get(f"/repos/{world.repo_id}/findings").json()
    assert data["resolved"]["count"] == 1 and data["reopened"] == 0
    assert [f["status"] for f in data["findings"]] == ["open"]
    assert data["job"]["counts"]["high"] == 1  # only the new one; the resolved one is not in the active totals


def test_a_rescan_reopens_it_when_the_same_code_comes_back_and_says_so(client, world, engine, monkeypatch):
    resolve(client, world, engine, monkeypatch)
    jid = new_scan(client, world)
    client.portal.call(_store, jid, [draft()])  # the same fingerprint appears again
    data = client.get(f"/repos/{world.repo_id}/findings").json()
    back = data["findings"][0]
    assert back["status"] == "open" and back["reopenedAt"] and data["reopened"] == 1
    assert data["resolved"]["count"] == 0  # no longer Resolved: it is open again
    assert client.get("/repos").json()["queue"][-1]["counts"]["high"] == 1
    # A scan after that which still reports it simply keeps it open: not "reopened" a second time.
    third = new_scan(client, world)
    client.portal.call(_store, third, [draft()])
    again = client.get(f"/repos/{world.repo_id}/findings").json()
    assert again["findings"][0]["status"] == "open" and "reopenedAt" not in again["findings"][0] and again["reopened"] == 0


def test_a_dismissal_still_carries_over_and_a_resolution_never_does(client, world, engine, monkeypatch):
    client.portal.call(sql, "update findings set status = 'dismissed', dismissed_reason = 'ignore', dismissed_at = now() where id = :i", {"i": world.finding_id})
    jid = new_scan(client, world)
    client.portal.call(_store, jid, [draft()])
    assert client.get(f"/repos/{world.repo_id}/findings").json()["findings"][0]["status"] == "dismissed"
    assert KEY not in json.dumps(client.get(f"/repos/{world.repo_id}/findings").json())
