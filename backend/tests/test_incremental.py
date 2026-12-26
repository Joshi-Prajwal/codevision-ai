"""Incremental Code Review: only changed files go to the engine, the rest is carried over from the earlier scan through
scan_cache, and every reason to fall back to a full scan is stated.

The engine container and the clone are faked (as in test_review.py); git's `diff --name-only` is exercised for real."""

import json
import subprocess
from pathlib import Path

import pytest
from conftest import FRONT, PUBLIC, github_mock, sign_in, sql
from test_review import FIXTURE, KEY, write_repo

from app import clone, github, incremental, pipeline, providers, review
from app.config import settings
from app.incremental import Plan, label, split


def comments_for(paths: list[str]) -> dict:
    keep = [c for c in FIXTURE["comments"] if str(c["path"]).replace("\\", "/").removeprefix("./") in paths]
    return {**FIXTURE, "comments": keep}


@pytest.fixture
def repo(client, monkeypatch):
    """octo/tiny with two reviewable files (src/app.py, src/util.js), a fake engine that answers only for the files it is given,
    and a fake clone whose "changed since the earlier commit" answer the test controls (`client.changed`)."""
    sign_in(client, "incremental")
    transport, _ = github_mock({"/repos/octo/tiny": (200, PUBLIC, {})})
    monkeypatch.setattr(github, "transport", transport)
    seen = {"engine": [], "base_sha": [], "commits": ["aaa1111aaa", "bbb2222bbb", "ccc3333ccc", "ddd4444ddd"]}

    def fake_checkout(owner, name, branch, dest, token=None, stop=None, base_sha=None):
        write_repo(dest)
        seen["base_sha"].append(base_sha)
        sha = seen["commits"].pop(0)
        return (sha, 2, 900, client.changed) if base_sha else (sha, 2, 900)

    def fake_batch(root, paths, out_dir, name, budget, stop, lines, provider):
        seen["engine"].append(list(paths))
        outcome = client.outcomes.pop(0) if client.outcomes else "ok"
        if outcome == "401":
            return review.Batch(1, [f'401 Unauthorized {{"message":"Invalid API Key"}} {KEY}'])
        return review.Batch(0, [], result=comments_for(paths))

    monkeypatch.setattr(clone, "checkout", fake_checkout)
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    monkeypatch.setattr(settings, "llm_model", "fixture-model")
    monkeypatch.setattr(review, "ensure_runtime", lambda hosts: None)
    monkeypatch.setattr(review, "check_endpoint", lambda provider: None)
    monkeypatch.setattr(review, "BACKOFF", (0, 0, 0))
    monkeypatch.setattr(pipeline, "RETRY_WAIT", 0)
    monkeypatch.setattr(review, "run_batch", fake_batch)
    client.seen, client.changed, client.outcomes = seen, [], []
    added = client.post("/repos", json={"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "pasted", "engines": ["review"]}, headers=FRONT).json()
    return added["repo"]["id"], added["job"]["id"]


def scan(client, rid, **body) -> str:
    job = client.post(f"/repos/{rid}/rescan", json=body, headers=FRONT).json()
    pipeline.run_scan(job["id"])
    return job["id"]


def job_row(client, jid: str) -> dict:
    return json.loads(client.portal.call(sql, "select row_to_json(j)::text from (select status, trigger, scan_mode, stages->'review' as review, engine_versions from scan_jobs where id = :i) j", {"i": jid}))


def findings_of(client, jid: str) -> list[dict]:
    rows = client.portal.call(sql, "select coalesce(json_agg(row_to_json(f) order by file_path, start_line), '[]'::json)::text from (select file_path, start_line, severity, title, fingerprint, status, code_snippet, (select how_to_fix from ai_explanations e where e.finding_id = findings.id) as fix from findings where scan_job_id = :i) f", {"i": jid})
    return json.loads(rows)


# ── The pure rules ────────────────────────────────────────────────────────────


def test_split_reviews_changed_and_not_yet_reviewed_files_and_reuses_the_rest():
    base = Plan(base=object(), reviewed={"a.py", "b.py"})  # type: ignore[arg-type]
    assert split(["a.py", "b.py", "c.py", "d.py"], base, ["b.py", "z.txt"]) == (["b.py", "c.py", "d.py"], ["a.py"])  # c, d were never reviewed; z isn't selected
    assert split(["a.py", "b.py"], base, []) == ([], ["a.py", "b.py"])
    assert split(["a.py"], base, None) is None  # the comparison could not be made: a full review
    assert split(["a.py"], Plan(reason="x"), []) is None


def test_the_label_says_how_many_files_changed_and_how_many_were_reused():
    assert label(2, 5) == "Incremental: 2 changed files, 5 reused"
    assert label(1, 0) == "Incremental: 1 changed file, 0 reused"
    assert label(0, 12) == "Incremental: 0 changed files, 12 reused"


def test_the_settings_hash_changes_with_the_engine_or_what_it_reviews(monkeypatch):
    before = incremental.settings_hash()
    assert before == incremental.settings_hash()
    monkeypatch.setattr(settings, "review_max_files", settings.review_max_files + 1)
    assert incremental.settings_hash() != before
    monkeypatch.undo()
    monkeypatch.setattr(review, "VERSION", "9.9.9")
    assert incremental.settings_hash() != before


# ── git diff --name-only, for real ────────────────────────────────────────────


def run(*args, cwd):
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args], cwd=cwd, check=True, capture_output=True)


def test_changed_files_are_what_git_diff_name_only_says(tmp_path, monkeypatch):
    work = tmp_path / "w"
    work.mkdir()
    run("init", "-q", "-b", "main", cwd=work)
    for name, body in {"keep.py": "a\n", "edit.py": "a\n", "gone.py": "a\n", "old name.py": "same content here\n" * 5, "ünï.py": "a\n"}.items():
        (work / name).write_text(body, encoding="utf-8")
    run("add", "-A", cwd=work)
    run("commit", "-qm", "one", cwd=work)
    base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=work, capture_output=True, text=True, check=True).stdout.strip()
    (work / "edit.py").write_text("b\n")
    (work / "gone.py").unlink()
    (work / "old name.py").rename(work / "new name.py")
    (work / "ünï.py").write_text("changed\n", encoding="utf-8")
    (work / "added.py").write_text("x\n")
    run("add", "-A", cwd=work)
    run("commit", "-qm", "two", cwd=work)

    real = clone._git
    calls = []

    def local_git(*args, **kw):
        calls.append(args)
        if args[0] == "fetch":  # the commit is already here: no network in a test
            return ""
        return real(*args, **kw)

    monkeypatch.setattr(clone, "_git", local_git)
    changed = clone.changed_files(work, base, None, None)
    assert sorted(changed) == ["added.py", "edit.py", "gone.py", "new name.py", "old name.py", "ünï.py"]  # a rename lists both names; nothing is quoted
    assert calls[0][:4] == ("fetch", "--depth=1", "--no-tags", "origin") and calls[0][4] == base
    assert clone.changed_files(work, "not-a-sha; rm -rf", None, None) is None and clone.changed_files(work, "--upload-pack=x", None, None) is None  # never reaches git


def test_a_commit_that_cannot_be_fetched_means_no_comparison(tmp_path, monkeypatch):
    def refuse(*args, **kw):
        raise clone.CloneError("GitHub refused the clone")

    monkeypatch.setattr(clone, "_git", refuse)
    assert clone.changed_files(tmp_path, "abc1234", None, None) is None

    def stopped(*args, **kw):
        raise clone.Stopped("Stopped.")

    monkeypatch.setattr(clone, "_git", stopped)
    with pytest.raises(clone.Stopped):  # a cancelled scan stays cancelled
        clone.changed_files(tmp_path, "abc1234", None, None)


# ── Through the pipeline ──────────────────────────────────────────────────────


def test_the_first_scan_is_full_and_leaves_what_the_next_one_needs(client, repo):
    rid, jid = repo
    pipeline.run_scan(jid)
    first = job_row(client, jid)
    assert first["trigger"] == "add" and first["status"] == "done" and first["scan_mode"]["mode"] == "full" and first["scan_mode"]["label"] == "Full scan" and first["scan_mode"]["reason"] is None
    assert first["review"]["reviewedFiles"] == ["src/app.py", "src/util.js"] and first["review"]["reused"] == 0 and first["engine_versions"]["review"] == review.VERSION
    cached = client.portal.call(sql, "select scan_job_id::text from scan_cache where repo_url = 'https://github.com/octo/tiny' and commit_sha = 'aaa1111aaa' and engine_versions_hash = :h", {"h": incremental.settings_hash()})
    assert cached == jid
    assert client.seen["base_sha"] == [None] and client.seen["engine"] == [["src/app.py", "src/util.js"]]


def test_a_later_scan_reviews_only_changed_files_and_carries_the_rest_over(client, repo):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    before = findings_of(client, first_id)
    assert len(before) == 6
    client.changed = ["src/util.js", "README.md"]
    second_id = scan(client, rid)
    assert client.seen["base_sha"] == [None, "aaa1111aaa"]  # the clone was asked what changed since the earlier scan's commit
    assert client.seen["engine"] == [["src/app.py", "src/util.js"], ["src/util.js"]]  # the engine saw only the changed file
    row = job_row(client, second_id)
    assert row["trigger"] == "rescan" and row["scan_mode"]["label"] == "Incremental: 1 changed file, 1 reused" and row["scan_mode"]["mode"] == "incremental" and row["scan_mode"]["base"] == "aaa1111"
    assert row["review"]["status"] == "done" and row["review"]["reused"] == 1 and row["review"]["changed"] == 1 and row["review"]["reviewed"] == 2 and row["review"]["reviewedFiles"] == ["src/util.js", "src/app.py"]
    after = findings_of(client, second_id)
    assert len(after) == 6  # the same findings as a full review would give
    carried = [f for f in after if f["file_path"] == "src/app.py"]
    original = [f for f in before if f["file_path"] == "src/app.py"]
    assert carried == original  # unchanged: same lines, text, fingerprints, explanations
    jobs = client.get("/repos").json()["queue"]
    assert jobs[-1]["mode"]["label"] == "Incremental: 1 changed file, 1 reused" and jobs[-1]["counts"] == jobs[0]["counts"]  # the API shows it, and the counts agree with the full scan


def test_the_security_engine_stays_a_full_scan(client, repo, monkeypatch):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    calls = []

    async def fake_security(run, job, root, span, sessions, public=False):
        calls.append(sorted(p.name for p in root.rglob("*") if p.is_file()))
        return {"status": "skipped", "message": "Security engine not configured"}

    monkeypatch.setattr(pipeline, "security_stage", fake_security)
    client.changed = ["src/util.js"]
    second = client.post("/scans", json={"repoId": rid, "engines": ["review", "security"]}, headers=FRONT).json()
    pipeline.run_scan(second["id"])
    assert calls == [["app.py", "util.js"]]  # the whole clone is handed to it, not just the changed file
    mode = job_row(client, second["id"])["scan_mode"]
    assert mode["mode"] == "incremental" and mode["securityFull"] is True


def test_nothing_changed_means_no_engine_run_at_all(client, repo, monkeypatch):
    rid, first_id = repo
    pipeline.run_scan(first_id)

    def boom(hosts):
        raise AssertionError("the engine must not start when nothing needs reviewing")

    monkeypatch.setattr(review, "ensure_runtime", boom)
    client.changed = ["docs/notes.txt"]
    second = scan(client, rid)
    assert client.seen["engine"] == [["src/app.py", "src/util.js"]]
    row = job_row(client, second)
    assert row["review"]["status"] == "done" and row["scan_mode"]["label"] == "Incremental: 0 changed files, 2 reused" and len(findings_of(client, second)) == 6


def test_dismissals_carry_over_with_the_reused_findings(client, repo):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    victim = next(f for f in client.get(f"/repos/{rid}/findings").json()["findings"] if f["filePath"] == "src/app.py")
    client.post(f"/findings/{victim['id']}/dismiss", json={"reason": "false_positive"}, headers=FRONT)
    client.changed = ["src/util.js"]
    scan(client, rid)
    again = {f["anchor"]: f for f in client.get(f"/repos/{rid}/findings").json()["findings"]}
    assert again[victim["anchor"]]["status"] == "dismissed"


def test_a_full_scan_is_one_click_away(client, repo):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    client.changed = []
    second = scan(client, rid, full=True)
    row = job_row(client, second)
    assert row["scan_mode"]["mode"] == "full" and row["scan_mode"]["label"] == "Full scan" and row["scan_mode"]["reason"] is None
    assert client.seen["base_sha"] == [None, None] and client.seen["engine"][-1] == ["src/app.py", "src/util.js"]  # the clone wasn't asked for a diff either
    start = client.post("/scans", json={"repoId": rid, "full": True}, headers=FRONT)
    assert start.status_code == 201 and job_row(client, start.json()["id"])["scan_mode"] == {"requested": "full"}


def test_changed_settings_fall_back_to_a_full_scan_and_say_why(client, repo, monkeypatch):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    monkeypatch.setattr(settings, "review_max_files", 11)  # what the engine reviews changed: the cache cannot cover it
    client.changed = ["src/util.js"]
    second = scan(client, rid)
    row = job_row(client, second)
    assert row["scan_mode"]["mode"] == "full" and row["scan_mode"]["reason"] == "the review engine or its settings changed since the earlier scan"
    assert client.seen["engine"][-1] == ["src/app.py", "src/util.js"] and client.seen["base_sha"][-1] is None
    jobs = client.get("/repos").json()["queue"]
    assert jobs[-1]["mode"] == {"mode": "full", "label": "Full scan", "reason": "the review engine or its settings changed since the earlier scan", "securityFull": False}


def test_an_unfinished_earlier_review_is_never_built_on(client, repo):
    rid, first_id = repo
    client.outcomes = ["401"]
    pipeline.run_scan(first_id)
    assert job_row(client, first_id)["review"]["status"] == "failed"
    providers.reset()  # the rejected key sat out its cooldown in the first scan: a fresh process
    second = scan(client, rid)
    row = job_row(client, second)
    assert row["scan_mode"]["reason"] == "the earlier scan's code review didn't finish" and row["scan_mode"]["mode"] == "full" and row["review"]["status"] == "done"
    assert client.portal.call(sql, "select count(*) from scan_cache where scan_job_id = :i", {"i": first_id}) == 0  # a failed review is not remembered


def test_an_earlier_scan_without_a_per_file_record_is_not_built_on(client, repo):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    client.portal.call(sql, "update scan_jobs set stages = jsonb_set(stages, '{review}', (stages->'review') - 'reviewedFiles') where id = :i", {"i": first_id})
    second = scan(client, rid)
    assert job_row(client, second)["scan_mode"]["reason"] == "the earlier scan kept no record of which files it reviewed"


def test_a_commit_that_cannot_be_compared_falls_back_to_a_full_scan(client, repo):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    client.changed = None  # git could not fetch the earlier commit
    second = scan(client, rid)
    row = job_row(client, second)
    assert row["scan_mode"]["mode"] == "full" and "couldn't be compared" in row["scan_mode"]["reason"]
    assert client.seen["engine"][-1] == ["src/app.py", "src/util.js"] and row["review"]["reused"] == 0


def test_files_the_earlier_scan_did_not_review_are_reviewed_now_even_if_unchanged(client, repo):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    client.portal.call(sql, "update scan_jobs set stages = jsonb_set(stages, '{review,reviewedFiles}', '[\"src/app.py\"]') where id = :i", {"i": first_id})  # util.js was never reviewed
    client.changed = []
    second = scan(client, rid)
    assert client.seen["engine"][-1] == ["src/util.js"] and job_row(client, second)["scan_mode"]["label"] == "Incremental: 1 changed file, 1 reused"
    assert len(findings_of(client, second)) == 6


def test_no_engine_configured_still_says_skipped_and_not_incremental(client, repo, monkeypatch):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    monkeypatch.setattr(settings, "llm_api_key", "")
    client.changed = []
    second = scan(client, rid)
    row = job_row(client, second)
    assert row["review"]["status"] == "skipped" and row["scan_mode"] is None  # honest: nothing was reviewed or reused


def test_a_scan_with_a_clean_review_can_be_built_on_by_the_next(client, repo):
    rid, first_id = repo
    pipeline.run_scan(first_id)
    client.changed = ["src/util.js"]
    second = scan(client, rid)
    client.changed = ["src/app.py"]
    third = scan(client, rid)  # builds on the second, which itself reused one file
    row = job_row(client, third)
    assert row["scan_mode"]["label"] == "Incremental: 1 changed file, 1 reused" and client.seen["base_sha"][-1] == "bbb2222bbb"
    assert len(findings_of(client, third)) == 6 and second != third
