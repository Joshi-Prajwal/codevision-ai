"""The real security engine end to end: real Strix, its real Docker sandbox and report writer, the real gateway;
only the model is scripted (tests/fake_llm.py). Opt-in because it needs Docker, the installed engine and its
sandbox image:

    CV_STRIX_INTEGRATION=1 python -m pytest tests/test_security_live.py
"""

import os
import queue
import subprocess
import threading
import time

import pytest
from strix_scripted import SQLI_LINE, run_scripted, script, write_sample_repo

from app import review, security

pytestmark = pytest.mark.skipif(not os.environ.get("CV_STRIX_INTEGRATION"), reason="opt-in: needs Docker, the engine and its sandbox image")


def containers(run_id: str) -> list[str]:
    return review._docker("ps", "-aq", "--filter", f"label={security.RUN_LABEL}={run_id}", timeout=30).stdout.split()


def strix_processes() -> int:
    if os.name != "nt":
        return 0
    return subprocess.run(["tasklist", "/FI", "IMAGENAME eq strix.exe"], capture_output=True, text=True).stdout.count("strix.exe")


def test_the_real_engine_validates_a_poc_it_ran_in_its_sandbox(tmp_path):
    repo = write_sample_repo(tmp_path / "clone")
    outcome, gateway = run_scripted(repo, script(), tmp_path / "scan-a", run_id="cv-it-valid")
    assert outcome.exit_code == 2 and security.classify(outcome, gateway, 1) is None  # exit 2 = "vulnerabilities found", a complete run
    drafts, stats = security.parse(outcome.run_dir, repo)
    f = drafts[0]
    assert (f["start_line"], f["evidence_tier"], f["category"]) == (SQLI_LINE, "validated", "injection") and stats["validated"] == 1
    assert gateway.scripted and gateway.requests >= 3
    assert containers("cv-it-valid") == []  # the sandbox is gone


def test_the_real_engine_without_a_sandbox_run_is_only_an_ai_suggestion(tmp_path):
    repo = write_sample_repo(tmp_path / "clone")
    outcome, _ = run_scripted(repo, script(ran_poc=False), tmp_path / "scan-b", run_id="cv-it-unproven")
    drafts, stats = security.parse(outcome.run_dir, repo)
    assert drafts[0]["evidence_tier"] == "ai_suggestion" and stats["validated"] == 0


def test_cancel_kills_the_engine_process_tree_and_removes_its_sandbox_within_seconds(tmp_path):
    repo = write_sample_repo(tmp_path / "clone")
    stop = threading.Event()
    result = {}
    before = strix_processes()
    t = threading.Thread(target=lambda: result.update(zip(("outcome", "gateway"), run_scripted(repo, [{"sleep": 300, "say": "thinking"}], tmp_path / "scan-c", stop, run_id="cv-it-cancel"))))
    t.start()
    for _ in range(240):  # up to a minute for the sandbox to come up
        if containers("cv-it-cancel"):
            break
        time.sleep(0.25)
    assert containers("cv-it-cancel"), "the sandbox container never started"
    started = time.monotonic()
    stop.set()
    t.join(30)
    elapsed = time.monotonic() - started
    assert not t.is_alive() and result["outcome"].stopped
    assert containers("cv-it-cancel") == [] and strix_processes() <= before
    print(f"cancel: engine and sandbox gone after {elapsed:.1f}s")
    assert elapsed < 15
