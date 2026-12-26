"""Stopping a clone kills git's process tree only while git still runs: an exited git's PID may already belong to another
process, whose whole tree a kill by PID would take down. On POSIX git leads its own process group, and the whole group dies."""

import contextlib
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from app import clone


def _start(code: str, own_group: bool = True) -> subprocess.Popen:
    return subprocess.Popen(
        [sys.executable, "-c", code], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        start_new_session=own_group and os.name != "nt",  # as clone._git starts git
    )


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    with contextlib.suppress(OSError):  # an orphan not yet reaped (a zombie) has ended too
        return Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1][0] != "Z"
    return True


def test_an_exited_process_is_never_killed_by_pid(monkeypatch):
    calls = []
    monkeypatch.setattr(clone.subprocess, "run", lambda *a, **kw: calls.append(a))
    monkeypatch.setattr(clone.os, "killpg", lambda *a: calls.append(a), raising=False)
    done = _start("pass")
    done.wait()
    clone._kill_tree(done)
    assert calls == []


def test_a_running_process_is_killed():
    running = _start("import time; time.sleep(30)")
    clone._kill_tree(running)
    running.wait(timeout=5)


def test_a_process_outside_its_own_group_is_still_killed_alone():
    running = _start("import time; time.sleep(30)", own_group=False)  # shares the test runner's group, which must survive
    clone._kill_tree(running)
    running.wait(timeout=5)


@pytest.mark.skipif(os.name == "nt", reason="POSIX process groups")
def test_a_child_of_the_killed_process_also_ends():
    parent = _start(
        "import subprocess, sys, time; c = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)']); print(c.pid, flush=True); time.sleep(30)"
    )
    child = int(parent.stdout.readline())
    assert _alive(child)
    clone._kill_tree(parent)
    parent.wait(timeout=5)
    deadline = time.monotonic() + 5
    while _alive(child):
        assert time.monotonic() < deadline, "the child outlived its killed parent"
        time.sleep(0.05)
