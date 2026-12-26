# Key rotation

Rotate every provider key and app secret **monthly**, and **immediately** on any exposure. Any key ever pasted into a chat, an issue,
a commit, a log or a screenshot counts as exposed, even if the message was deleted.

Real values are typed only by the person who runs the server, on the server or with `scripts\set-provider-key.ps1`. Nobody else handles them, and nothing
here prints one.

## Provider keys

1. Create the new key in the provider's console (one key per pool slot; never reuse one between environments).
2. Put it in with `scripts\set-provider-key.ps1` (local) or the server's secret store (production).
3. Restart the API and the worker. Check with `python -m app.check_providers` and `python -m app.check_providers --lane assistant`:
   statuses and key positions only, never a key.
4. Revoke the old key in the provider's console. Revoking is what actually ends an exposure.
5. Keys appear in logs only as HMAC key ids. To disable one key at once, remove it from its pool and restart, or revoke it at the provider:
   the chain marks a rejected key dead and moves on.

## FERNET_KEY (stored GitHub tokens)

Tokens are encrypted with `MultiFernet`: the first key encrypts, the others can still decrypt.

1. Generate a new key: `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`
2. Set `FERNET_KEY` to the new key and `FERNET_OLD_KEYS` to the old one. Restart the API and the worker.
3. Run `python -m app.rotate_keys`. It prints `{"rotated": n, "unreadable": n}`, counts only.
4. Remove `FERNET_OLD_KEYS` and restart. A token nobody can read shows as "not connected", and its owner reconnects GitHub.

If `FERNET_KEY` itself leaked: do the above, and treat every stored GitHub token as exposed, because the database may have gone with it.
Revoke them by rotating the GitHub OAuth app's client secret and asking users to reconnect.

## SESSION_SECRET (the OAuth cookie's signature)

Set a new value (`python -c "import secrets; print(secrets.token_urlsafe(48))"`) and restart. Sign-ins in progress restart; signed-in
sessions are unaffected, because they are random tokens stored as hashes.

## Sessions

An admin's or a user's "sign out everywhere" is `POST /auth/logout-everywhere`. To end every session on the server, run
`delete from sessions;` on the database: everyone signs in again.

## OAuth client secrets

Rotate at GitHub (Settings, Developer settings, OAuth Apps) and at Google (Credentials). Update the environment, restart, delete the old
secret. Check a sign-in with each provider.

## Database and Redis passwords, SMTP

Change the password on the service, update `DATABASE_URL`, `REDIS_URL` or `SMTP_PASSWORD`, restart the API and the worker.

## After any rotation

- `.\scripts\security-check.ps1` passes.
- The audit log has no unexpected `auth.login.failed` burst.
- The old value no longer works (try it once, from the server, against your own account).
