"""The Code Review engine (Open Code Review). The engine container is replaced by a fake that
returns tests/fixtures/ocr_scan_result.json (the real `ocr --format json` shape); everything else —
parser, anchors, storage, API, counts, dismissal, rate-limit backoff — is real."""

import json
import queue
import re
import threading
import time
from pathlib import Path

import httpx
import pytest
from conftest import FRONT, PUBLIC, github_mock, sign_in, sql

from app import clone, github, pipeline, providers, review
from app.config import settings

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "ocr_scan_result.json").read_text(encoding="utf-8"))
KEY = "gsk_TEST_KEY_must_never_leak_0123456789"
APP_PY = (
    'import os\nimport sqlite3\n\nAPI_KEY = "sk_live_0123456789abcdefgh"\n\n'
    "def get_user(conn, user_id):\n    cur = conn.cursor()\n"
    '    cur.execute(f"SELECT * FROM users WHERE id = {user_id}")\n    return cur.fetchone()\n\n'
    "def total(items):\n    t = 0\n    for i in range(len(items)):\n        t += items[i]\n    return t\n\n"
    "def close(conn):\n    return None\n\ndef close_again(conn):\n    return None\n"
)
UTIL_JS = "export function parse(input) {\n  return JSON.parse(input);\n}\nexport function wait(ms) {\n  return new Promise(r => setTimeout(r, ms));\n}\n"


def write_repo(root: Path) -> Path:
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "src" / "app.py").write_text(APP_PY, newline="")
    (root / "src" / "util.js").write_text(UTIL_JS, newline="")
    return root


# ── Parser: engine output → finding rows ────────────────────


def test_parser_maps_lines_anchors_severity_and_drops_bad_comments(tmp_path):
    root = write_repo(tmp_path / "repo")
    rows = {(r["file_path"], r["start_line"]): r for r in review.parse(FIXTURE, root)}
    # 10 comments: 1 duplicate, 3 invalid (missing file, out-of-range lines, path outside the repo) → 6 findings.
    assert len(rows) == 6

    sqli = rows[("src/app.py", 8)]
    assert (sqli["category"], sqli["severity"], sqli["end_line"]) == ("security-smell", "high", 8)  # duplicate "medium" dropped
    assert sqli["code_snippet"] == '    cur.execute(f"SELECT * FROM users WHERE id = {user_id}")'
    assert sqli["title"] == "SQL query is built with an f-string from `user_id`."
    assert sqli["explanation"]["why"].startswith("The value flows straight")
    assert sqli["explanation"]["how_to_fix"] == 'Change line 8 to `cur.execute("SELECT * FROM users WHERE id = ?", (user_id,))`.'

    parse = rows[("src/util.js", 1)]
    assert (parse["category"], parse["end_line"]) == ("bug", 3)
    assert parse["code_snippet"] == "export function parse(input) {\n  return JSON.parse(input);\n}"
    assert "suggested version" in parse["explanation"]["how_to_fix"]

    assert rows[("src/app.py", 13)]["category"] == "performance"
    assert rows[("src/app.py", 1)]["severity"] == "info"  # a low "style" nit
    # "    return None" occurs twice: the anchor widens until it is unique in the file.
    close = rows[("src/app.py", 17)]
    assert close["code_snippet"].startswith("def close(conn):\n    return None") and APP_PY.count(close["code_snippet"]) == 1

    secret = rows[("src/app.py", 4)]
    assert "sk_live_0123456789abcdefgh" not in json.dumps(secret)  # masked in the anchor and the text
    assert secret["code_snippet"].startswith('API_KEY = "sk_l••••')

    for r in rows.values():
        assert r["evidence_tier"] == "ai_suggestion" and r["engine"] == "review"  # never deterministic-by-guess, never validated
        served = clone.read_file(root, r["file_path"])["content"]
        assert served.count(r["code_snippet"]) == 1  # the frontend places it exactly once…
        assert served[: served.index(r["code_snippet"])].count("\n") + 1 == r["start_line"]  # …on the right line


def test_pick_files_skips_noise_and_ranks_source(tmp_path):
    root = tmp_path / "repo"
    files = {
        "src/server.ts": "x" * 3000,
        "src/utils/format.ts": "x" * 800,
        "tests/server.test.ts": "x" * 5000,
        "package-lock.json": "{}" * 500,
        "src/types.d.ts": "x" * 900,
        "README.md": "# hi\n" * 100,
        "tiny.py": "x = 1\n",
        "scripts/deploy.sh": "echo hi\n" * 40,
    }
    for rel, body in files.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_text(body)
    (root / "src" / "huge.ts").write_text("x" * (review.MAX_REVIEW_BYTES + 1))
    chosen, eligible, too_large = review.pick_files(root, limit=3)
    assert eligible == 4 and chosen == ["src/server.ts", "src/utils/format.ts", "scripts/deploy.sh"]
    assert too_large == ["src/huge.ts"]  # reported in the Review Log, not silently skipped


def test_file_level_comment_is_placed_by_its_quoted_code(tmp_path):
    root = write_repo(tmp_path / "repo")
    located = {"path": "src/util.js", "start_line": 0, "end_line": 0, "category": "bug", "severity": "low",
               "content": "The promise never rejects.", "existing_code": "  return new Promise(r => setTimeout(r, ms));"}
    ambiguous = {**located, "path": "src/app.py", "existing_code": "    return None", "content": "Ambiguous."}
    rows = review.parse({"comments": [located, ambiguous]}, root)
    assert [(r["file_path"], r["start_line"], r["end_line"]) for r in rows] == [("src/util.js", 5, 5)]  # ambiguous one dropped


def test_log_lines_never_show_key_endpoint_or_model(monkeypatch):
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    monkeypatch.setattr(settings, "llm_model", "some-model-name")
    line = f'[ocr] Scan subtask error: POST "{settings.llm_api_base}/chat/completions": 401 key={KEY} model some-model-name \x1b[31mred\x1b[0m'
    out = review.sanitize(line)
    assert KEY not in out and "some-model-name" not in out and "groq" not in out.lower() and "\x1b" not in out
    assert out.startswith("Scan subtask error:")
    leaky = review.sanitize('Request too large for model x in organization `org_01m3vhw0r4e4fae267k2dv25ty` service tier (req_01abcdefghijklmnop)')
    assert "org_01m3" not in leaky and "req_01abc" not in leaky and "•••" in leaky  # a provider's organisation/request ids stay out of the log


def test_rate_limit_and_auth_are_told_apart():
    assert review.classify(review.Batch(1, ["Error: POST ...: 429 Too Many Requests rate_limit_exceeded"])) == "rate_limit"
    assert review.classify(review.Batch(1, ['401 Unauthorized {"message":"Invalid API Key"}'])) == "auth"
    assert review.classify(review.Batch(1, ["413 Request too large for model"])) == "too_large"
    assert review.classify(review.Batch(0, [], result={"comments": []})) is None


def test_check_endpoint_reports_a_bad_key_without_leaking_it(monkeypatch):
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    monkeypatch.setattr(httpx, "get", lambda *a, **k: httpx.Response(401, json={"error": {"message": "Invalid API Key"}}))
    with pytest.raises(review.ReviewError) as err:
        review.check_endpoint(providers.Provider("default", settings.llm_api_base, KEY, "m"))
    assert "rejected" in str(err.value) and KEY not in str(err.value)


# ── Through the pipeline, the API and the UI's data ─────────


@pytest.fixture
def engine(client, monkeypatch):
    """A signed-in user with octo/tiny added, and a fake engine that returns the fixture."""
    sign_in(client, "reviewer")
    transport, _ = github_mock({"/repos/octo/tiny": (200, PUBLIC, {})})
    monkeypatch.setattr(github, "transport", transport)
    monkeypatch.setattr(clone, "checkout", lambda owner, name, branch, dest, token=None, stop=None, base_sha=None: (write_repo(dest) and "abc1234def5678", 2, 900))
    monkeypatch.setattr(settings, "llm_api_key", KEY)
    monkeypatch.setattr(settings, "llm_model", "fixture-model")
    monkeypatch.setattr(review, "ensure_runtime", lambda hosts: None)
    monkeypatch.setattr(review, "check_endpoint", lambda provider: None)
    monkeypatch.setattr(review, "BACKOFF", (0, 0, 0))
    monkeypatch.setattr(pipeline, "RETRY_WAIT", 0)
    calls = []

    def fake_batch(root, paths, out_dir, name, budget, stop, lines, provider):
        calls.append(paths)
        client.engine_providers.append(provider.name)
        lines.put("full-scan: 2 file(s) discovered, reviewing 2 in /repo")
        outcome = client.batch_outcomes.pop(0) if client.batch_outcomes else "ok"
        if outcome == "partial":  # ocr exits 0 but errored on one file (invalid model tool call)
            return review.Batch(0, ['[ocr] Scan subtask error for src/util.js (batch #0): LLM completion error: POST "x": 400 Bad Request {"message":"Tool call validation failed"}'], result=FIXTURE)
        if outcome == "filtered":  # ocr exits 0 but skipped one file on its own include/exclude rules
            return review.Batch(0, ["[ocr] Skipping src/util.js — filtered by path/extension rules"], result=FIXTURE)
        if outcome == "429":
            return review.Batch(1, ["Error: scan failed: 429 Too Many Requests"])
        if outcome == "401":
            return review.Batch(1, [f'401 Unauthorized {{"message":"Invalid API Key"}} {KEY}'])
        return review.Batch(0, [], result=FIXTURE)

    monkeypatch.setattr(review, "run_batch", fake_batch)
    client.batch_outcomes, client.engine_calls, client.engine_providers = [], calls, []
    body = {"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "pasted", "engines": ["review"]}
    added = client.post("/repos", json=body, headers=FRONT).json()
    return added["repo"]["id"], added["job"]["id"]


def logs_of(client, job_id) -> str:
    return client.portal.call(sql, "select string_agg(channel || ': ' || message, '\n' order by id) from scan_logs where scan_job_id = :id", {"id": job_id}) or ""


def test_findings_flow_from_engine_to_api(client, engine):
    rid, jid = engine
    pipeline.run_scan(jid)
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["review"]["status"] == "done" and data["review"]["findings"] == 6
    assert data["meta"]["commit"] == "abc1234" and data["meta"]["filesScanned"] == 2
    findings = data["findings"]
    assert len(findings) == 6 and {f["evidence"] for f in findings} == {"ai"} and {f["engine"] for f in findings} == {"review"}
    sqli = next(f for f in findings if f["category"] == "security-smell" and f["severity"] == "high")
    assert sqli["anchor"] == '    cur.execute(f"SELECT * FROM users WHERE id = {user_id}")' and sqli["filePath"] == "src/app.py"
    assert sqli["explanation"]["howToFix"].startswith("Change line 8")
    served = client.get(f"/repos/{rid}/file", params={"path": "src/app.py"}).json()["content"]
    assert served.count(sqli["anchor"]) == 1  # the editor squiggle lands exactly there

    job = client.get("/repos").json()["queue"][0]
    assert job["counts"] == {"critical": 1, "high": 1, "medium": 1, "low": 2, "info": 1}
    assert job["review"]["status"] == "done"
    everything = json.dumps(data) + json.dumps(client.get("/repos").json()) + logs_of(client, jid)
    assert KEY not in everything and "fixture-model" not in everything  # no key, no model name anywhere
    assert client.portal.call(sql, "select count(*) from findings where evidence_tier = 'validated'") == 0
    assert "review: reviewing 1–2 of 2 files: src/app.py, src/util.js" in logs_of(client, jid)


def test_no_key_skips_honestly(client, engine, monkeypatch):
    rid, jid = engine
    monkeypatch.setattr(settings, "llm_api_key", "")
    pipeline.run_scan(jid)
    assert client.engine_calls == []
    job = client.get("/repos").json()["queue"][0]
    assert job["status"] == "done" and job["review"]["status"] == "skipped" and "counts" not in job  # not a clean scan
    assert "Code review engine not configured" in logs_of(client, jid)
    assert client.get(f"/repos/{rid}/findings").json()["findings"] == []


def test_invalid_key_fails_the_stage_not_the_job_and_never_leaks(client, engine):
    rid, jid = engine
    client.batch_outcomes = ["401"]
    pipeline.run_scan(jid)
    job = client.get("/repos").json()["queue"][0]
    assert job["status"] == "done" and job["review"]["status"] == "failed"
    assert "API key was rejected" in job["review"]["message"]
    assert KEY not in logs_of(client, jid) + json.dumps(job)


def test_a_repo_with_nothing_to_review_is_skipped_not_clean(client, engine, monkeypatch):
    rid, jid = engine
    monkeypatch.setattr(clone, "checkout", lambda owner, name, branch, dest, token=None, stop=None, base_sha=None: ((dest / "README.md").parent.mkdir(parents=True, exist_ok=True) or (dest / "README.md").write_text("# docs only\n" * 20) and "abc1234def5678", 1, 240))
    pipeline.run_scan(jid)
    assert client.engine_calls == []  # the engine never ran
    job = client.get("/repos").json()["queue"][0]
    assert job["status"] == "done" and job["review"]["status"] == "skipped" and "counts" not in job  # no zero counts to read as "clean"
    assert "No reviewable source files" in job["review"]["message"]
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["meta"] is None and data["findings"] == []


def test_a_file_the_engine_errored_on_is_retried_once(client, engine):
    rid, jid = engine
    client.batch_outcomes = ["partial"]  # first run errors on util.js, the retry is clean
    pipeline.run_scan(jid)
    assert client.engine_calls == [["src/app.py", "src/util.js"], ["src/util.js"]]
    review_stage = client.get("/repos").json()["queue"][0]["review"]
    assert review_stage["status"] == "done" and review_stage["reviewed"] == 2 and not review_stage["message"]
    assert "couldn't review src/util.js (model error) — retrying once" in logs_of(client, jid)


def test_the_retry_of_a_file_the_engine_errored_on_reads_the_masked_copy_too(client, engine, monkeypatch):
    """Every engine run, the retry included, is handed the masked copy: never the clone with its real secrets (Rule 7)."""
    rid, jid = engine
    client.batch_outcomes = ["partial"]
    seen = []
    fake = review.run_batch

    def reading(root, paths, *rest):
        seen.append((root.name.endswith("-src"), "sk_live_0123456789abcdefgh" in (root / "src/app.py").read_text()))
        return fake(root, paths, *rest)

    monkeypatch.setattr(review, "run_batch", reading)
    pipeline.run_scan(jid)
    assert seen == [(True, False), (True, False)]  # the first run and the retry: the masked copy, secret masked
    assert not (settings.clones_dir.parent / "engine-out" / f"{jid}-src").exists()  # and it is deleted when the stage ends


def test_a_file_the_engine_filtered_out_is_not_counted_as_reviewed(client, engine):
    rid, jid = engine
    client.batch_outcomes = ["filtered"]
    pipeline.run_scan(jid)
    stage = client.get("/repos").json()["queue"][0]["review"]
    assert (stage["files"], stage["reviewed"], stage["failed"], stage["filtered"]) == (2, 1, 0, 1)
    assert "1 file reviewed, 0 skipped (too large), 0 failed, 1 left out by the engine's own rules" in stage["summary"]
    assert "left out src/util.js" in logs_of(client, jid)


def test_a_file_that_still_fails_is_not_counted_as_reviewed(client, engine):
    rid, jid = engine
    client.batch_outcomes = ["partial", "partial"]  # errors again on the retry
    pipeline.run_scan(jid)
    stage = client.get("/repos").json()["queue"][0]["review"]
    assert stage["status"] == "done" and stage["reviewed"] == 1 and stage["files"] == 2
    assert stage["message"] == "1 of 2 files could not be reviewed: src/util.js"  # named, never hidden
    assert client.get(f"/repos/{rid}/findings").json()["meta"]["filesScanned"] == 1
    assert "could not review src/util.js: the model returned an invalid response twice" in logs_of(client, jid)


def test_the_summary_accounts_for_every_source_file(client, engine, monkeypatch):
    rid, jid = engine
    big = "value = 1\n" * 7000  # over the per-file limit: skipped, never sent
    monkeypatch.setattr(clone, "checkout", lambda owner, name, branch, dest, token=None, stop=None, base_sha=None: (write_repo(dest) and (dest / "src" / "big.py").write_text(big) is not None and "abc1234def5678", 3, 900))
    client.batch_outcomes = ["partial", "partial"]  # util.js errors again on the retry
    pipeline.run_scan(jid)
    stage = client.get("/repos").json()["queue"][0]["review"]
    assert (stage["reviewed"], stage["skipped"], stage["failed"]) == (1, 1, 1)
    assert stage["summary"] == "1 file reviewed, 1 skipped (too large), 1 failed"  # 1 + 1 + 1 = every eligible file
    assert "review finished" in logs_of(client, jid) and "1 file reviewed, 1 skipped (too large), 1 failed" in logs_of(client, jid)


def test_counts_line_wording():
    assert pipeline.counts_line(12, 3, 0) == "12 files reviewed, 3 skipped (too large), 0 failed"
    assert pipeline.counts_line(5, 0, 1, stopped=6, not_selected=20).startswith("5 files reviewed, 0 skipped (too large), 1 failed, 6 not reached (scan stopped early); 20 more not picked")


def test_titles_end_on_a_whole_word():
    long = "The error handling in `runBenchmarks` incorrectly converts an `Error` instance to a string. More."
    title = review._first_sentence(long, 60)
    assert title.endswith("…") and len(title) <= 60 and not title[:-1].endswith(" ")
    assert title[:-1].split(" ")[-1] in long.split(" ")  # the last word is a real, complete word


def test_rate_limit_backs_off_then_succeeds(client, engine):
    rid, jid = engine
    client.batch_outcomes = ["429", "429"]
    pipeline.run_scan(jid)
    assert len(client.engine_calls) == 3  # two rate-limited attempts, then success
    logs = logs_of(client, jid)
    assert "rate limit reached — waiting 0s before retry 1 of 3" in logs and "retry 2 of 3" in logs
    assert client.get("/repos").json()["queue"][0]["review"]["status"] == "done"


def test_rate_limit_that_never_clears_is_reported_honestly(client, engine):
    rid, jid = engine
    client.batch_outcomes = ["429"] * 4
    pipeline.run_scan(jid)
    job = client.get("/repos").json()["queue"][0]
    assert job["review"]["status"] == "failed" and "rate limit" in job["review"]["message"] and "counts" not in job


def test_dismissal_persists_and_survives_a_rescan(client, engine):
    rid, jid = engine
    pipeline.run_scan(jid)
    first = client.get(f"/repos/{rid}/findings").json()["findings"]
    target = next(f for f in first if f["severity"] == "critical")
    assert client.post(f"/findings/{target['id']}/dismiss", json={"reason": "false_positive"}).status_code == 403  # CSRF
    r = client.post(f"/findings/{target['id']}/dismiss", json={"reason": "false_positive"}, headers=FRONT)
    assert r.status_code == 200 and r.json()["status"] == "dismissed"
    assert client.get("/repos").json()["queue"][0]["counts"]["critical"] == 0

    again = client.post(f"/repos/{rid}/rescan", headers=FRONT).json()
    pipeline.run_scan(again["id"])
    second = client.get(f"/repos/{rid}/findings").json()
    same = next(f for f in second["findings"] if f["anchor"] == target["anchor"])
    assert same["id"] != target["id"] and same["status"] == "dismissed"  # new scan, same code: still dismissed
    assert second["job"]["counts"]["critical"] == 0

    client.cookies.clear()
    sign_in(client, "someone-else")
    assert client.post(f"/findings/{same['id']}/dismiss", json={}, headers=FRONT).status_code == 404
    assert client.get(f"/repos/{rid}/findings").status_code == 404


def test_review_fails_over_to_the_next_provider_and_no_provider_detail_reaches_the_ui(client, engine, monkeypatch):
    rid, jid = engine
    k1, k2 = "gsk_test_first_key_0123456789", "AIzaSy_test_second_key_9876543210"
    env = {
        "LLM_PROVIDERS": "groq,gemini",
        "LLM_GROQ_API_KEY": k1, "LLM_GROQ_API_BASE": "https://api.groq.test/openai/v1", "LLM_GROQ_MODEL": "first-model-xyz",
        "LLM_GEMINI_API_KEY": k2, "LLM_GEMINI_API_BASE": "https://gemini.test/openai/", "LLM_GEMINI_MODEL": "second-model-xyz",
    }
    monkeypatch.setattr(providers, "_env", lambda: env)
    client.batch_outcomes = ["429"]  # the preferred provider is rate-limited on the first batch
    pipeline.run_scan(jid)
    assert client.engine_providers == ["groq", "gemini"]  # same batch, next provider
    stage = client.get("/repos").json()["queue"][0]["review"]
    assert stage["status"] == "done" and stage["reviewed"] == 2
    assert client.portal.call(sql, "select (stages->'review'->>'switches')::int from scan_jobs where id = :id", {"id": jid}) == 1

    # Everything a browser can get for this scan: no provider, host, model or key anywhere.
    with client.websocket_connect(f"/ws/scans/{jid}", headers=FRONT) as ws:
        snapshot = json.dumps(ws.receive_json())
    everything = " ".join([
        snapshot, json.dumps(client.get("/repos").json()), json.dumps(client.get(f"/repos/{rid}/findings").json()),
        client.portal.call(sql, "select string_agg(message, ' ') from scan_logs where scan_job_id = :id", {"id": jid}) or "",
        client.portal.call(sql, "select stages::text from scan_jobs where id = :id", {"id": jid}) or "",
        client.portal.call(sql, "select coalesce(string_agg(raw::text || coalesce(code_snippet, ''), ' '), '') from findings where scan_job_id = :id", {"id": jid}) or "",
    ]).lower()
    for secret in (k1, k2, "groq", "gemini", "first-model-xyz", "second-model-xyz", "api.groq.test", "gemini.test"):
        assert secret.lower() not in everything, secret


def test_a_quota_answer_is_told_apart_and_provider_names_never_reach_the_log(monkeypatch, tmp_path):
    body = [
        '[ocr] Scan subtask error for dsvw.py (batch #0): LLM completion error: POST "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions": 429 Too Many Requests : [{\n',
        '  "error": {\n', '    "code": 429,\n', '    "message": "You exceeded your current quota. Learn more about Gemini API quotas",\n', '    "status": "RESOURCE_EXHAUSTED"\n', "  }\n", "}\n", "]\n",
        "Session: abc (retry with: --resume abc)\n", "Error: scan failed: all 1 file scan(s) failed\n",
    ]
    assert review.classify(review.Batch(1, body)) == "quota"
    assert review.classify(review.Batch(1, ["429 Too Many Requests rate_limit_exceeded tokens per minute"])) == "rate_limit"

    class FakeProc:
        stderr, returncode = iter(body), 1

        def poll(self):
            return 1

        def wait(self, timeout=None):
            return 1

    from app.engine import sandbox

    monkeypatch.setattr(sandbox, "open_gate", lambda run_id, port: ("cv-job-x", "http://cv-gateway:8080/v1"))  # no Docker here
    monkeypatch.setattr(sandbox, "cleanup", lambda run_id: (0, 0))
    monkeypatch.setattr(review.subprocess, "Popen", lambda *a, **k: FakeProc())
    monkeypatch.setattr(review, "engine_env", lambda url, token: {})
    shown = queue.Queue()
    review.run_batch(tmp_path, ["dsvw.py"], tmp_path / "out", "x", 1000, threading.Event(), shown, providers.Provider("p", "https://x.test/v1", "k" * 20, "m"))
    time.sleep(0.2)
    out = []
    while not shown.empty():
        out.append(shown.get())
    text = " ".join(out)
    assert "429" in text and "Session:" in text  # what happened is said, once
    for leak in ("Gemini", "google", "RESOURCE_EXHAUSTED", '"code"', "quotas"):
        assert leak.lower() not in text.lower(), leak
    assert len(out) <= 4  # not a dozen lines of someone else's JSON


def test_when_every_provider_is_cooling_down_the_batch_is_unavailable_not_too_large(client, engine, monkeypatch):
    rid, jid = engine
    env = {
        "LLM_PROVIDERS": "a,b",
        "LLM_A_API_KEY": "k" * 20, "LLM_A_API_BASE": "https://a.test/v1", "LLM_A_MODEL": "m1",
        "LLM_B_API_KEY": "j" * 20, "LLM_B_API_BASE": "https://b.test/v1", "LLM_B_MODEL": "m2",
    }
    monkeypatch.setattr(providers, "_env", lambda: env)
    chain = providers.chain()
    for p in chain.providers:
        chain.cool(p, "rate_limit", providers.COOLDOWN_CAP)  # both out of quota for a long time
    pipeline.run_scan(jid)
    stage = client.get("/repos").json()["queue"][0]["review"]
    assert stage["status"] == "failed" and "unavailable" in stage["message"] and "too large" not in stage["message"]
    assert client.engine_calls == []  # no engine run was started


def test_when_every_key_is_resting_the_scan_says_when_ai_is_back_and_rules_still_run(client, engine, monkeypatch):
    from app import rules
    from test_corroboration import ALL_RULES

    rid, jid = engine
    monkeypatch.setattr(rules, "RULES", ALL_RULES)
    env = {"LLM_PROVIDERS": "a", "LLM_A_KEYS": f"{'k' * 20},{'j' * 20}", "LLM_A_API_BASE": "https://a.test/v1", "LLM_A_MODEL": "m1"}
    monkeypatch.setattr(providers, "_env", lambda: env)
    chain = providers.chain()
    chain.cool(chain.providers[0], "rate_limit", 600)
    chain.cool(chain.providers[1], "rate_limit", 900)
    pipeline.run_scan(jid)
    job = client.get("/repos").json()["queue"][0]
    assert re.search(r"AI unavailable until \d{4}-\d\d-\d\dT\d\d:\d\dZ \(first key available again\)", job["review"]["message"]), job["review"]
    assert job["rules"]["status"] == "done" and job["rules"]["rules"] == len(ALL_RULES)  # the deterministic rules ran anyway
    assert client.engine_calls == []


def test_the_review_engine_only_ever_sees_a_masked_copy_of_the_clone(client, engine, monkeypatch):
    """Rule 7: the engine's container (and so the model endpoint) never reads a secret. It is given a masked copy of every
    file (same lines, so findings still map onto the clone), deleted when the stage ends."""
    rid, jid = engine
    seen = {}

    def fake_batch(root, paths, out_dir, name, budget, stop, lines, provider):
        seen["root"] = root
        seen["text"] = {p: (root / p).read_text(encoding="utf-8") for p in ("src/app.py", "src/util.js")}
        return review.Batch(0, [], result=FIXTURE)

    monkeypatch.setattr(review, "run_batch", fake_batch)
    pipeline.run_scan(jid)
    app_py = seen["text"]["src/app.py"]
    assert "sk_live_0123456789abcdefgh" not in app_py and 'API_KEY = "sk_l' in app_py  # masked, same length
    assert app_py.count("\n") == APP_PY.count("\n") and len(app_py) == len(APP_PY)
    assert seen["text"]["src/util.js"] == UTIL_JS  # every file is there for the engine's own searches
    clone_root = settings.clones_dir / rid
    assert seen["root"] != clone_root and "sk_live_0123456789abcdefgh" in (clone_root / "src" / "app.py").read_text()
    assert not seen["root"].exists()  # deleted after the stage
    assert client.get(f"/repos/{rid}/findings").json()["findings"]  # findings still map onto the clone
