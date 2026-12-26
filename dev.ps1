# Starts CodeVision locally on Windows: Postgres + Redis (Docker), the database update (python -m alembic upgrade head, so a
# database left behind by newly pulled code never reaches the API), the API and the frontend, the last two in their own windows.
# The API runs scans itself, so no separate worker window is needed.
# One-time setup first (backend/.venv, backend/.env.local): backend/README.md -> "Run it locally".
#
#   powershell -ExecutionPolicy Bypass -File .\dev.ps1

$ErrorActionPreference = "Continue"
$root = $PSScriptRoot
$backend = Join-Path $root "backend"
$frontend = Join-Path $root "frontend"
$envFile = Join-Path $backend ".env.local"

if (-not (Test-Path (Join-Path $backend ".venv\Scripts\python.exe"))) {
    Write-Host "backend\.venv is missing. Do the one-time setup in backend/README.md -> 'Run it locally'." -ForegroundColor Red
    exit 1
}
if (-not (Test-Path $envFile)) {
    Write-Host "backend\.env.local is missing. Copy backend\.env.example to it and fill in SESSION_SECRET and FERNET_KEY." -ForegroundColor Red
    exit 1
}
$frontendEnv = Join-Path $frontend ".env.local"
if (-not (Test-Path $frontendEnv)) {
    Set-Content -Path $frontendEnv -Value "NEXT_PUBLIC_API_URL=http://localhost:8000"
    Write-Host "Created frontend\.env.local (NEXT_PUBLIC_API_URL=http://localhost:8000)."
}
if (-not (Select-String -Path $envFile -Pattern '^\s*(LLM_[A-Z0-9_]*API_KEY|LLM_LOCAL_MODEL)\s*=\s*\S' -Quiet)) {
    Write-Host "No model provider key in backend\.env.local: scans will run, but the code review and security stages are skipped." -ForegroundColor Yellow
    Write-Host "Add one with:  cd backend; .venv\Scripts\python -m app.setup_keys" -ForegroundColor Yellow
}

Write-Host "Starting Postgres and Redis (docker compose)..."
Push-Location $root
docker compose up -d
$up = $LASTEXITCODE
Pop-Location
if ($up -ne 0) {
    Write-Host "docker compose failed. Start Docker Desktop, wait until it says it is running, then run this again." -ForegroundColor Red
    exit 1
}

Write-Host "Updating the database to the code's version (python -m alembic upgrade head)..."
Push-Location $backend
$migrated = $false
for ($i = 0; $i -lt 20; $i++) {
    & .\.venv\Scripts\python.exe -m alembic upgrade head
    if ($LASTEXITCODE -eq 0) { $migrated = $true; break }
    Start-Sleep -Seconds 2  # Postgres is still starting
}
$revision = ""
if ($migrated) {
    $revision = (& .\.venv\Scripts\python.exe -m alembic current 2>&1 | ForEach-Object { "$_" } | Where-Object { $_ -match '^\w+( \(head\))?\s*$' } | Select-Object -First 1) -replace ' \(head\)', ''
}
Pop-Location
if (-not $migrated) {
    Write-Host "The database update failed, so the API was not started. Check DATABASE_URL in backend\.env.local and that Postgres is up (docker compose ps), then run this again." -ForegroundColor Red
    exit 1
}
Write-Host "Database is at $("$revision".Trim())" -ForegroundColor Green

if (-not (Test-Path (Join-Path $frontend "node_modules"))) {
    Write-Host "Installing frontend dependencies (first run only)..."
    Push-Location $frontend
    npm install
    Pop-Location
}

Start-Process powershell -ArgumentList "-NoExit", "-Command", "Set-Location '$backend'; `$host.UI.RawUI.WindowTitle = 'CodeVision API'; .\.venv\Scripts\uvicorn.exe app.main:app --reload --port 8000"
Start-Process powershell -ArgumentList "-NoExit", "-Command", "Set-Location '$frontend'; `$host.UI.RawUI.WindowTitle = 'CodeVision frontend'; npm run dev"

Write-Host ""
Write-Host "API:      http://localhost:8000/healthz" -ForegroundColor Green
Write-Host "App:      http://localhost:3000  (use localhost, not 127.0.0.1)" -ForegroundColor Green
Write-Host "Scans run inside the API window; 'python -m app.worker' in backend\ is optional."
