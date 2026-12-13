@echo off
setlocal
cd /d "%~dp0"
title ClipJoin
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Please install Node.js 22.12 or newer.
  pause
  exit /b 1
)
if not exist node_modules\express\package.json (
  call npm.cmd ci
  if errorlevel 1 goto failed
)
if not exist dist\index.html (
  call npm.cmd run build
  if errorlevel 1 goto failed
)
echo Starting ClipJoin. The website will open when ready.
node server\index.mjs --open
if not errorlevel 1 exit /b 0
:failed
echo Check Node.js, FFmpeg, FFprobe and the port number above.
pause
exit /b 1
