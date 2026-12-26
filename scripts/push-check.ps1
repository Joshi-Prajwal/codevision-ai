# Runs the push checks, then pushes the current branch.
# Usage:  .\scripts\push-check.ps1           (check, then push)
#         .\scripts\push-check.ps1 -NoPush   (check only)
param([switch]$NoPush)

$root = git rev-parse --show-toplevel 2>$null
if (-not $root) { Write-Host "Not inside a git repository." -ForegroundColor Red; exit 1 }
Set-Location $root
$branch = (git branch --show-current).Trim()
$script:failed = $false
function Fail($m) { Write-Host "FAIL  $m" -ForegroundColor Red; $script:failed = $true }
function Ok($m)   { Write-Host "ok    $m" -ForegroundColor Green }

Write-Host "Branch: $branch"

# 1. nothing uncommitted
$dirty = @(git status --porcelain)
if ($dirty.Count -gt 0) { Fail "working tree is not clean (commit or stash first)"; $dirty | ForEach-Object { Write-Host "      $_" } }
else { Ok "working tree clean" }

# 2. the local secrets file is ignored
git check-ignore -q backend/.env.local
if ($LASTEXITCODE -eq 0) { Ok "backend/.env.local is ignored" } else { Fail "backend/.env.local is NOT ignored" }

# 3. only example env files are tracked
$envFiles = @(git ls-files | Where-Object { $_ -match "(^|/)\.env" -and $_ -notmatch "\.example$" })
if ($envFiles.Count -gt 0) { Fail "tracked env files other than examples:"; $envFiles | ForEach-Object { Write-Host "      $_" } }
else { Ok "only .env.example files are tracked" }

# 4. key-shaped strings outside the test fixtures
$keyPattern = 'AIza[0-9A-Za-z_-]{35}|gho_[0-9A-Za-z]{30,}|ghp_[0-9A-Za-z]{30,}|sk-[0-9A-Za-z]{30,}|sk_[0-9a-f]{40,}|nvapi-[0-9A-Za-z_-]{30,}|gsk_[0-9A-Za-z]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----'
   $keyHits = @(git grep -n -E $keyPattern -- . ":(exclude)backend/tests" ":(exclude)frontend/package-lock.json" ":(exclude)engines/*/src/*")
if ($keyHits.Count -gt 0) { Fail "key-shaped strings found (check each one):"; $keyHits | Select-Object -First 20 | ForEach-Object { Write-Host "      $_" } }
else { Ok "no key-shaped strings outside test fixtures" }

# 5. build-day and phase wording must not appear anywhere
$dayPattern = 'day[ _-]?[0-9]|day (one|two|three|four|five)|phase[ _-]?[0-9]'
   $dayHits = @(git grep -n -i -E $dayPattern -- . ":(exclude)engines/*/src/*")
if ($dayHits.Count -gt 0) { Fail "day/phase wording found:"; $dayHits | Select-Object -First 20 | ForEach-Object { Write-Host "      $_" } }
else { Ok "no day/phase wording" }

if ($script:failed) { Write-Host "`nChecks failed. Nothing was pushed." -ForegroundColor Red; exit 1 }
if ($NoPush) { Write-Host "`nAll checks passed. (-NoPush: not pushing.)" -ForegroundColor Green; exit 0 }

if ($branch -eq "main" -or $branch -eq "master") {
  $answer = Read-Host "You are on $branch. Push it? (type yes)"
  if ($answer -ne "yes") { Write-Host "Not pushed."; exit 0 }
}

git push -u origin $branch
if ($LASTEXITCODE -ne 0) { Write-Host "Push failed." -ForegroundColor Red; exit 1 }

$remote = (git remote get-url origin).Trim() -replace '\.git$', ''
Write-Host "`nPushed. Open a pull request:  $remote/pull/new/$branch" -ForegroundColor Green