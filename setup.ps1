# NextMax API - Windows (PowerShell) setup
Set-Location $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js not found. Install Node 20+ from https://nodejs.org and re-run."
  exit 1
}
node scripts\setup.mjs
