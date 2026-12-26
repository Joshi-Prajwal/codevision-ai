# Sandbox threat model

## What runs there

The analysis engines read hostile repositories and are driven by model output, so the assumption is that **code in the sandbox is attacker-controlled**.
The sandbox must keep it away from the host, the keys, other jobs and the network.

## Boundaries

The table describes the containers CodeVision starts itself: the Code Review engine, the auditor and the job gate. The security engine is different, see below.

| Boundary | Protection | Where |
|---|---|---|
| Container to host | Non-root user, all capabilities dropped, `no-new-privileges`, read-only root, tmpfs scratch, no Docker socket, no host mounts except the job's read-only copy | `app/engine/sandbox.py` `run_flags` |
| Container to network | A per-job `--internal` network. The only exit is the job gate: one TCP port, one target | `open_gate`, `engines/job-gate` |
| Sandbox to model keys | Keys stay in the API process. The sandbox holds a one-job token for the gateway, which puts the real key on forwarded requests | `app/gateway.py` |
| Gateway to provider | Only `/chat/completions` and `/models`, body capped at 32 MiB, token compared in constant time and expired after 4 hours, closed when the job ends | `app/gateway.py` |
| Job to job | Own container, network, scratch folder and label; cleanup by label, and a sweep at worker start | `cleanup`, `sweep` |
| Resource use | CPU, memory (no swap), PIDs, tmpfs size, wall clock, per-account token budget | `Limits`, `app/limits.py` |

### The security engine's own sandbox

The security engine is a third-party program that starts its own sandbox container. CodeVision limits that container's CPU, memory, processes, log size
and run time, labels it, and removes it when the scan ends. It differs from the table in two ways:

- It keeps Docker's default outbound network, because the engine reaches its sandbox through a published port. On a Linux host,
  `SECURITY_SANDBOX_NETWORK` puts it on an internal network.
- It keeps Docker's default capabilities plus `NET_ADMIN` and `NET_RAW`, which the engine's tools need.

It holds only the masked copy of the source, and no key. Run it on a separate host or VM before you open it to other people.

## Who may use it

Outside development, the security engine runs only for accounts in `SECURITY_ENGINE_ALLOWED_EMAILS` and admins. `ENGINE_AUDITOR_ENABLED` stays off by default.
The kill switch stops the gateway at once.

## Escape checklist

Results from `tests/security/test_sandbox_escape.py`, on Docker Desktop on Windows, with a stand-in Alpine container using the product's flags.

| Check | Result |
|---|---|
| Host file read (no host path inside) | Passed |
| Environment access (no secret in env or `/proc/1/environ`) | Passed |
| Network egress with `--network none` and with an `--internal` network | Passed |
| Metadata endpoint (169.254.169.254) | Passed (unreachable) |
| Fork bomb | Passed (stops at the PID limit) |
| Memory exhaustion | Passed (only the container is killed, exit 137) |
| Disk fill | Passed (stops at the 256 MiB scratch limit) |
| Symlink and path tricks | Passed (`/proc/1/root` and links give nothing; `/etc/shadow` unreadable) |
| Docker socket search | Passed (absent) |
| Reading other jobs' directories | Passed (nothing mounted) |
| Killing sibling processes | Passed (separate PID namespace) |
| Privilege gain (`su`, setuid) | Passed (`NoNewPrivs` set, capabilities zero) |
| Cleanup of containers and networks | Passed |

## NOT VERIFIED

- **The real engine images.** The checks ran on a stand-in. The security engine's own image was not run here: it would need real model calls, which the audit
  did not make.
- **The job gate end to end** with a live gateway on a Linux host. On Linux, `ENGINE_GATEWAY_BIND` must be the Docker bridge address, which also exposes the
  gateway to other containers on that bridge (they would still need the token).
- **`--storage-opt size`**: only some storage drivers honour it, so the writable layer of an engine that can't run read-only has no hard disk cap there.
- **A separate OS user for workers.** Clones are written by whatever user runs the API or worker. `production-hardening.md` specifies a dedicated one; it is not
  enforced by the code.
- **Kernel-level escapes.** Containers share the host kernel. A kernel or Docker bug defeats everything above. Keep the host patched, or run engines
  on a separate VM (recommended before opening the security engine to other people).

## Residual risk

- The security engine runs a third-party tool driven by a model. It sits behind the gate and holds no keys, but anything it can reach inside the job (the repository
  copy, the model API through the gateway) is available to a prompt-injected model.
- The gateway token lets the sandbox spend that account's budget until the job ends. The per-account limit caps the damage.
- A build phase, when enabled (`ENGINE_AUDITOR_BUILD`), runs the repository's own build **with network**. The auditor is off by default for that reason.
