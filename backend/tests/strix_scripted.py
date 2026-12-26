"""Run the REAL security engine (Strix, its Docker sandbox, its report writer) against the scripted model.

Only the "model" is scripted (tests/fake_llm.py); everything the engine writes is genuine. Used by the opt-in
integration tests (CV_STRIX_INTEGRATION=1) and to record the parser fixtures:

    python tests/strix_scripted.py --export tests/fixtures/strix_run

Nothing here is importable from the app, and anything found through the scripted model is discarded by the
security stage unless a test sets security.ALLOW_SCRIPTED."""

import argparse
import json
import queue
import shutil
import sqlite3
import sys
import tempfile
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from fake_llm import FakeLLM  # noqa: E402

from app import clone, providers, security  # noqa: E402
from app.gateway import Gateway  # noqa: E402

APP_PY = '''import sqlite3
from flask import Flask, request

app = Flask(__name__)
SECRET_KEY = "super-secret-signing-key-123456"


@app.route("/user")
def user():
    uid = request.args.get("id")
    cur = sqlite3.connect("db.sqlite").cursor()
    cur.execute(f"SELECT * FROM users WHERE id = {uid}")
    return str(cur.fetchall())


@app.route("/greet")
def greet():
    name = request.args.get("name", "")
    return "<h1>Hello " + name + "</h1>"
'''
SQLI_LINE = 12
POC_CODE = "import pathlib\nsrc = pathlib.Path('/workspace/repo/app.py').read_text()\nprint([l.strip() for l in src.splitlines() if 'cur.execute' in l])"


def write_sample_repo(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    (root / "app.py").write_text(APP_PY, newline="")
    return root


def report_args(**over) -> dict:
    args = {
        "title": "SQL injection in the user lookup route",
        "description": "The `id` query parameter is concatenated into a SQL statement.",
        "impact": "An unauthenticated attacker can read every row of the users table.",
        "target": "app.py",
        "technical_analysis": "`request.args.get('id')` flows into an f-string passed to `cur.execute` without parameterisation.",
        "poc_description": "1. Start the app.\n2. Request `/user?id=1 OR 1=1`.\n3. Observe that all users are returned.",
        "poc_script_code": POC_CODE,
        "remediation_steps": "Use a parameterised query so the value is never part of the SQL text.",
        "evidence": "```\n['cur.execute(f\"SELECT * FROM users WHERE id = {uid}\")']\n```",
        "assumptions": "The route is reachable by unauthenticated users.",
        "counterevidence": "No validation, ORM or WAF sits between the parameter and the query.",
        "confidence": "high",
        "severity_change_conditions": "Confirmation that the route is not internet-exposed would lower this to medium.",
        "fix_effort": "trivial",
        "cvss_breakdown": {"attack_vector": "N", "attack_complexity": "L", "privileges_required": "N", "user_interaction": "N", "scope": "U", "confidentiality": "H", "integrity": "L", "availability": "N"},
        "cwe": "CWE-89", "endpoint": "/user", "method": "GET",
        "code_locations": [{
            "file": "app.py", "start_line": SQLI_LINE, "end_line": SQLI_LINE, "label": "Bind the parameter",
            "snippet": '    cur.execute(f"SELECT * FROM users WHERE id = {uid}")',
            "fix_before": '    cur.execute(f"SELECT * FROM users WHERE id = {uid}")',
            "fix_after": '    cur.execute("SELECT * FROM users WHERE id = ?", (uid,))',
        }],
        "fix_verification": "Re-ran the PoC against the patched query: it returned no rows.",
    }
    args.update(over)
    return args


FINISH = {"executive_summary": "# Executive Summary\n\nOne issue.", "methodology": "# Methodology\n\nWhite-box review.", "technical_analysis": "# Analysis\n\nSQL injection.", "recommendations": "# Recommendations\n\nParameterise queries."}


def run_poc_step() -> dict:
    return {"call": "exec_command", "args": {"cmd": f"python3 - <<'PY'\n{POC_CODE}\nPY\n", "workdir": "/workspace/repo", "yield_time_ms": 5000}}


def poll_step() -> dict:
    return {"call": "write_stdin", "args": {"session_id": "$SESSION", "chars": "", "yield_time_ms": 5000}}


def script(*, ran_poc: bool = True, **report) -> list[dict]:
    steps = [run_poc_step(), poll_step()] if ran_poc else []
    return [*steps, {"call": "create_vulnerability_report", "args": report_args(**report)}, {"call": "finish_scan", "args": FINISH}]


def run_scripted(repo: Path, steps: list[dict], scratch: Path, stop: threading.Event | None = None, lines: queue.Queue | None = None, run_id: str | None = None):
    """Prepare `repo` like a scan does, run the real engine against the scripted model, return (outcome, gateway)."""
    fake = FakeLLM(steps).start()
    chain = providers.Chain([providers.Provider("scripted", fake.base, "scripted-key", "scripted-model")])
    stop = stop or threading.Event()
    lines = lines if lines is not None else queue.Queue()
    try:
        cli = security.ensure_runtime(lines)
        prepared = security.prepare_source(repo, scratch / "repo")
        with Gateway(queue.Queue(), stop, chain=chain, interval=0) as gateway:
            outcome = security.run_engine(prepared, scratch, run_id or f"cv-test-{scratch.name[-8:]}", gateway, cli, stop, lines, security.Live())
        return outcome, gateway
    finally:
        fake.stop()


def export(target: Path) -> None:
    """Record a real run as parser fixtures: its vulnerabilities.json and agent history (local paths scrubbed)."""
    work = Path(tempfile.mkdtemp(prefix="cv-fixture-"))
    try:
        repo = write_sample_repo(work / "repo")
        outcome, _ = run_scripted(repo, script(), work / "scratch")
        assert outcome.run_dir, outcome.stderr[-5:]
        target.mkdir(parents=True, exist_ok=True)
        reports = json.loads((outcome.run_dir / "vulnerabilities.json").read_text(encoding="utf-8"))
        (target / "vulnerabilities.json").write_text(json.dumps(reports, indent=2), encoding="utf-8")
        db = sqlite3.connect(outcome.run_dir / ".state" / "agents.db")
        messages = {}
        for session, data in db.execute("select session_id, message_data from agent_messages order by id"):
            scrubbed = data.replace(str(work).replace("\\", "\\\\"), "/tmp/scan")
            messages.setdefault(session, []).append(json.loads(scrubbed))
        (target / "agent_messages.json").write_text(json.dumps(messages, indent=2), encoding="utf-8")
        print(f"recorded {len(reports)} report(s) and {sum(map(len, messages.values()))} agent messages in {target}")
    finally:
        security.cleanup_scratch(work)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--export", type=Path, required=True)
    export(parser.parse_args().export)
