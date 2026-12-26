#!/usr/bin/env bash
# The monthly security routine's cheap checks: the bash twin of security-check.ps1. Reads tracked files and git history only.
# Usage:  scripts/security-check.sh [--skip-tests]
set -u
root=$(git rev-parse --show-toplevel) || exit 1
cd "$root" || exit 1
failed=0
fail() { echo "FAIL  $1"; failed=1; }
ok() { echo "ok    $1"; }
note() { echo "note  $1"; }

if git ls-files | grep -E '(^|/)\.env($|\.)' | grep -vE '\.example$' | grep -q . || git ls-files | grep -qE '\.(pem|key|p12|pfx|sqlite3?|db|dump|bak|har)$'; then
  fail "sensitive files are tracked"
else
  ok "no sensitive file is tracked"
fi
git check-ignore -q backend/.env.local && ok "backend/.env.local is ignored" || fail "backend/.env.local is NOT ignored"

pattern='AIza[0-9A-Za-z_-]{35}|gho_[0-9A-Za-z]{30,}|ghp_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{30,}|bsk-[0-9A-Za-z_-]{30,}|sk_live_[0-9a-zA-Z]{20,}|nvapi-[0-9A-Za-z_-]{30,}|gsk_[0-9A-Za-z]{30,}|xox[abprs]-[0-9A-Za-z-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----'
hits=$(git grep -l -E "$pattern" -- . ':(exclude)backend/tests' ':(exclude)frontend/package-lock.json' ':(exclude)engines/*/src/*')
if [ -n "$hits" ]; then fail "key-shaped strings in (values not shown): $hits"; else ok "no key-shaped string in tracked files"; fi

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  mirror=$(mktemp -d)
  git clone -q --mirror "$(git rev-parse --git-common-dir)" "$mirror/repo.git"
  cp .gitleaks.toml "$mirror/repo.git/gitleaks.toml"
  if docker run --rm -v "$mirror/repo.git:/repo" zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f git /repo --config /repo/gitleaks.toml --no-banner --redact --log-opts=--all; then
    ok "gitleaks: no leak in any commit"
  else
    fail "gitleaks found something (values are redacted above)"
  fi
  rm -rf "${mirror:?}"
else
  note "Docker isn't running: history scan NOT done"
fi

node scripts/check-pinning.mjs && ok "actions and images are pinned" || fail "something isn't pinned"

python=python3
[ -x backend/.venv/bin/python ] && python=backend/.venv/bin/python
if "$python" -m pip_audit --version >/dev/null 2>&1; then
  # One reviewed exception, for one advisory (docs/security/exceptions.md). It ends by itself after 16 January 2027 (UTC).
  ignore=""
  if [[ "$(date -u +%F)" < "2027-01-17" ]]; then ignore="--ignore-vuln CVE-2026-137940"; fi
  "$python" -m pip_audit -r backend/requirements.lock --no-deps --disable-pip $ignore && ok "pip-audit: nothing without a reviewed exception" || fail "pip-audit found advisories"
else
  note "pip-audit isn't installed here: Python audit NOT done"
fi
node scripts/npm-audit-gate.mjs prod && ok "npm audit: production dependencies pass the gate" || fail "npm audit gate failed"

if [ "${1:-}" != "--skip-tests" ]; then
  (cd backend && "../$python" -m pytest tests/security/test_headers_and_config.py tests/security/test_redaction.py tests/security/test_rate_limits.py -q) && ok "header, redaction and limit tests pass" || fail "security tests failed"
fi

[ "$failed" -eq 0 ] && echo "Security check passed. Anything marked note was not checked." || { echo "Security check FAILED."; exit 1; }
