@echo off
setlocal
cd /d "%~dp0"
if exist "release\win-unpacked\ClipJoin.exe" (
  start "" "release\win-unpacked\ClipJoin.exe"
  exit /b 0
)
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Install ClipJoin using the Windows installer or install Node.js 22.12+ to run from source.
  pause
  exit /b 1
)
if not exist node_modules\electron\cli.js (
  call npm.cmd ci
  if errorlevel 1 goto failed
)
call npm.cmd run desktop
if not errorlevel 1 exit /b 0
:failed
echo Desktop startup failed. Check the error above.
pause
exit /b 1
