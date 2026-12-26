# Data inventory

What is stored, where, and for how long. `python -m app.retention` is the daily job. "Delete my account and data" (Settings) removes everything marked
**account**, and is covered by `tests/test_account_data.py` and `tests/security/test_sessions_audit_caps.py`.

| Data | Where | Kept | Removed by |
|---|---|---|---|
| Name, verified email, avatar URL, provider ids | Postgres `users`, `user_identities` | Until deleted | account |
| GitHub token | Postgres, Fernet-encrypted. Never returned, logged, or sent to a model | Until disconnected | account, disconnect |
| Sessions | Postgres `sessions`, SHA-256 of the token only. 7 days idle, 30 days absolute | Until expiry or logout | account, logout, retention |
| OAuth state, nonce, PKCE verifier | Signed cookie in the browser, 10 minutes, single use | 10 minutes | expiry |
| Repository metadata, privacy mode, threat model | Postgres | Until removed | account, Remove repository |
| Clones (masked when shown, real text on disk) | `CLONES_DIR`, one folder per repository and branch | `RETENTION_CLONE_DAYS` (30) unused | retention, account, Remove repository |
| Scan logs (masked) | Postgres `scan_logs` | `RETENTION_LOG_DAYS` (90) | retention, account |
| Findings, explanations, fixes, reports | Postgres | Until the repository or account goes | account, Remove repository |
| Assistant conversations, change sets, working copies (masked) | Postgres | Until deleted | account, delete conversation |
| Usage counts | Postgres `model_usage`, `token_ledger`: numbers only | Until the account goes | account |
| Feedback and re-encoded screenshots (no metadata) | Postgres | Until the account goes | account |
| Audit log | Postgres, append-only | `RETENTION_AUDIT_DAYS` (365). On account deletion one minimal row stays | retention, account |
| Rate-limit counters, live events, kill switch | Redis, seconds to minutes (the kill switch until cleared) | Short-lived | expiry |
| Application logs | The server's log files, masked by `app/redact.py` | Set at the host: 30 days suggested | log rotation |

## What leaves the server

- **To GitHub**: the user's own requests with their own token.
- **To a model endpoint**: masked code, for repositories whose privacy mode allows it. Private code never goes to a cloud provider unless the
  operator marked that provider `PRIVATE_OK`. Keys, tokens, environment values and other users' data are never included.
- **To the mail server** (when configured): feedback notifications and replies.
- **To the browser**: nothing from a third party: fonts and the code editor are served by the app, and no analytics or external scripts exist.
  The only external images are profile pictures from GitHub and Google (`referrerPolicy="no-referrer"`).

## Public demo notice (suggested text)

> This is a public demo. Sign-in uses GitHub or Google. Public code you scan is sent to third-party AI services for
> analysis, with detected secrets masked first. Don't scan code you aren't allowed to share. Data may be deleted at any time, and you can delete your
> account and everything stored about you in Settings. No warranty.
