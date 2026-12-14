@echo off
title NextMax — nm.nextmax.me
cd /d "C:\Users\Dell\Projects\netmirror-omss-adapter"

echo === NextMax adapter + tunnel ===
echo.

echo [1/2] Adapter (port 3000)...
netstat -ano | findstr ":3000" | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 (
  echo     already running -- OK
) else (
  echo     starting...
  start "nm-adapter" /min cmd /c "npm run dev"
)

echo [2/2] Cloudflare tunnel...
tasklist /FI "IMAGENAME eq cloudflared.exe" 2>nul | findstr /I "cloudflared.exe" >nul
if %errorlevel%==0 (
  echo     already running -- OK
) else (
  echo     starting...
  start "nm-tunnel" /min cmd /c "cloudflared tunnel run netmirror"
)

echo.
echo Waiting for https://nm.nextmax.me ...
ping -n 6 127.0.0.1 >nul
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing https://nm.nextmax.me/health -TimeoutSec 15; Write-Host ('     LIVE (' + $r.StatusCode + ')') } catch { Write-Host '     not responding yet -- give it ~20s and refresh' }"
echo.
echo Done. Keep this PC awake for the site to stay online.
pause
