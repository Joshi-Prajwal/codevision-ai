"""The escape checklist of docs/security/sandbox-threat-model.md, run for real: a small container with the product's own sandbox flags
(app.engine.sandbox.run_flags), doing what a hostile engine would try. Needs Docker; without it these say so (skipped), and the
threat model says what that leaves unverified. No network is used: the containers have none."""

import subprocess
import uuid

import pytest

from app.engine import sandbox

IMAGE = "alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f"
CAPS = sandbox.Limits(cpus=0.5, memory="64m", pids=32, disk="", timeout_seconds=30)


def docker_ready() -> bool:
    try:
        return subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True, timeout=20).returncode == 0 or subprocess.run(["docker", "pull", "-q", IMAGE], capture_output=True, timeout=120).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


pytestmark = pytest.mark.skipif(not docker_ready(), reason="Docker isn't available here: see docs/security/sandbox-threat-model.md")


def inside(script: str, network: str = "none", read_only: bool = True, caps: sandbox.Limits = CAPS) -> subprocess.CompletedProcess:
    run_id = f"test-{uuid.uuid4().hex[:8]}"
    flags = sandbox.run_flags(run_id, network=network, read_only=read_only, caps=caps)
    return subprocess.run(["docker", "run", *flags, IMAGE, "sh", "-c", script], capture_output=True, text=True, timeout=90)


def test_the_flags_are_the_policy():
    flags = sandbox.run_flags("x", network="none", caps=CAPS)
    joined = " ".join(flags)
    assert "--cap-drop ALL" in joined and "--security-opt no-new-privileges" in joined and "--read-only" in joined and "--network none" in joined
    assert "--privileged" not in joined and "docker.sock" not in joined and "--pid=" not in joined and "--pid " not in joined and "--user 1000:1000" in joined


def test_it_runs_as_nobody_with_no_capabilities():
    out = inside("id -u; grep CapEff /proc/self/status").stdout
    assert out.split()[0] == "1000" and "0000000000000000" in out


def test_it_cant_gain_privileges():
    r = inside("grep NoNewPrivs /proc/self/status; su -c id root 2>&1 || true")
    assert "NoNewPrivs:\t1" in r.stdout and "uid=0" not in r.stdout


def test_no_host_file_docker_socket_or_secret_is_inside():
    out = inside("ls /var/run/docker.sock /run/docker.sock 2>&1; ls /host /repo 2>&1; env; cat /proc/1/environ | tr '\\0' '\\n'").stdout
    assert "No such file" in out
    for word in ("SESSION_SECRET", "FERNET", "API_KEY", "GITHUB", "DATABASE_URL", "TOKEN"):
        assert word not in out


def test_the_root_filesystem_is_read_only():
    r = inside("touch /etc/x 2>&1; touch /usr/bin/x 2>&1; touch /tmp/ok && echo tmp-ok")
    assert "Read-only file system" in r.stdout and "tmp-ok" in r.stdout


def test_no_network_no_metadata_no_host():
    r = inside("wget -q -T 3 -O- http://169.254.169.254/latest/meta-data/ 2>&1; echo ---; wget -q -T 3 -O- http://1.1.1.1 2>&1; echo ---; wget -q -T 3 -O- http://host.docker.internal 2>&1; echo ---; ip route 2>&1 | wc -l; cat /etc/resolv.conf | grep -c nameserver")
    assert "instance-id" not in r.stdout and r.stdout.count("---") == 3
    for chunk in r.stdout.split("---")[:3]:
        assert "unreachable" in chunk.lower() or "bad address" in chunk.lower() or "timed out" in chunk.lower() or "can't connect" in chunk.lower()


def test_a_fork_bomb_stops_at_the_pid_limit():
    r = inside("i=0; while [ $i -lt 200 ]; do sleep 3 & i=$((i+1)); done 2>&1; wait; echo finished")
    assert r.returncode in (0, 2, 137) and ("can't fork" in r.stdout + r.stderr or "Resource temporarily unavailable" in r.stdout + r.stderr or "cannot fork" in r.stdout + r.stderr)


def test_memory_exhaustion_kills_only_the_container():
    r = inside("tail /dev/zero")
    assert r.returncode == 137


def test_a_disk_fill_stops_at_the_scratch_limit():
    r = inside("dd if=/dev/zero of=/tmp/fill bs=1M count=400 2>/dev/null; wc -c < /tmp/fill", caps=sandbox.Limits(cpus=0.5, memory="512m", pids=32, disk="", timeout_seconds=30))
    assert int(r.stdout.split()[-1]) <= 256 * 1024 * 1024


def test_a_container_sees_no_other_process():
    other = subprocess.Popen(["docker", "run", "--rm", "--label", f"{sandbox.LABEL}=test-sibling", "--network", "none", IMAGE, "sleep", "15"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        r = inside("ps -o args | grep -c '^sleep 15'; kill -9 1 2>&1; echo done")
        assert r.stdout.split()[0] == "0"  # the sibling's process isn't there to see, or to kill
    finally:
        other.kill()
        sandbox.cleanup("test-sibling")


def test_symlinks_lead_nowhere_outside():
    r = inside("ln -s / /tmp/root; ln -s /proc/1/root /tmp/p; cat /tmp/root/etc/shadow 2>&1; ls /tmp/p/ 2>&1 | head -3; cat /etc/shadow 2>&1")
    assert "root:" not in r.stdout


def test_cleanup_removes_everything_the_job_labelled():
    run_id = f"test-{uuid.uuid4().hex[:8]}"
    network = sandbox.create_network(run_id)
    assert network == f"{sandbox.NETWORK_PREFIX}{run_id}"
    started = subprocess.run(["docker", "run", "-d", "--label", f"{sandbox.LABEL}={run_id}", "--network", network, IMAGE, "sleep", "60"], capture_output=True, text=True, timeout=60)
    assert started.returncode == 0, started.stderr
    assert sandbox.cleanup(run_id) == (1, 1)
    assert subprocess.run(["docker", "ps", "-aq", "--filter", f"label={sandbox.LABEL}={run_id}"], capture_output=True, text=True).stdout.strip() == ""
    assert subprocess.run(["docker", "network", "ls", "-q", "--filter", f"label={sandbox.LABEL}={run_id}"], capture_output=True, text=True).stdout.strip() == ""


def test_an_internal_network_has_no_way_out():
    run_id = f"test-{uuid.uuid4().hex[:8]}"
    network = sandbox.create_network(run_id)
    try:
        r = inside("wget -q -T 3 -O- http://1.1.1.1 2>&1; echo end", network=network)
        assert "end" in r.stdout and "<html" not in r.stdout.lower()
    finally:
        sandbox.cleanup(run_id)
