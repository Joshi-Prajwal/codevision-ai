# Production hardening

A checklist for anyone who runs CodeVision.ai on a public server. `docker-compose.yml` at the root is for one developer's machine: a development
password, an open Redis, loopback only. `deploy/` holds a small single-server example to start from ([AWS-DEPLOY.md](../../deploy/AWS-DEPLOY.md));
compare it with this page before you open a server to other people. Applying the list is the operator's job.

## Host

- **Firewall**: inbound 80 and 443 only, plus SSH from your own address. Everything else closed, at the cloud provider's security list and on the host.
- **SSH**: keys only (`PasswordAuthentication no`, `PermitRootLogin no`).
- **Updates**: `unattended-upgrades` for security updates; reboot when the kernel changes.
- **fail2ban** on SSH and on the proxy's 401/403/429 log.
- **Users**: the API and worker each run as their own low-privilege user, with `CLONES_DIR` owned by the worker's user and mode 700.
- **Separate VM for the sandbox engines**, if the security engine is opened to anyone but you.

## Reverse proxy

- TLS 1.2 or newer only, HSTS, HTTP redirected to HTTPS.
- Only the proxy publishes ports. Set `TRUSTED_PROXIES` to its address: without it every client counts as the proxy's one address.
- Set `X-Forwarded-For` by overwriting, not appending.
- Limits: `client_max_body_size 17m`, `client_header_timeout 10s`, `client_body_timeout 30s`, `keepalive_timeout 30s`, and connection limits per address. These are what stop
  slow-loris clients: uvicorn alone won't.
- WebSocket: `proxy_read_timeout 120s`, and pass `Upgrade`.
- SSE: `proxy_buffering off` on `/agent/sessions/`.
- Run uvicorn with `--ws-max-size 65536 --timeout-keep-alive 30 --limit-concurrency 512 --no-server-header --proxy-headers --forwarded-allow-ips <proxy>`.

## Compose (sketch)

```yaml
services:
  api:
    image: codevision-api@sha256:<digest>
    user: "10001:10001"
    read_only: true
    tmpfs: ["/tmp:size=64m"]
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    pids_limit: 256
    mem_limit: 1g
    cpus: 1.0
    env_file: /etc/codevision/api.env   # 600, owned by root; never in the repository or the image
    networks: [internal, edge]
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/healthz')"]
  postgres:
    image: postgres:16@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084
    networks: [internal]           # no ports: section at all
    command: ["postgres", "-c", "statement_timeout=60000", "-c", "idle_in_transaction_session_timeout=60000", "-c", "max_connections=60"]
  redis:
    image: redis:7@sha256:19f8c410eb398a34e767a57c9fd37cb9fb6e8c7b34439db8e8b856d861c10669
    command: ["redis-server", "--requirepass", "${REDIS_PASSWORD}", "--maxmemory", "256mb", "--maxmemory-policy", "noeviction"]
    networks: [internal]           # no ports: section at all
networks:
  internal: { internal: true }
  edge: {}
```

Never mount `/var/run/docker.sock` into a public-facing container. If the worker needs Docker for the engines, it runs on a separate host or VM, not beside the API.
Images are multi-stage, without dev tooling, tests or `.env` files (`.dockerignore` at the root already excludes them).

## Environment

Start from `backend/.env.production.example`. `APP_ENV=production` makes the app refuse to start on a default or missing secret, and turns off the API docs. The frontend is built
with `NEXT_PUBLIC_API_URL` set, which leaves mock mode out of the build (`npm run check` proves it).

## Backups

- Nightly `pg_dump`, encrypted (`age` or `gpg`) with a key kept off the server.
- Two places: the host's object storage and one elsewhere.
- `CLONES_DIR` needs no backup. `FERNET_KEY` is backed up separately from the database.
- **Restore test** monthly to a scratch database. A backup nobody restored is a hope.

## Monitoring and alerts

Uptime check on `/healthz` from outside. Application logs are structured enough to alert on these lines:

| Signal | Source | Suggested alert |
|---|---|---|
| 401/403/429 spike | proxy log, `rate limit reached` | over 100 a minute from one address |
| Repeated denied access | `admin.denied`, `pr.approval.refused` in `audit_log` | any `admin.denied` |
| Failed sign-ins | `auth.login.failed` in `audit_log` | over 20 in 5 minutes |
| Provider key dead | `provider ... answered 401` | any |
| Budget thresholds | Usage, `allowance` | 80% of a lane |
| Limiter or switch unavailable | `rate limiter unavailable`, `kill switch could not be read` | any |
| Disk | host | 80% on the clones volume |

See [incident-response.md](incident-response.md) for what to do when one fires.
