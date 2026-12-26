# Monthly security checklist

About an hour. Write the date and the result at the bottom.

1. Run `.\scripts\security-check.ps1` (or `scripts/security-check.sh`). It checks tracked files, the whole git history, pinning, dependency
   audits, headers, redaction and limits. Anything marked `note` was not checked: do it by hand.
2. Rotate every provider key and app secret ([key-rotation.md](key-rotation.md)).
3. Read the open Dependabot pull requests. Merge what passes CI. Never run `npm audit fix --force`.
4. Check [exceptions.md](exceptions.md): any exception past its review date gets fixed or re-reviewed.
5. Read the official advisories for the framework versions in use: Next.js, React, FastAPI, Starlette, Authlib, Pillow, cryptography.
6. Read the audit log: bursts of `auth.login.failed`, any `admin.denied`, any `pr.approval.refused`, every `admin.*`.
7. Check budgets: the Usage page, and the admin cloud card.
8. On the server: the OS updates applied, the firewall allows only 80 and 443 (and SSH from your address), backups ran, and restore one to a scratch
   database.
9. Run `python -m app.retention` if the timer isn't set, and check it reported sensible counts.
10. Regenerate the SBOMs when dependencies changed (commands in [exceptions.md](exceptions.md)).
11. Regenerate the endpoint inventory if routes changed: `cd backend && python ../scripts/endpoint-inventory.py`.

| Date | By | Result | Follow-up |
|---|---|---|---|
| | | | |
