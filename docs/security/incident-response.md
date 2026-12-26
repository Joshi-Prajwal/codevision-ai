# Incident response

Short and in order. Stop the harm first, understand it second, write it down throughout.

## 1. Stop

| What | How | Effect |
|---|---|---|
| Stop all scans and model calls | Admin panel API `PUT /admin/kill-switch` `{"engaged": true, "reason": "..."}`, or `KILL_SWITCH=true` and restart | Takes effect at once in the API and the workers. If Redis is down the switch reads as engaged. |
| Stop the sandbox engines only | `ENGINE_KILL_SWITCH=true`, restart | The deterministic rules still run. |
| Turn off the security engine | `SECURITY_ENGINE_ENABLED=false`, restart | Code Review keeps working. |
| Turn off the assistant | `AGENT_BETA_ENABLED=false`, restart | |
| Disable one provider key | Remove it from its pool and restart, or revoke it at the provider | The next key takes over; the key id shows in the logs. |
| End sessions | `POST /auth/logout-everywhere` for an account, `delete from sessions;` for everyone | |
| Take the service down | Stop the API at the reverse proxy | Data stays. |

## 2. Keep the evidence

Before restarting anything that matters: copy the application logs and export `audit_log`
(`copy (select * from audit_log order by id) to stdout csv`). The table is append-only, and nothing but account deletion and retention
removes rows. Note the time things started, in UTC.

## 3. Rotate

Anything the incident could have touched: follow [key-rotation.md](key-rotation.md). Assume a leaked database means leaked GitHub tokens only
if `FERNET_KEY` leaked as well. A leaked server environment means everything in it.

## 4. Find out what happened

- `audit_log`: `auth.login.failed`, `admin.denied`, `pr.approval.refused`, `account.delete`, `admin.*`, by `request_id`.
- Application logs: `rate limit reached`, `usage limit could not be checked`, `kill switch could not be read`.
- GitHub: the account's security log, and any `codevision/fix-*` branch or pull request nobody expected. CodeVision never writes to a default
  branch, so anything there didn't come through it.

## 5. Restore

Restore from an encrypted backup only after the cause is fixed (see [production-hardening.md](production-hardening.md), Backups). Release the
kill switch last: `PUT /admin/kill-switch` `{"engaged": false, "reason": "..."}`.

## 6. Tell people

If someone's data was exposed, tell them what, when and what to do, without waiting for a complete picture. Check the legal duties that apply
where the service runs (a personal-data breach usually has a deadline, often 72 hours). Record the incident, the cause and the fix, and add a
regression test.
