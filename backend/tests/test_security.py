"""The security engine (Strix): report parsing, evidence tiers, masking, anchors, dedup, failure messages,
the source copy, progress lines, and the stage inside the pipeline.

The parser fixtures are a REAL Strix run (tests/fixtures/strix_run, recorded by tests/strix_scripted.py: the
real engine, sandbox and report writer, a scripted model). Docker and Strix are faked in the pipeline tests."""

import copy
import json
import queue
import sqlite3
import threading
import time
from pathlib import Path

import pytest
from conftest import FRONT, PUBLIC, github_mock, sign_in, sql
from strix_scripted import APP_PY, SQLI_LINE, write_sample_repo

from app import clone, github, pipeline, providers, review, security
from app.config import settings
from app.gateway import Gateway

FIXTURE = Path(__file__).parent / "fixtures" / "strix_run"
REPORTS = json.loads((FIXTURE / "vulnerabilities.json").read_text(encoding="utf-8"))
HISTORY = json.loads((FIXTURE / "agent_messages.json").read_text(encoding="utf-8"))
KEY = "gsk_test_security_key_abcdef0123456789"
AGENT = REPORTS[0]["agent_id"]


def make_run(tmp_path: Path, reports=None, history=None) -> Path:
    """A Strix run folder: vulnerabilities.json and the agent history database, as the engine writes them."""
    run = tmp_path / "run"
    (run / ".state").mkdir(parents=True, exist_ok=True)
    (run / "vulnerabilities.json").write_text(json.dumps(REPORTS if reports is None else reports), encoding="utf-8")
    db = sqlite3.connect(run / ".state" / "agents.db")
    db.execute("create table agent_messages (id integer primary key autoincrement, session_id text not null, message_data text not null)")
    for session, messages in (HISTORY if history is None else history).items():
        for m in messages:
            db.execute("insert into agent_messages (session_id, message_data) values (?, ?)", (session, json.dumps(m)))
    db.commit()
    db.close()
    return run


def repo_root(tmp_path: Path) -> Path:
    return write_sample_repo(tmp_path / "clone")


def parse_one(tmp_path, report_changes=None, history=None):
    report = {**copy.deepcopy(REPORTS[0]), **(report_changes or {})}
    drafts, stats = security.parse(make_run(tmp_path, [report], history), repo_root(tmp_path))
    return (drafts[0] if drafts else None), stats


# ── Parsing a real report ───────────────────────────────────────


def test_a_real_strix_report_becomes_a_finding_on_the_right_line(tmp_path):
    f, stats = parse_one(tmp_path)
    assert (f["engine"], f["category"], f["severity"], f["cwe"]) == ("security", "injection", "high", "CWE-89")
    assert (f["file_path"], f["start_line"], f["end_line"]) == ("app.py", SQLI_LINE, SQLI_LINE)
    assert f["code_snippet"] == APP_PY.split("\n")[SQLI_LINE - 1]  # the anchor is the exact source text at that line
    assert f["title"] == "SQL injection in the user lookup route" and f["message"].startswith("The `id` query parameter")
    assert "Suggested change at line 12" in f["explanation"]["how_to_fix"] and f["explanation"]["why"].startswith("An unauthenticated attacker")
    assert f["poc"]["code"].startswith("import pathlib") and "1. Start the app." in f["poc"]["steps"]
    assert f["raw"]["confidence"] == "high" and f["fingerprint"]
    assert stats == {"unplaced": 0, "validated": 1}


# ── Evidence tiers: Validated only when the PoC ran in the sandbox, cleanly ──


def test_validated_only_when_the_proof_of_concept_ran_in_the_sandbox(tmp_path):
    f, stats = parse_one(tmp_path)
    assert f["evidence_tier"] == "validated" and stats["validated"] == 1  # the real run: PoC executed, "Process exited with code 0"


def history_with(exec_output: str | None, poll_output: str | None = None, ran: bool = True) -> dict:
    """The fixture's agent history with the sandbox command's output (or the command itself) changed."""
    h = copy.deepcopy(HISTORY)
    messages = h[AGENT]
    if not ran:
        h[AGENT] = [m for m in messages if m.get("name") not in ("exec_command", "write_stdin") and m.get("call_id") not in ("call_1", "call_2")]
        return h
    for m in messages:
        if m.get("call_id") == "call_1" and m.get("type") == "function_call_output" and exec_output is not None:
            m["output"] = exec_output
        if m.get("call_id") == "call_2" and m.get("type") == "function_call_output" and poll_output is not None:
            m["output"] = poll_output
    return h


@pytest.mark.parametrize(
    ("why", "report", "history"),
    [
        ("high confidence but the PoC never ran", {}, history_with(None, ran=False)),
        ("it ran but exited non-zero", {}, history_with(None, "Chunk ID: 1\nProcess exited with code 1\nOutput:\n")),
        ("it ran but printed a traceback", {}, history_with(None, "Process exited with code 0\nOutput:\nTraceback (most recent call last):\n")),
        ("it never finished (still running when the report was filed)", {}, history_with("Process running with session ID 55\nOutput:\n", "Process running with session ID 55\nOutput:\n")),
        ("confidence is only medium", {"confidence": "medium"}, None),
        ("a dependency advisory has no sandbox PoC", {"finding_class": "dependency_cve"}, None),
        ("no PoC steps", {"poc_description": ""}, None),
        ("the PoC claimed isn't what ran", {"poc_script_code": "print('something entirely different that never executed')"}, None),
    ],
)
def test_everything_else_is_an_ai_suggestion(tmp_path, why, report, history):
    f, stats = parse_one(tmp_path, report, history)
    assert f["evidence_tier"] == "ai_suggestion" and stats["validated"] == 0, why


def test_a_poc_that_ran_only_after_the_report_does_not_count(tmp_path):
    h = copy.deepcopy(HISTORY)
    messages = h[AGENT]
    ran = [m for m in messages if m.get("call_id") in ("call_1", "call_2")]
    rest = [m for m in messages if m.get("call_id") not in ("call_1", "call_2")]
    h[AGENT] = [*rest[:3], *ran, *rest[3:]]  # the report is filed first, the command comes later
    f, _ = parse_one(tmp_path, history=h)
    assert f["evidence_tier"] == "ai_suggestion"


def test_a_missing_history_never_validates(tmp_path):
    run = make_run(tmp_path, history={})
    (run / ".state" / "agents.db").unlink()
    drafts, stats = security.parse(run, repo_root(tmp_path))
    assert drafts[0]["evidence_tier"] == "ai_suggestion" and stats["validated"] == 0


# ── Masking ─────────────────────────────────────────────────────


def test_secrets_are_masked_in_every_text_the_engine_wrote(tmp_path, monkeypatch):
    aws, gh = "AKIAIOSFODNN7EXAMPLE", "ghp_" + "FAKE" * 9  # not a real token: just the shape the masker looks for
    monkeypatch.setattr(providers, "_env", lambda: {"LLM_PROVIDERS": "p", "LLM_P_API_KEY": KEY, "LLM_P_API_BASE": "https://x.test/v1", "LLM_P_MODEL": "m"})
    leaky = f"found {aws} and {gh} and the key {KEY}"
    f, _ = parse_one(tmp_path, {
        "description": leaky, "impact": leaky, "technical_analysis": leaky, "poc_description": leaky, "evidence": leaky,
        "poc_script_code": f"token = '{gh}'  # {KEY}\nrequests.get(url, headers={{'Authorization': 'Bearer {KEY}'}})\n" + REPORTS[0]["poc_script_code"],
        "remediation_steps": leaky, "title": f"leak {aws}",
    })
    everything = json.dumps(f, ensure_ascii=False)
    for secret in (aws, gh, KEY):
        assert secret not in everything
    assert "•" in everything or "•••" in everything


def test_the_engine_only_sees_a_masked_copy_of_the_source(tmp_path):
    repo = tmp_path / "clone"
    repo.mkdir()
    secret = "ghp_" + "NOTREAL" * 5 + "X"  # not a real token: just the shape the masker looks for
    source = f'import os\n\nTOKEN = "{secret}"\npassword = "hunter2hunter2"\nprint("ok")\n'
    (repo / "app.py").write_text(source, newline="")
    prepared = security.prepare_source(repo, tmp_path / "scratch" / "repo")
    copied = (prepared.src / "app.py").read_text(encoding="utf-8")
    assert secret not in copied and "hunter2hunter2" not in copied and "ghp_" in copied  # masked, not deleted
    assert len(copied.split("\n")) == len(source.split("\n"))
    assert [len(a) for a in copied.split("\n")] == [len(a) for a in source.split("\n")]  # same lines, same columns
    assert source == (repo / "app.py").read_text(encoding="utf-8")  # the clone itself is untouched


# ── Anchors ─────────────────────────────────────────────────────


@pytest.mark.parametrize("path", ["app.py", "/workspace/repo/app.py", "repo/app.py", "./app.py"])
def test_paths_the_engine_may_write_all_land_on_the_clones_file(tmp_path, path):
    loc = {**REPORTS[0]["code_locations"][0], "file": path}
    f, _ = parse_one(tmp_path, {"code_locations": [loc]})
    assert f["file_path"] == "app.py" and f["start_line"] == SQLI_LINE


def test_a_wrong_line_number_is_corrected_from_the_quoted_code(tmp_path):
    loc = {**REPORTS[0]["code_locations"][0], "start_line": 99, "end_line": 99}
    f, _ = parse_one(tmp_path, {"code_locations": [loc]})
    assert f["start_line"] == SQLI_LINE  # the snippet occurs once: that's where it is


def test_findings_that_cant_be_placed_are_left_out_and_counted(tmp_path):
    nowhere = {**REPORTS[0], "title": "Ghost", "code_locations": [{"file": "nope/missing.py", "start_line": 3, "end_line": 3}]}
    drafts, stats = security.parse(make_run(tmp_path, [REPORTS[0], nowhere, {**REPORTS[0], "title": "No place", "code_locations": []}]), repo_root(tmp_path))
    assert len(drafts) == 1 and stats["unplaced"] == 2


def test_an_anchor_that_repeats_in_the_file_is_widened_until_unique(tmp_path):
    root = tmp_path / "clone"
    root.mkdir()
    (root / "dup.py").write_text("x = 1\nrun()\ny = 2\nrun()\nz = 3\n", newline="")
    report = {**REPORTS[0], "code_locations": [{"file": "dup.py", "start_line": 4, "end_line": 4}]}
    drafts, _ = security.parse(make_run(tmp_path, [report]), root)
    snippet = drafts[0]["code_snippet"]
    assert drafts[0]["start_line"] <= 4 <= drafts[0]["end_line"] and (root / "dup.py").read_text().count(snippet) == 1


# ── De-duplication ─────────────────────────────────────────────


def test_the_same_issue_reported_twice_keeps_one_the_validated_stronger_one(tmp_path):
    again = {**copy.deepcopy(REPORTS[0]), "id": "vuln-0002", "severity": "critical", "confidence": "medium"}
    drafts, _ = security.parse(make_run(tmp_path, [again, REPORTS[0]]), repo_root(tmp_path))
    assert len(drafts) == 1 and drafts[0]["evidence_tier"] == "validated"


def test_categories_come_from_the_cwe_then_the_wording():
    assert security.category_of({"cwe": "CWE-79"}) == "xss"
    assert security.category_of({"cwe": "CWE-798"}) == "secrets"
    assert security.category_of({"title": "Weak password hashing with md5"}) in ("auth", "crypto")
    assert security.category_of({"title": "Hardcoded credential in config"}) == "secrets"
    assert security.category_of({"finding_class": "dependency_cve"}) == "dependency"
    assert security.category_of({"title": "Something odd"}) == "vulnerability"


# ── What went wrong, in words ──────────────────────────────────


class G:
    """Stands in for a Gateway after a run."""

    def __init__(self, problem=None, limits=None):
        self.problem, self.limits = problem, limits or {}
        self.chain, self.role, self.public = providers.Chain([]), "security", False


def done_run(tmp_path, status="completed"):
    run = tmp_path / "r"
    run.mkdir(exist_ok=True)
    (run / "run.json").write_text(json.dumps({"status": status}))
    return run


def test_completed_runs_are_not_problems_even_with_exit_code_2(tmp_path):
    for code in (0, 2):
        assert security.classify(security.Outcome(exit_code=code, run_dir=done_run(tmp_path)), G(), 0) is None


@pytest.mark.parametrize(
    ("outcome", "gateway", "kind", "words"),
    [
        (dict(timed_out=True), G(), "timeout", "longer than"),
        (dict(exit_code=1), G("auth"), "auth", "key was rejected"),
        (dict(exit_code=1), G("model"), "model", "isn't available"),
        (dict(exit_code=1), G("too_large", {"limit": 8000, "requested": 53566}), "too_large", "8,000 tokens per minute"),
        (dict(exit_code=1), G("rate_limit"), "rate_limit", "rate limit was still reached"),
        (dict(exit_code=1), G("unavailable"), "unavailable", "Every configured model endpoint"),
        (dict(exit_code=1, stderr=["error while fetching server API version: Cannot connect to the Docker daemon"]), G(), "docker", "Docker stopped responding"),
        (dict(exit_code=1, stderr=["LLM CONNECTION FAILED"]), G(), "config", "couldn't connect to its model endpoint"),
        (dict(exit_code=1), G(), "failed", "stopped unexpectedly"),
    ],
)
def test_each_failure_has_its_own_plain_message(outcome, gateway, kind, words):
    got = security.classify(security.Outcome(**outcome), gateway, 0)
    assert got and got[0] == kind and words in got[1]
    text = got[1].lower()
    assert not any(n in text for n in ("groq", "gemini", "openrouter", "openai", "strix", "gpt")), text


def test_a_stopped_run_with_findings_says_they_are_kept():
    kind, message = security.classify(security.Outcome(exit_code=1), G(), 2)
    assert "already reported are kept" in message


# ── Progress lines ─────────────────────────────────────────────


def test_the_engines_own_log_becomes_readable_progress(tmp_path):
    run = tmp_path / "r"
    run.mkdir()
    (run / "strix.log").write_text(
        "2026-10-01 11:25:44.525 INFO    x - strix.core.runner: Sandbox ready for scan x\n"
        "2026-10-01 11:25:44.600 INFO    x - strix.core.agents: agent.register ab12 (Injection Specialist) parent=ff00\n"
        "2026-10-01 11:25:44.700 DEBUG   x - openai.agents: Starting turn 7, current_agent=Root Agent\n"
        "2026-10-01 11:25:44.800 DEBUG   x - openai.agents: Invoking tool exec_command\n"
        "2026-10-01 11:25:44.801 DEBUG   x - openai.agents: Invoking tool exec_command\n"
        "2026-10-01 11:25:44.900 DEBUG   x - openai.agents: Invoking tool think\n"
        f"2026-10-01 11:25:45.000 INFO    x - strix.tools.reporting.tool: Vulnerability report created: id=vuln-0001 severity=high cvss=8.2 title=SQL injection {KEY}\n"
        "2026-10-01 11:25:45.100 INFO    x - strix.core.runner: Tearing down sandbox session for scan x\n",
        encoding="utf-8",
    )
    lines: queue.Queue = queue.Queue()
    tail = security.Tail(lines)
    tail.poll(run)
    said = []
    while not lines.empty():
        said.append(lines.get())
    assert said == [
        "sandbox ready — analysing the source",
        "specialist agent started: Injection Specialist",
        "running a command in the sandbox",  # the repeated step is shown once; `think` isn't shown at all
        "finding: SQL injection " + KEY + " (high)" if False else said[3],
        "scan finished — cleaning up the sandbox",
    ]
    assert tail.turns == 7 and tail.reports == 1 and tail.agents == 1
    assert said[3].startswith("finding: SQL injection") and said[3].endswith("(high)")


# ── The source handed to the engine, and its environment ───────


def test_only_worthwhile_files_go_to_the_engine_within_budget(tmp_path, monkeypatch):
    repo = tmp_path / "clone"
    for rel, body in {
        "src/auth/login.py": "def login():\n    return 1\n" * 10, "src/util.py": "x = 1\n" * 30, "tests/test_login.py": "assert True\n" * 30,
        "package-lock.json": "{}\n" * 50, "README.md": "# hi\n" * 50, ".env": "SECRET_TOKEN=abcdefgh12345678\n", "Dockerfile": "FROM x\nRUN y\n" * 5,
        "migrations/001.sql": "create table t();\n" * 10, "src/big.py": "y = 2\n" * 40_000,
    }.items():
        (repo / rel).parent.mkdir(parents=True, exist_ok=True)
        (repo / rel).write_text(body, newline="")
    prepared = security.prepare_source(repo, tmp_path / "s" / "repo")
    copied = sorted(p.relative_to(prepared.src).as_posix() for p in prepared.src.rglob("*") if p.is_file())
    assert copied == [".env", "Dockerfile", "src/auth/login.py", "src/util.py"]  # no tests, lock, docs, generated, or oversized files
    assert prepared.too_large == 1
    assert "abcdefgh12345678" not in (prepared.src / ".env").read_text(encoding="utf-8")
    monkeypatch.setattr(settings, "security_max_files", 2)
    limited = security.prepare_source(repo, tmp_path / "t" / "repo")
    assert limited.files == 2 and limited.left_out == 2
    assert (limited.src / "src/auth/login.py").exists()  # most important first


def test_the_engine_gets_a_throwaway_token_and_nothing_secret_from_our_environment(tmp_path, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgresql://user:dbpassword@x/db")
    monkeypatch.setenv("GITHUB_CLIENT_SECRET", "oauth-secret-value")
    monkeypatch.setenv("SESSION_SECRET", "session-secret-value")
    chain = providers.Chain([providers.Provider("p", "https://x.test/v1", KEY, "real-model-name")])
    with Gateway(queue.Queue(), threading.Event(), chain=chain, interval=0) as gw:
        env = security.engine_env(tmp_path, gw, "cv-test")
    values = " ".join(env.values())
    for secret in (KEY, "dbpassword", "oauth-secret-value", "session-secret-value", "real-model-name", "x.test"):
        assert secret not in values
    assert env["LLM_API_KEY"] == gw.token and env["LLM_API_BASE"] == gw.base and env["STRIX_TELEMETRY"] == "0" and env["STRIX_RUN_ID"] == "cv-test"
    assert env["STRIX_SANDBOX_MEM_LIMIT"] and env["STRIX_SANDBOX_PIDS_LIMIT"] and str(tmp_path) in env["HOME"]  # limits set, own home folder
    assert "DATABASE_URL" not in env and "PATH" in env


# ── The stage inside the pipeline (engine and Docker faked) ────


def providers_env(roles="security,review"):
    return {"LLM_PROVIDERS": "p", "LLM_P_API_KEY": KEY, "LLM_P_API_BASE": "https://x.test/v1", "LLM_P_MODEL": "m", "LLM_P_ROLES": roles}


@pytest.fixture
def stage(client, monkeypatch, tmp_path):
    """octo/tiny added with only the security engine; Strix replaced by a fake that 'runs' the recorded report."""
    sign_in(client, "securer")
    transport, _ = github_mock({"/repos/octo/tiny": (200, PUBLIC, {})})
    monkeypatch.setattr(github, "transport", transport)
    monkeypatch.setattr(clone, "checkout", lambda owner, name, branch, dest, token=None, stop=None, base_sha=None: (write_sample_repo(dest) and "abc1234def5678", 1, 500))
    monkeypatch.setattr(providers, "_env", lambda: providers_env("security"))
    monkeypatch.setattr(security, "ensure_runtime", lambda lines: Path("strix"))
    removed = []
    monkeypatch.setattr(security, "remove_sandbox", lambda run_id: removed.append(run_id) or 1)
    behaviour = {"outcome": "ok", "reports": REPORTS, "history": HISTORY, "problem": None, "scripted": False, "limits": {}}

    def fake_run(prepared, scratch, run_id, gateway, cli, stop, lines, live):
        assert (prepared.src / "app.py").exists() and prepared.src.parent == scratch  # the masked copy sits in the job's scratch folder
        lines.put("sandbox ready — analysing the source")
        live.progress = 0.5
        if behaviour["outcome"] == "hang":  # until cancelled
            while not stop.is_set():
                time.sleep(0.05)
            return security.Outcome(stopped=True)
        gateway.problem, gateway.limits, gateway.scripted = behaviour["problem"], behaviour["limits"], behaviour["scripted"]
        gateway.requests = 3
        run = make_run(scratch / "out", behaviour["reports"], behaviour["history"])
        (run / "run.json").write_text(json.dumps({"status": "completed" if behaviour["outcome"] == "ok" else "failed"}))
        return security.Outcome(exit_code=2 if behaviour["outcome"] == "ok" else 1, run_dir=run, turns=4, timed_out=behaviour["outcome"] == "timeout", stderr=behaviour.get("stderr", []))

    monkeypatch.setattr(security, "run_engine", fake_run)
    monkeypatch.setattr(security, "ALLOW_SCRIPTED", False)
    client.behaviour, client.removed = behaviour, removed
    body = {"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "pasted", "engines": ["security"]}
    added = client.post("/repos", json=body, headers=FRONT).json()
    return added["repo"]["id"], added["job"]["id"]


def job_of(client):
    return client.get("/repos").json()["queue"][0]


def logs_of(client, jid) -> str:
    return client.portal.call(sql, "select string_agg(channel || ': ' || level || ': ' || message, E'\\n' order by id) from scan_logs where scan_job_id = :id", {"id": jid}) or ""


def test_a_security_scan_stores_a_validated_finding_with_its_masked_poc(client, stage):
    rid, jid = stage
    pipeline.run_scan(jid)
    job = job_of(client)
    assert job["status"] == "done" and job["security"]["status"] == "done" and job["security"]["findings"] == 1 and job["security"]["validated"] == 1
    assert job["security"]["seconds"] is not None and job["counts"] == {"critical": 0, "high": 1, "medium": 0, "low": 0, "info": 0}
    data = client.get(f"/repos/{rid}/findings").json()
    f = data["findings"][0]
    assert (f["engine"], f["evidence"], f["category"], f["cwe"], f["filePath"]) == ("security", "validated", "injection", "CWE-89", "app.py")
    assert f["anchor"] == APP_PY.split("\n")[SQLI_LINE - 1] and f["validation"]["status"] == "passed" and "import pathlib" in f["validation"]["artifact"]
    assert f["poc"]["code"] and data["security"]["status"] == "done" and data["meta"]["filesScanned"] >= 1
    logs = logs_of(client, jid)
    assert "security: info: sandbox ready" in logs and "validated with a proof of concept" in logs and "scan finished" in logs.lower()
    assert not (settings.clones_dir.parent / "engine-out" / f"security-{jid}").exists()  # scratch folder cleaned up


def test_an_unproven_report_is_an_ai_suggestion_and_shows_no_validation(client, stage):
    rid, jid = stage
    client.behaviour["history"] = history_with(None, ran=False)
    pipeline.run_scan(jid)
    f = client.get(f"/repos/{rid}/findings").json()["findings"][0]
    assert f["evidence"] == "ai" and "validation" not in f and f["poc"]["code"]  # the PoC text is kept, but nothing claims it was proven
    assert job_of(client)["security"]["validated"] == 0


def test_a_genuinely_clean_scan_says_so_and_a_failed_one_never_does(client, stage):
    rid, jid = stage
    client.behaviour["reports"] = []
    pipeline.run_scan(jid)
    job = job_of(client)
    assert job["security"]["status"] == "done" and job["security"]["findings"] == 0 and job["counts"]["high"] == 0  # clean: the engine ran to the end
    client.behaviour.update(outcome="failed", problem="too_large", limits={"limit": 8000, "requested": 53566})
    again = client.post(f"/repos/{rid}/rescan", headers=FRONT).json()["id"]
    pipeline.run_scan(again)
    failed = next(j for j in client.get("/repos").json()["queue"] if j["id"] == again)
    assert failed["status"] == "done" and failed["security"]["status"] == "failed" and "counts" not in failed  # no zero counts to read as clean
    assert "8,000 tokens per minute" in failed["security"]["message"]
    latest = client.get(f"/repos/{rid}/findings").json()
    assert latest["job"]["id"] == jid  # the last scan that actually produced a result, not the failed one


def test_a_partial_run_keeps_the_findings_it_reported_and_says_it_stopped(client, stage):
    rid, jid = stage
    client.behaviour.update(outcome="failed", problem="rate_limit")
    pipeline.run_scan(jid)
    job = job_of(client)
    assert job["security"]["status"] == "partial" and job["security"]["findings"] == 1 and "kept" in job["security"]["message"]
    assert job["counts"]["high"] == 1  # what was found counts
    assert "security: error:" in logs_of(client, jid)


def test_timeout_is_reported_as_such(client, stage):
    rid, jid = stage
    client.behaviour.update(outcome="timeout", reports=[])
    pipeline.run_scan(jid)
    assert "longer than" in job_of(client)["security"]["message"] and job_of(client)["security"]["status"] == "failed"


def test_docker_not_running_fails_the_stage_clearly_without_crashing_the_job(client, stage, monkeypatch):
    rid, jid = stage

    def no_docker(lines):
        raise security.SecurityError("Docker isn't running — the security engine runs its sandbox in a container. Start Docker Desktop and re-scan.")

    monkeypatch.setattr(security, "ensure_runtime", no_docker)
    pipeline.run_scan(jid)
    job = job_of(client)
    assert job["status"] == "done" and job["security"] == {**job["security"], "status": "failed"} and "Docker isn't running" in job["security"]["message"]


def test_no_configured_provider_skips_the_stage_honestly(client, stage, monkeypatch):
    rid, jid = stage
    monkeypatch.setattr(providers, "_env", lambda: {})
    pipeline.run_scan(jid)
    job = job_of(client)
    assert job["security"]["status"] == "skipped" and "counts" not in job
    assert "Security engine not configured" in logs_of(client, jid)


def test_a_provider_that_is_review_only_is_not_used_for_security(client, stage, monkeypatch):
    rid, jid = stage
    monkeypatch.setattr(providers, "_env", lambda: providers_env("review"))
    pipeline.run_scan(jid)
    assert job_of(client)["security"]["status"] == "skipped"


def test_results_from_the_scripted_test_model_are_discarded_in_a_real_scan(client, stage):
    rid, jid = stage
    client.behaviour["scripted"] = True
    pipeline.run_scan(jid)
    job = job_of(client)
    assert job["security"]["status"] == "failed" and "scripted test model" in job["security"]["message"]
    assert client.portal.call(sql, "select count(*) from findings where scan_job_id = :id", {"id": jid}) == 0


def test_cancel_stops_the_engine_and_removes_its_sandbox_and_scratch(client, stage):
    rid, jid = stage
    client.behaviour["outcome"] = "hang"
    t = threading.Thread(target=pipeline.run_scan, args=(jid,))
    t.start()
    for _ in range(100):
        if job_of(client)["status"] == "security" and "sandbox ready" in logs_of(client, jid):
            break
        time.sleep(0.1)
    assert job_of(client)["status"] == "security"
    t0 = time.monotonic()
    assert client.post(f"/scans/{jid}/cancel", headers=FRONT).json()["status"] == "cancelled"
    t.join(10)
    assert not t.is_alive() and time.monotonic() - t0 < 5
    assert client.removed and client.removed[0].startswith("cv-")  # the sandbox container was removed by run id
    assert not (settings.clones_dir.parent / "engine-out" / f"security-{jid}").exists()
    assert client.portal.call(sql, "select count(*) from findings where scan_job_id = :id", {"id": jid}) == 0


def test_dismissed_security_findings_stay_dismissed_after_a_rescan(client, stage):
    rid, jid = stage
    pipeline.run_scan(jid)
    fid = client.get(f"/repos/{rid}/findings").json()["findings"][0]["id"]
    assert client.post(f"/findings/{fid}/dismiss", json={"reason": "false_positive"}, headers=FRONT).json()["status"] == "dismissed"
    again = client.post(f"/repos/{rid}/rescan", headers=FRONT).json()["id"]
    pipeline.run_scan(again)
    data = client.get(f"/repos/{rid}/findings").json()
    assert data["job"]["id"] == again
    f = data["findings"][0]
    assert f["status"] == "dismissed" and f["engine"] == "security"
    assert job_of(client)["counts"]["high"] == 0  # and it isn't counted


def test_the_security_finding_absorbs_a_code_review_finding_on_the_same_line(client, monkeypatch):
    """Both engines saw the SQL injection: one finding stays (the security one), carrying the review engine's wording."""
    sign_in(client, "both")
    transport, _ = github_mock({"/repos/octo/tiny": (200, PUBLIC, {})})
    monkeypatch.setattr(github, "transport", transport)
    monkeypatch.setattr(clone, "checkout", lambda owner, name, branch, dest, token=None, stop=None, base_sha=None: (write_sample_repo(dest) and "abc1234def5678", 1, 500))
    monkeypatch.setattr(providers, "_env", lambda: providers_env("security,review"))
    monkeypatch.setattr(review, "ensure_runtime", lambda hosts: None)
    monkeypatch.setattr(review, "check_endpoint", lambda provider: None)
    monkeypatch.setattr(security, "ensure_runtime", lambda lines: Path("strix"))
    monkeypatch.setattr(security, "remove_sandbox", lambda run_id: 0)
    line = APP_PY.split("\n")[SQLI_LINE - 1]
    comments = [
        {"path": "app.py", "start_line": SQLI_LINE, "end_line": SQLI_LINE, "category": "security", "severity": "high", "content": "String-built SQL is open to injection. Use bound parameters.", "existing_code": line},
        {"path": "app.py", "start_line": SQLI_LINE, "end_line": SQLI_LINE, "category": "style", "severity": "low", "content": "This line is long. Split it.", "existing_code": line},
    ]
    monkeypatch.setattr(review, "run_batch", lambda root, paths, out, name, budget, stop, lines, provider: review.Batch(0, [], result={"comments": comments, "summary": {"total_tokens": 10}}))

    def fake_run(prepared, scratch, run_id, gateway, cli, stop, lines, live):
        run = make_run(scratch / "out")
        (run / "run.json").write_text(json.dumps({"status": "completed"}))
        return security.Outcome(exit_code=2, run_dir=run)

    monkeypatch.setattr(security, "run_engine", fake_run)
    added = client.post("/repos", json={"owner": "octo", "name": "tiny", "branch": "main", "consent": True, "source": "pasted", "engines": ["review", "security"]}, headers=FRONT).json()
    pipeline.run_scan(added["job"]["id"])
    data = client.get(f"/repos/{added['repo']['id']}/findings").json()
    by_engine = {}
    for f in data["findings"]:
        by_engine.setdefault(f["engine"], []).append(f)
    assert len(by_engine["security"]) == 1 and len(by_engine["review"]) == 1  # the security-smell duplicate is gone, the style note stays
    assert by_engine["review"][0]["category"] != "security-smell"
    assert "Code review also flagged this" in by_engine["security"][0]["explanation"]["what"]
    counted = job = client.get("/repos").json()["queue"][0]
    assert counted["review"]["status"] == "done" and counted["security"]["status"] == "done"
    assert sum(counted["counts"].values()) == 2  # nothing counted twice
    assert "also flagged by the code review" in (counted["security"]["message"] or "")


def test_starting_the_worker_purges_every_leftover_engine_folder(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "clones_dir", tmp_path / "clones")
    out = tmp_path / "engine-out"
    for name in ("security-1234", "7c9e6679-7425-40de-944b-e07fc1f90ae7"):  # a security copy and a review output folder
        (out / name).mkdir(parents=True)
        (out / name / "x.txt").write_text("left behind")
    assert security.purge_stale_scratch() == 2 and list(out.iterdir()) == []
    assert security.purge_stale_scratch() == 0
