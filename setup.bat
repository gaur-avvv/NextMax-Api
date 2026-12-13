@echo off
REM NextMax API - Windows (cmd) setup
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Install Node 20+ from https://nodejs.org and re-run.
  exit /b 1
)
node scripts\setup.mjs
