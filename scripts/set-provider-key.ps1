# Saves one setting into backend/.env.local with a hidden prompt, so a key is never pasted into a chat or an editor.
# Usage:  .\scripts\set-provider-key.ps1 -Name LLM_INCEPTION_KEYS
#         .\scripts\set-provider-key.ps1 -Name LLM_INCEPTION_KEYS -FromClipboard   (copy the value first; the clipboard is cleared after)
# Only that one line is written or replaced. Nothing is ever printed but the setting's name and the save time.
# -EnvFile and -Secret exist for the script's own test, which runs it on a temporary file with a fake value.
param(
  [Parameter(Mandatory = $true)][string]$Name,
  [string]$EnvFile = "",
  [securestring]$Secret = $null,
  [switch]$FromClipboard
)
$ErrorActionPreference = "Stop"

if ($Name -cnotmatch '^[A-Z][A-Z0-9_]*$') { Write-Host "The setting name must look like LLM_NAME_KEYS." -ForegroundColor Red; exit 1 }
if (-not $EnvFile) { $EnvFile = Join-Path (Split-Path -Parent $PSScriptRoot) "backend\.env.local" }
$EnvFile = [IO.Path]::GetFullPath($EnvFile)

if ([IO.Path]::GetFileName($EnvFile) -cne ".env.local") { Write-Host "The file must be named exactly .env.local." -ForegroundColor Red; exit 1 }
if (Test-Path -LiteralPath ($EnvFile + ".txt")) {
  Write-Host "Warning: a .env.local.txt sits next to it. The app does not read that file; delete it after moving what it holds." -ForegroundColor Yellow
}

if ($FromClipboard) {
  Write-Host "Copy the value for $Name now, then come back here and press Enter." -ForegroundColor Cyan
  [void][Console]::ReadLine()
  $value = [string](Get-Clipboard -Raw)
} else {
  if ($null -eq $Secret) { $Secret = Read-Host "Value for $Name (hidden)" -AsSecureString }
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secret)
  try {
    $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  }
}

try {
  $value = $value.Trim()
  if (-not $value) { Write-Host "Nothing typed: nothing was saved." -ForegroundColor Yellow; exit 1 }
  if ($value -match "[\r\n]") { Write-Host "The value has a line break: nothing was saved." -ForegroundColor Red; exit 1 }
  if ($Name -like "*_KEYS" -and $value -match "\s") { Write-Host "That doesn't look like a key (it has spaces): nothing was saved. Copy the key itself and try again." -ForegroundColor Red; exit 1 }

  $utf8 = New-Object Text.UTF8Encoding($false)
  $text = ""
  if (Test-Path -LiteralPath $EnvFile) {
    $text = $utf8.GetString([IO.File]::ReadAllBytes($EnvFile)).TrimStart([char]0xFEFF)
  }
  $newline = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
  $lines = New-Object Collections.Generic.List[string]
  if ($text) { $lines.AddRange([string[]]($text -split [regex]::Escape($newline))) }

  $setting = "$Name=$value"
  $pattern = "^\s*" + [regex]::Escape($Name) + "\s*="
  $at = -1
  for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -match $pattern) { $at = $i; break } }
  if ($at -ge 0) {
    $lines[$at] = $setting
  } elseif ($lines.Count -gt 0 -and $lines[$lines.Count - 1] -eq "") {
    $lines.Insert($lines.Count - 1, $setting)
  } else {
    $lines.Add($setting)
    $lines.Add("")
  }
  [IO.File]::WriteAllBytes($EnvFile, $utf8.GetBytes(($lines -join $newline)))
  $saved = (Get-Item -LiteralPath $EnvFile).LastWriteTime
  if ($FromClipboard) { Set-Clipboard -Value " " }
  Write-Host "Saved $Name at $saved." -ForegroundColor Green
} finally {
  $value = $null
  $setting = $null
  $lines = $null
  $text = $null
}
