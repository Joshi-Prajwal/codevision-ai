# Builds the two CodeVision images on this machine (Docker Desktop must be running) and pushes them to a registry.
# Run from the repository root:   .\deploy\build-and-push.ps1 -Domain example.com -Owner ghcr.io/<your GitHub name>
# First time only, sign in with a GitHub token (scope write:packages):
#   docker login ghcr.io -u <your GitHub name>        (type the token when it asks for a password)
param(
  [Parameter(Mandatory)][string]$Domain,  # api.<Domain> is built into the web app
  [Parameter(Mandatory)][string]$Owner,
  [string]$Tag = "latest"
)
$ErrorActionPreference = "Stop"

if (-not (Test-Path ".\deploy\Dockerfile.backend")) {
  Write-Host "Run this from the repository root (the folder that contains 'deploy')." -ForegroundColor Red; exit 1
}
docker info *> $null
if ($LASTEXITCODE -ne 0) { Write-Host "Docker Desktop is not running. Start it and wait until it says 'Engine running'." -ForegroundColor Red; exit 1 }

Write-Host "== Building backend (linux/amd64) ..." -ForegroundColor Cyan
docker build --platform linux/amd64 -f deploy/Dockerfile.backend -t "$Owner/codevision-api:$Tag" .
if ($LASTEXITCODE -ne 0) { exit 1 }

Write-Host "== Building frontend (linux/amd64) ..." -ForegroundColor Cyan
docker build --platform linux/amd64 -f deploy/Dockerfile.frontend `
  --build-arg "NEXT_PUBLIC_API_URL=https://api.$Domain" `
  -t "$Owner/codevision-web:$Tag" .
if ($LASTEXITCODE -ne 0) { exit 1 }

Write-Host "== Pushing to GHCR ..." -ForegroundColor Cyan
docker push "$Owner/codevision-api:$Tag"
if ($LASTEXITCODE -ne 0) { exit 1 }
docker push "$Owner/codevision-web:$Tag"
if ($LASTEXITCODE -ne 0) { exit 1 }

Write-Host "Done. Now run the update command on the server (deploy/AWS-DEPLOY.md, step 6)." -ForegroundColor Green
