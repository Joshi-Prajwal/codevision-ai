"""One sandbox policy for every Worker that runs code or an engine in a container (Stage 4).

Rules, applied the same way everywhere:
  * no network except the job's model gateway (and, for the Auditor's build phase only, network during `docker build`,
    removed before the audit);
  * every Linux capability dropped, ``no-new-privileges``, never privileged, no Docker socket mounted, a non-root user;
  * a read-only root filesystem where the engine allows, tmpfs scratch, and CPU / memory / PID / disk / time caps;
  * a per-job isolated network and volume, labelled with the job's run id;
  * guaranteed cleanup on success, failure, cancel and restart — a startup sweep removes anything a crash left.

If Docker is not available, every Worker that needs it is "unavailable: sandbox not available" and the deterministic
rules still run; nothing is faked.

This module is the single place that knows the policy. The reviewer and attacker Workers run their engine through its
own hardened runner (app.review / app.security), which already follows this policy — ``run_flags`` here is the same set,
kept in one place and used by the Auditor's audit container and by any future Worker. ``available`` / ``cleanup`` /
``sweep`` are shared by all of them."""

from __future__ import annotations

import subprocess
from dataclasses import dataclass

from app import review
from app.config import settings

LABEL = "cv-engine-run"  # every sandbox container carries LABEL=<job run id>, so cleanup finds them all
NETWORK_PREFIX = "cv-job-"  # per-job isolated networks


@dataclass(frozen=True)
class Limits:
    """Resource caps for one sandbox container. Defaults come from ENGINE_SANDBOX_* (see app.config)."""

    cpus: float
    memory: str
    pids: int
    disk: str  # per-container writable-layer cap (--storage-opt size=, where the storage driver supports it)
    timeout_seconds: int


def limits() -> Limits:
    return Limits(
        cpus=settings.engine_sandbox_cpus,
        memory=settings.engine_sandbox_memory,
        pids=settings.engine_sandbox_pids,
        disk=settings.engine_sandbox_disk,
        timeout_seconds=settings.engine_sandbox_timeout_seconds,
    )


def docker_available() -> bool:
    """Is Docker running? One quick call; never raises."""
    try:
        return review._docker("version", "--format", "{{.Server.Version}}", timeout=20).returncode == 0
    except (FileNotFoundError, OSError, subprocess.SubprocessError):
        return False


def run_flags(run_id: str, *, network: str, read_only: bool = True, caps: Limits | None = None, user: str = "1000:1000") -> list[str]:
    """The canonical ``docker run`` flags for a sandbox container (without ``docker run`` itself or the image/command).

    ``network`` is the job's isolated network name, or ``"none"`` for no network at all. Capabilities are all dropped,
    privileges can never grow, the Docker socket is never mounted, the user is non-root, and the root filesystem is
    read-only (with tmpfs scratch) unless the engine must write to it. Resource caps bound CPU, memory, processes and
    the writable layer."""
    caps = caps or limits()
    flags = [
        "--rm",
        "--label", f"{LABEL}={run_id}",
        "--network", network,
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--user", user,
        "--cpus", str(caps.cpus),
        "--memory", caps.memory,
        "--memory-swap", caps.memory,  # no swap beyond the memory cap
        "--pids-limit", str(caps.pids),
        "--tmpfs", "/tmp:size=256m",
    ]
    if read_only:
        flags += ["--read-only"]
    if caps.disk:
        # Only some storage drivers (overlay2 on xfs with pquota) honour this; it is best-effort and never fatal.
        flags += ["--storage-opt", f"size={caps.disk}"]
    return flags


def create_network(run_id: str) -> str:
    """An internal (no route out) Docker network for one job. Returns its name; falls back to "none" if it can't be made."""
    name = f"{NETWORK_PREFIX}{run_id}"
    made = review._docker("network", "create", "--internal", "--label", f"{LABEL}={run_id}", name, timeout=30)
    return name if made.returncode == 0 else "none"


GATE_IMAGE = "codevision/job-gate:1"
GATE_ALIAS = "cv-gateway"
GATE_PORT = 8080


class GateError(Exception):
    """The job's network or its gate could not be set up (a plain reason; never a key, host or model name)."""


def ensure_gate_image() -> None:
    if review._docker("image", "inspect", GATE_IMAGE).returncode != 0:
        if review._docker("build", "-t", GATE_IMAGE, str(review.ENGINES / "job-gate"), timeout=600).returncode != 0:
            raise GateError("The sandbox's network gate image couldn't be built.")


def open_gate(run_id: str, gateway_port: int) -> tuple[str, str]:
    """A per-job internal network (no route out) whose only exit is a gate container forwarding one port to the job's
    model gateway on the host. Returns (network name, the gateway's base URL as the sandbox sees it). The sandbox gets
    that address and the job's short-lived token, nothing else: no proxy, no other host, no internet. Both carry the
    job's label, so ``cleanup(run_id)`` (and the startup ``sweep``) removes them."""
    network = f"{NETWORK_PREFIX}{run_id}"
    gate = f"cv-gate-{run_id}"
    review._docker("rm", "-f", gate, timeout=30)
    review._docker("network", "rm", network, timeout=30)
    if review._docker("network", "create", "--internal", "--label", f"{LABEL}={run_id}", network, timeout=30).returncode != 0:
        raise GateError("The sandbox's isolated network couldn't be created.")
    started = review._docker(
        "run", "-d", "--name", gate, "--label", f"{LABEL}={run_id}",
        "--add-host", "host.docker.internal:host-gateway",
        "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--memory", "32m", "--cpus", "0.5", "--pids-limit", "64",
        GATE_IMAGE, f"TCP-LISTEN:{GATE_PORT},fork,reuseaddr", f"TCP:host.docker.internal:{gateway_port}",
        timeout=60,
    )
    if started.returncode != 0 or review._docker("network", "connect", "--alias", GATE_ALIAS, network, gate, timeout=30).returncode != 0:
        cleanup(run_id)
        raise GateError("The sandbox's network gate couldn't start.")
    return network, f"http://{GATE_ALIAS}:{GATE_PORT}/v1"


def cleanup(run_id: str) -> tuple[int, int]:
    """Remove every container and network this job labelled. Returns (containers, networks) removed. Never raises."""
    containers = networks = 0
    try:
        ids = review._docker("ps", "-aq", "--filter", f"label={LABEL}={run_id}", timeout=30).stdout.split()
        if ids:
            review._docker("rm", "-f", *ids, timeout=60)
            containers = len(ids)
        nets = review._docker("network", "ls", "-q", "--filter", f"label={LABEL}={run_id}", timeout=30).stdout.split()
        if nets:
            review._docker("network", "rm", *nets, timeout=30)
            networks = len(nets)
    except (OSError, subprocess.SubprocessError):
        pass
    return containers, networks


def sweep() -> tuple[int, int]:
    """Remove every engine sandbox container and network left by a crashed job (run at worker startup, when nothing of
    the engine can be running). Returns (containers, networks) removed. Never raises."""
    containers = networks = 0
    try:
        ids = review._docker("ps", "-aq", "--filter", f"label={LABEL}", timeout=30).stdout.split()
        if ids:
            review._docker("rm", "-f", *ids, timeout=60)
            containers = len(ids)
        nets = review._docker("network", "ls", "-q", "--filter", f"label={LABEL}", timeout=30).stdout.split()
        if nets:
            review._docker("network", "rm", *nets, timeout=30)
            networks = len(nets)
    except (OSError, subprocess.SubprocessError):
        pass
    return containers, networks
