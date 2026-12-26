# The monthly security routine's cheap checks, in one command. Reads tracked files and git history only: it never opens backend/.env.local.
# Usage:  .\scripts\security-check.ps1            (everything)
#         .\scripts\security-check.ps1 -SkipTests (no backend run: no Postgres or Redis needed)
param([switch]$SkipTests)

$root = git rev-parse --show-toplevel 2>$null
if (-not $root) { Write-Host "Not inside a git repository." -ForegroundColor Red; exit 1 }
Set-Location $root
$script:failed = $false
function Fail($m) { Write-Host "FAIL  $m" -ForegroundColor Red; $script:failed = $true }
function Ok($m)   { Write-Host "ok    $m" -ForegroundColor Green }
function Note($m) { Write-Host "note  $m" -ForegroundColor Yellow }

# 1. nothing sensitive is tracked
$sensitive = @(git ls-files | Where-Object { $_ -match "(^|/)\.env($|\.)" -and $_ -notmatch "\.example$" })
$sensitive += @(git ls-files | Where-Object { $_ -match "\.(pem|key|p12|pfx|sqlite3?|db|dump|bak|har)$" })
if ($sensitive.Count -gt 0) { Fail "sensitive files are tracked:"; $sensitive | ForEach-Object { Write-Host "      $_" } } else { Ok "no sensitive file is tracked" }
git check-ignore -q backend/.env.local
if ($LASTEXITCODE -eq 0) { Ok "backend/.env.local is ignored" } else { Fail "backend/.env.local is NOT ignored" }

# 2. key shapes in tracked files
$keyPattern = 'AIza[0-9A-Za-z_-]{35}|gho_[0-9A-Za-z]{30,}|ghp_[0-9A-Za-z]{30,}|github_pat_[0-9A-Za-z_]{30,}|bsk-[0-9A-Za-z_-]{30,}|sk_live_[0-9a-zA-Z]{20,}|nvapi-[0-9A-Za-z_-]{30,}|gsk_[0-9A-Za-z]{30,}|xox[abprs]-[0-9A-Za-z-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----'
$hits = @(git grep -l -E $keyPattern -- . ":(exclude)backend/tests" ":(exclude)frontend/package-lock.json" ":(exclude)engines/*/src/*")
if ($hits.Count -gt 0) { Fail "key-shaped strings in (values not shown):"; $hits | ForEach-Object { Write-Host "      $_" } } else { Ok "no key-shaped string in tracked files" }

# 3. full history scan (gitleaks in Docker, on a mirror: the working folder and its env files are never mounted)
if (Get-Command docker -ErrorAction SilentlyContinue) {
  $mirror = Join-Path ([IO.Path]::GetTempPath()) ("cv-mirror-" + [guid]::NewGuid())
  git clone -q --mirror (git rev-parse --git-common-dir) $mirror
  Copy-Item .gitleaks.toml (Join-Path $mirror "gitleaks.toml")
  docker run --rm -v "${mirror}:/repo" zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f git /repo --config /repo/gitleaks.toml --no-banner --redact --log-opts=--all
  if ($LASTEXITCODE -eq 0) { Ok "gitleaks: no leak in any commit" } else { Fail "gitleaks found something (values are redacted above)" }
  Remove-Item -Recurse -Force $mirror
} else { Note "Docker isn't running: history scan NOT done" }

# 4. pinning and workflow permissions
node scripts/check-pinning.mjs
if ($LASTEXITCODE -eq 0) { Ok "actions and images are pinned" } else { Fail "something isn't pinned" }

# 5. dependency audits
Push-Location backend
$python = if (Test-Path .venv/Scripts/python.exe) { ".venv/Scripts/python.exe" } else { "python" }
& $python -m pip_audit --version *> $null
if ($LASTEXITCODE -eq 0) {
  # One reviewed exception, for one advisory (docs/security/exceptions.md). It ends by itself after 16 January 2027 (UTC).
  $ignore = @()
  if ((Get-Date).ToUniversalTime() -lt [datetime]"2027-01-17") { $ignore = @("--ignore-vuln", "CVE-2026-137940") }
  & $python -m pip_audit -r requirements.lock --no-deps --disable-pip @ignore
  if ($LASTEXITCODE -eq 0) { Ok "pip-audit: nothing without a reviewed exception" } else { Fail "pip-audit found advisories" }
} else { Note "pip-audit isn't installed here (pip install pip-audit): Python audit NOT done" }
Pop-Location
node scripts/npm-audit-gate.mjs prod
if ($LASTEXITCODE -eq 0) { Ok "npm audit: production dependencies pass the gate" } else { Fail "npm audit gate failed" }

# 6. headers, redaction, limits (the fast part of the security suite)
if (-not $SkipTests) {
  Push-Location backend
  & $python -m pytest tests/security/test_headers_and_config.py tests/security/test_redaction.py tests/security/test_rate_limits.py -q
  if ($LASTEXITCODE -eq 0) { Ok "header, redaction and limit tests pass" } else { Fail "security tests failed" }
  Pop-Location
}

if ($script:failed) { Write-Host "`nSecurity check FAILED." -ForegroundColor Red; exit 1 }
Write-Host "`nSecurity check passed. Anything marked note was not checked." -ForegroundColor Green
