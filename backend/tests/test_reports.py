"""Reports, history and compare, all from stored data.

Scans and findings are written straight into the database (no engine, no GitHub, no model): that is the point, a report is a
function of what is already stored. The PDF is real."""

import json
import re
import uuid

import httpx
import pytest
from conftest import sign_in, sql

from app import github, llm, pdf, report, review
from app.history import compare_findings
from app.models import Finding

GH_TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"  # shaped like a GitHub token, obviously a test value


@pytest.fixture(autouse=True)
def nothing_outside_the_database(monkeypatch):
    """A report may not call a model, GitHub or the engine: any attempt fails the test."""

    def boom(request):
        raise AssertionError(f"a report reached out: {request.method} {request.url}")

    monkeypatch.setattr(github, "transport", httpx.MockTransport(boom))
    monkeypatch.setattr(llm, "transport", httpx.MockTransport(boom))
    monkeypatch.setattr(review, "run_batch", lambda *a, **k: boom(None))


class W:
    def __init__(self, client, who="reporter"):
        self.client = client
        self.user = sign_in(client, who, provider="github", gh_token="gho_test", scopes="repo")
        self.cookie = client.cookies.get("cv_session")
        self.repo = str(client.portal.call(
            sql,
            "insert into repositories (id, user_id, source, provider, owner, name, url, default_branch, is_private, clone_path) values (gen_random_uuid(), :u, 'own', 'github', 'octo', 'tiny', :url, 'main', false, '/nonexistent') returning id",
            {"u": self.user, "url": f"https://github.com/octo/tiny#{who}"},
        ))
        self.n = 0

    def scan(self, status="done", stages=None, commit="aaa1111", trigger="manual", mode=None, engines="{review,security}", summary=None, error=None) -> str:
        self.n += 1
        stages = {"review": {"status": "done", "findings": 0, "seconds": 12.5}, "security": {"status": "done", "findings": 0, "seconds": 30.0}} if stages is None else stages
        return str(self.client.portal.call(
            sql,
            "insert into scan_jobs (id, repository_id, user_id, branch, commit_sha, status, engines, stages, trigger, scan_mode, summary, error, queued_at, started_at, finished_at) "
            "values (gen_random_uuid(), :r, :u, 'main', :c, :s, cast(:e as text[]), cast(:st as jsonb), :t, cast(:m as jsonb), cast(:sm as jsonb), :err, now() - make_interval(mins => :n), now() - make_interval(mins => :n) + interval '5 seconds', now() - make_interval(mins => :n) + interval '65 seconds') returning id",
            {"r": self.repo, "u": self.user, "c": commit, "s": status, "e": engines.strip("{}").split(","), "st": json.dumps(stages), "t": trigger, "m": json.dumps(mode) if mode else None, "sm": json.dumps(summary) if summary else None, "err": error, "n": 100 - self.n * 10},
        ))

    def finding(self, job, *a, **kw) -> str:
        fid = self._finding(job, *a, **kw)
        self.client.portal.call(sql, "update findings set resolved_at = case when status = 'resolved' then now() end, dismissed_at = case when status = 'dismissed' then now() end where id = :i", {"i": fid})
        return fid

    def _finding(self, job, title="A finding", severity="high", engine="review", tier="ai_suggestion", file="app.py", line=3, status="open", fp=None, category="bug", reopened=False, poc=None, dismissed_reason=None) -> str:
        return str(self.client.portal.call(
            sql,
            "insert into findings (id, scan_job_id, engine, category, severity, evidence_tier, title, message, file_path, start_line, end_line, start_col, end_col, code_snippet, status, fingerprint, reopened_at, poc, dismissed_reason) "
            "values (gen_random_uuid(), :j, :e, :c, :sv, :t, :ti, 'msg', :f, :l, :l, 1, 9, 'x = 1', :st, :fp, case when :ro then now() end, cast(:poc as jsonb), :dr) returning id",
            {"j": job, "e": engine, "c": category, "sv": severity, "t": tier, "ti": title, "f": file, "l": line, "st": status, "fp": fp or uuid.uuid4().hex, "ro": reopened, "poc": json.dumps(poc) if poc else None, "dr": dismissed_reason},
        ))

    def fix(self, finding, status, pr_number=None, **cols) -> str:
        return str(self.client.portal.call(
            sql, "insert into fix_suggestions (id, finding_id, file_path, diff, status, summary, pr_number, revert_state, revert_pr_number) values (gen_random_uuid(), :f, 'app.py', '', :s, 'x', :n, :rs, :rn) returning id",
            {"f": finding, "s": status, "n": pr_number, "rs": cols.get("revert_state"), "rn": cols.get("revert_pr_number")},
        ))

    def generate(self, scan=None) -> dict:
        r = self.client.post(f"/repos/{self.repo}/reports", json={"scanId": scan} if scan else {}, headers={"origin": "http://localhost:3000"})
        assert r.status_code == 200, r.text
        return r.json()


@pytest.fixture
def w(client):
    return W(client)


# ── The report ────────────────────────────────────────────────────────────────


def test_a_report_is_built_from_stored_data_alone_and_says_what_the_scan_covered(client, w):
    job = w.scan(trigger="rescan", mode={"label": "Incremental: 2 changed files, 5 reused", "mode": "incremental"}, commit="abc1234def")
    f1 = w.finding(job, "SQL built from user input", "critical", "security", "validated", "api/db.py", 10, category="injection", poc={"steps": "s", "code": "curl x", "output": "ok"})
    w.finding(job, "Weak hash", "high", "security", "ai_suggestion", "api/db.py", 40)
    w.finding(job, "Unused import", "info", "review", "ai_suggestion", "app.py", 1)
    w.finding(job, "Slow loop", "medium", "review", "ai_suggestion", "app.py", 20)
    w.finding(job, "Dismissed one", "high", status="dismissed", dismissed_reason="ignore")
    w.fix(f1, "pr_opened", 7)
    r = w.generate()
    h = r["header"]
    assert h["repo"] == "octo/tiny" and h["commit"] == "abc1234" and h["branch"] == "main" and h["trigger"] == "rescan" and h["mode"] == "Incremental: 2 changed files, 5 reused"
    assert h["engines"]["ran"] == ["review", "security"] and h["engines"]["outcomes"]["security"]["status"] == "done" and "prescanned" not in h
    c = r["counts"]
    assert c["severity"] == {"critical": 1, "high": 1, "medium": 1, "low": 0, "info": 1} and c["open"] == 4  # the dismissed one is not counted
    assert c["engine"] == {"review": 2, "security": 2} and c["tier"] == {"deterministic": 0, "ai_suggestion": 3, "validated": 1}
    assert r["topFiles"][0]["path"] == "api/db.py" and r["topFiles"][0]["total"] == 2 and r["topFiles"][0]["counts"]["critical"] == 1
    assert r["other"]["dismissed"] == 1 and r["fixes"]["prOpened"] == 1 and r["fixes"]["items"][0]["prNumber"] == 7
    assert r["timings"]["totalSec"] == 60 and r["timings"]["waitedSec"] == 5 and r["timings"]["stages"] == {"review": 12.5, "security": 30.0}
    assert r["notReviewed"]["complete"] is True
    assert r["health"]["score"] == 59 and r["health"]["label"] == "Needs work"  # a critical caps the score below "fair"


def test_the_health_score_follows_the_documented_formula(client, w):
    assert report.health_score({"critical": 0, "high": 1, "medium": 2, "low": 0, "info": 0}) == 96  # 100 * exp(-10 / 264)
    assert report.health_score({"critical": 0, "high": 0, "medium": 0, "low": 0, "info": 9}) == 100
    assert report.health_score({"critical": 1, "high": 0, "medium": 0, "low": 0, "info": 0}) == 59  # exp(-25/264) = 91, capped at 59
    assert report.health_score({"critical": 0, "high": 20, "medium": 20, "low": 10, "info": 0}) == 54  # weight 165: 100 * exp(-165 / 264) = 53.5, rounded half up like the UI
    assert [report.health_band(s)[1] for s in (100, 80, 79, 60, 59, 40, 39, 0)] == ["Healthy", "Healthy", "Fair", "Fair", "Needs work", "Needs work", "At risk", "At risk"]


def test_the_report_numbers_are_the_numbers_the_app_shows(client, w):
    job = w.scan()
    w.finding(job, severity="high")
    w.finding(job, severity="medium", engine="security", tier="deterministic")
    w.finding(job, severity="low", status="dismissed")
    shown = client.get(f"/repos/{w.repo}/findings").json()["job"]["counts"]
    r = w.generate()
    assert r["counts"]["severity"] == shown and r["counts"]["open"] == 2


def test_what_was_not_reviewed_is_stated(client, w):
    stages = {
        "review": {"status": "done", "files": 12, "eligible": 20, "reviewed": 7, "skipped": 2, "skippedFiles": ["big/a.py", "big/b.py"], "failed": 1, "failedFiles": ["x.py"], "filtered": 1, "filteredFiles": ["tests/t.py"], "findings": 3, "seconds": 40},
        "security": {"status": "partial", "message": "The security engine stopped early: the model endpoint's rate limit was reached.", "findings": 1, "seconds": 90},
    }
    job = w.scan(stages=stages)
    w.finding(job)
    r = w.generate()
    nr = r["notReviewed"]
    assert nr["complete"] is False
    by_kind = {i["kind"]: i for i in nr["items"]}
    assert by_kind["too_large"]["files"] == ["big/a.py", "big/b.py"] and by_kind["failed"]["files"] == ["x.py"] and by_kind["filtered"]["count"] == 1
    assert by_kind["not_reached"]["count"] == 3 and by_kind["not_picked"]["count"] == 8  # 12 selected - 7 reviewed - 1 failed - 1 filtered = 3 not reached; 20 eligible - 12 selected = 8 not picked
    assert nr["stages"][0]["engine"] == "security" and nr["stages"][0]["status"] == "partial" and "stopped early" in nr["stages"][0]["message"]
    assert r["health"]["complete"] is False and "security engine stopped early" in r["health"]["basis"]  # a partial engine produced results, and the score says it is based on part of a scan


def test_a_failed_stage_is_listed_and_the_score_says_what_it_is_based_on(client, w):
    job = w.scan(stages={"review": {"status": "done", "findings": 1, "files": 3, "reviewed": 3}, "security": {"status": "failed", "message": "Docker isn't running."}})
    w.finding(job)
    r = w.generate()
    assert r["header"]["engines"]["ran"] == ["review"] and r["notReviewed"]["stages"] == [{"engine": "security", "label": "Security engine", "status": "failed", "message": "Docker isn't running."}]
    assert r["health"]["complete"] is False and "security engine did not produce results" in r["health"]["basis"]


def test_no_health_score_for_a_cancelled_or_failed_scan_or_one_where_nothing_ran(client, w):
    for status, word in (("cancelled", "was cancelled"), ("failed", "failed")):
        job = w.scan(status=status, stages={}, error="boom" if status == "failed" else None)
        r = w.generate(job)
        assert r["health"] is None and word in r["healthNote"] and r["counts"]["open"] is None and r["counts"]["severity"] is None
    job = w.scan(stages={"review": {"status": "skipped", "message": "Code review engine not configured"}, "security": {"status": "failed", "message": "x"}})
    r = w.generate(job)
    assert r["health"] is None and "no engine produced results" in r["healthNote"] and r["counts"]["open"] is None  # never "0 findings, healthy"
    assert {s["engine"] for s in r["notReviewed"]["stages"]} == {"review", "security"}
    pdf_bytes = client.get(f"/reports/{r['id']}/pdf").content
    assert pdf_bytes.startswith(b"%PDF-")


def test_a_repository_never_scanned_has_nothing_to_report(client, w):
    r = client.post(f"/repos/{w.repo}/reports", json={}, headers={"origin": "http://localhost:3000"})
    assert r.status_code == 409 and "nothing to report" in r.json()["detail"]


def test_generating_again_replaces_the_report_with_the_current_state(client, w):
    job = w.scan()
    f = w.finding(job, "Fixable", "high")
    first = w.generate()
    assert first["counts"]["open"] == 1 and first["fixes"]["merged"] == 0
    client.portal.call(sql, "update findings set status = 'resolved', resolved_at = now() where id = :i", {"i": f})
    w.fix(f, "merged", 7)
    again = w.generate()
    assert again["id"] == first["id"] and again["counts"]["open"] == 0 and again["other"]["resolved"] == 1 and again["fixes"]["merged"] == 1  # Resolved never counts in the active totals
    listed = client.get(f"/repos/{w.repo}/reports").json()["reports"]
    assert len(listed) == 1 and listed[0]["open"] == 0 and listed[0]["scanId"] == job


def test_reports_belong_to_their_owner(client, w):
    job = w.scan()
    w.finding(job)
    r = w.generate()
    sign_in(client, "other-user")
    assert client.get(f"/reports/{r['id']}").status_code == 404
    assert client.get(f"/reports/{r['id']}/pdf").status_code == 404
    assert client.get(f"/repos/{w.repo}/reports").status_code == 404
    assert client.post(f"/repos/{w.repo}/reports", json={}, headers={"origin": "http://localhost:3000"}).status_code == 404
    assert client.get("/reports/not-a-report").status_code == 404


def test_secrets_never_appear_in_a_report_or_its_pdf(client, w):
    job = w.scan()
    w.finding(job, f"Token {GH_TOKEN} committed", "high", "security", "validated", poc={"steps": "x", "code": f"curl -H 'Authorization: {GH_TOKEN}'", "output": GH_TOKEN})
    r = w.generate()
    body = json.dumps(r)
    assert GH_TOKEN not in body and "poc" not in body and "curl" not in body  # masked, and no proof-of-concept text at all
    assert GH_TOKEN[:8] in body or "ghp_" in body  # the first characters stay, so it can be recognised
    data = client.get(f"/reports/{r['id']}/pdf").content
    assert GH_TOKEN.encode() not in data and GH_TOKEN[4:].encode() not in data
    assert b"curl" not in data


# ── The PDF ───────────────────────────────────────────────────────────────────


def pages(data: bytes) -> int:
    return len(re.findall(rb"/Type\s*/Page\b(?!s)", data))


def test_the_pdf_is_a_valid_non_empty_document(client, w):
    job = w.scan()
    for i in range(5):
        w.finding(job, f"Finding {i}", "high", file=f"src/m{i}.py", line=i + 1)
    r = w.generate()
    res = client.get(f"/reports/{r['id']}/pdf")
    assert res.status_code == 200 and res.headers["content-type"] == "application/pdf" and "attachment" in res.headers["content-disposition"]
    assert "codevision-report-octo-tiny-aaa1111.pdf" in res.headers["content-disposition"]
    data = res.content
    assert data.startswith(b"%PDF-1.") and data.rstrip().endswith(b"%%EOF") and len(data) > 5_000
    assert 1 <= pages(data) <= 3 and b"/Type /Catalog" in data


def test_a_long_report_runs_over_several_pages(client, w):
    job = w.scan()
    for i in range(90):
        w.finding(job, f"Finding number {i} with a reasonably long title so the row takes some room on the page", ["critical", "high", "medium", "low"][i % 4], file=f"src/pkg{i % 7}/module_{i}.py", line=i + 1)
    r = w.generate()
    assert r["findingsShown"] == 90 and r["counts"]["open"] == 90
    assert pages(client.get(f"/reports/{r['id']}/pdf").content) >= 2


def test_source_code_characters_do_not_break_the_pdf(client, w):
    job = w.scan()
    w.finding(job, 'Unsafe `eval` of "é ü ß" → 日本語 ✓ <script>alert(1)</script> & more…', "high", file="src/ünïcode/文件.py")
    r = w.generate()
    data = client.get(f"/reports/{r['id']}/pdf").content
    assert data.startswith(b"%PDF-") and pages(data) >= 1
    # Characters the font can't draw become "?", never a crash or a missing-glyph box; common ones are kept or mapped.
    assert pdf.clean("é ü ß") == "é ü ß" and pdf.clean("a → b … c") == "a -> b ... c" and pdf.clean("日本語") == "???" and pdf.clean("a\x00b\x07") == "ab"
    assert pdf.clean("é", mono=True) == "é" and pdf.clean("日", mono=True) == "?"
    assert pdf.clean(f"key {GH_TOKEN}") != f"key {GH_TOKEN}"  # secrets are masked on the way in


# ── History ───────────────────────────────────────────────────────────────────


def test_history_lists_real_scans_with_their_numbers(client, w):
    ok = w.scan(trigger="add", commit="1111111", summary={"counts": {"critical": 0, "high": 2, "medium": 0, "low": 0, "info": 0}})
    w.finding(ok, severity="high")
    w.finding(ok, severity="high")
    incr = w.scan(trigger="rescan", commit="2222222", mode={"label": "Incremental: 1 changed file, 4 reused", "mode": "incremental"}, summary={"counts": {"critical": 0, "high": 1, "medium": 0, "low": 0, "info": 0}})
    w.finding(incr, severity="high")
    w.scan(status="failed", stages={}, commit="3333333", error="Reconnect GitHub to clone this private repository.")
    w.scan(status="cancelled", stages={}, commit="4444444")
    w.scan(stages={"review": {"status": "failed", "message": "key rejected"}, "security": {"status": "skipped", "message": "Security engine not configured"}}, commit="5555555")
    out = client.get("/history").json()
    e = {x["commit"]: x for x in out["entries"]}
    assert len(out["entries"]) == 5 and out["repos"] == [{"id": w.repo, "fullName": "octo/tiny"}]
    assert e["1111111"]["trigger"] == "add" and e["1111111"]["counts"]["high"] == 2 and e["1111111"]["total"] == 2 and e["1111111"]["engines"] == ["review", "security"] and e["1111111"]["durationSec"] == 60
    assert e["1111111"]["ranEngines"] == ["review", "security"] and e["1111111"]["health"]["score"] == report.health_score({"critical": 0, "high": 2, "medium": 0, "low": 0, "info": 0})
    assert e["2222222"]["mode"] == "Incremental: 1 changed file, 4 reused" and e["2222222"]["trigger"] == "rescan"
    assert e["3333333"]["status"] == "failed" and e["3333333"]["counts"] is None and e["3333333"]["health"] is None and "Reconnect GitHub" in e["3333333"]["error"]
    assert e["4444444"]["status"] == "cancelled" and e["4444444"]["health"] is None and "cancelled" in e["4444444"]["error"]
    assert e["5555555"]["status"] == "done" and e["5555555"]["counts"] is None and e["5555555"]["health"] is None and "No engine produced results" in e["5555555"]["error"] and "key rejected" in e["5555555"]["error"]
    assert out["entries"][0]["commit"] == "5555555"  # newest first


def test_history_filters_and_scan_time_counts(client, w):
    a = w.scan(trigger="add", summary={"counts": {"critical": 0, "high": 1, "medium": 0, "low": 0, "info": 0}})
    f = w.finding(a, severity="high")
    w.scan(trigger="rescan", engines="{review}", stages={"review": {"status": "done"}}, summary={"counts": dict.fromkeys(["critical", "high", "medium", "low", "info"], 0)})
    w.scan(status="failed", stages={}, error="x")
    client.portal.call(sql, "update findings set status = 'dismissed', dismissed_at = now() where id = :i", {"i": f})  # dismissed after the scan
    ids = lambda **q: [x["trigger"] + ":" + x["status"] for x in client.get("/history", params=q).json()["entries"]]  # noqa: E731
    assert len(ids()) == 3 and ids(status="failed") == ["manual:failed"] and ids(trigger="add") == ["add:done"] and ids(trigger="rescan") == ["rescan:done"]
    assert len(ids(engine="security")) == 2 and len(ids(engine="review")) == 3 and len(ids(repoId=w.repo)) == 3 and ids(repoId=str(uuid.uuid4())) == []
    first = next(x for x in client.get("/history", params={"trigger": "add"}).json()["entries"])
    assert first["counts"]["high"] == 1 and first["openNow"]["high"] == 0  # history keeps what the scan found; the dismissal shows in "now"


def test_history_shows_only_my_scans(client, w):
    w.scan()
    sign_in(client, "someone-else")
    assert client.get("/history").json() == {"entries": [], "repos": []}


# ── Compare ───────────────────────────────────────────────────────────────────


def test_compare_lists_new_fixed_unchanged_and_reopened_by_fingerprint(client, w):
    base = w.scan(commit="1111111")
    w.finding(base, "Stays", fp="fp-stays")
    w.finding(base, "Gets fixed", fp="fp-fixed")
    w.finding(base, "Was resolved", fp="fp-resolved", status="resolved")
    w.finding(base, "Gets dismissed later", fp="fp-dismissed-later")
    head = w.scan(commit="2222222")
    w.finding(head, "Stays", fp="fp-stays", line=9)  # same code, moved: still the same finding
    w.finding(head, "Brand new", fp="fp-new", severity="critical")
    w.finding(head, "Was resolved", fp="fp-resolved", reopened=True)
    w.finding(head, "Gets dismissed later", fp="fp-dismissed-later", status="dismissed", dismissed_reason="ignore")
    out = client.get(f"/repos/{w.repo}/compare", params={"base": base, "head": head}).json()
    titles = lambda k: [f["title"] for f in out[k]]  # noqa: E731
    assert titles("new") == ["Brand new"] and titles("fixed") == ["Gets fixed"] and titles("unchanged") == ["Stays"] and titles("reopened") == ["Was resolved"]
    assert out["counts"] == {"new": 1, "fixed": 1, "unchanged": 1, "reopened": 1} and out["base"]["commit"] == "1111111" and out["head"]["commit"] == "2222222" and out["note"] is None
    assert out["compared"] == ["review", "security"]


def test_compare_pure_function_edge_cases():
    def f(fp, status="open", reopened=False):
        x = Finding(fingerprint=fp, status=status, file_path="a.py", category="bug", title=fp, severity="low")
        x.reopened_at = object() if reopened else None  # type: ignore[assignment]
        return x

    r = compare_findings([f("a"), f("b", "resolved")], [f("a", "resolved"), f("b")])  # a: resolved in head -> Fixed;  b: open after resolved -> Reopened
    assert [x.title for x in r["fixed"]] == ["a"] and [x.title for x in r["reopened"]] == ["b"] and r["new"] == [] and r["unchanged"] == []
    assert compare_findings([], [f("x")])["new"][0].title == "x" and compare_findings([f("x")], [])["fixed"][0].title == "x"


def test_compare_only_compares_engines_that_ran_in_both_and_says_so(client, w):
    base = w.scan(stages={"review": {"status": "done"}}, engines="{review}")
    w.finding(base, "R", fp="fp-r")
    head = w.scan()
    w.finding(head, "R", fp="fp-r")
    w.finding(head, "Security only in head", fp="fp-s", engine="security")
    out = client.get(f"/repos/{w.repo}/compare", params={"base": base, "head": head}).json()
    assert out["compared"] == ["review"] and "code review only" in out["note"]
    assert [f["title"] for f in out["new"]] == [] and [f["title"] for f in out["unchanged"]] == ["R"]  # the security finding is not "new": that engine did not run in the base scan


def test_compare_refuses_what_it_cannot_compare_honestly(client, w):
    ok = w.scan()
    nothing = w.scan(stages={"review": {"status": "skipped"}})
    failed = w.scan(status="failed", stages={})
    assert client.get(f"/repos/{w.repo}/compare", params={"base": ok, "head": nothing}).status_code == 409
    assert client.get(f"/repos/{w.repo}/compare", params={"base": ok, "head": failed}).status_code == 409
    only_security = w.scan(stages={"security": {"status": "done"}}, engines="{security}")
    only_review = w.scan(stages={"review": {"status": "done"}}, engines="{review}")
    r = client.get(f"/repos/{w.repo}/compare", params={"base": only_security, "head": only_review})
    assert r.status_code == 409 and "No engine produced results in both" in r.json()["detail"]
    other = W(client, "elsewhere")
    foreign = other.scan()
    assert client.get(f"/repos/{other.repo}/compare", params={"base": foreign, "head": foreign}).status_code == 200  # my own repository
    client.cookies.set("cv_session", w.cookie)  # back to the first user
    assert client.get(f"/repos/{w.repo}/compare", params={"base": ok, "head": foreign}).status_code == 404
    assert client.get(f"/repos/{other.repo}/compare", params={"base": foreign, "head": foreign}).status_code == 404
