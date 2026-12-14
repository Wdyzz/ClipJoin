@echo off
setlocal
cd /d "%~dp0"
echo ProPainter by Shangchen Zhou et al. - NON-COMMERCIAL USE ONLY
echo https://github.com/sczhou/ProPainter/blob/main/LICENSE
echo Installs an isolated NVIDIA CUDA environment under ClipJoin\tools.
echo Download about 3.2 GB. Allow 12 GB of free disk space.
choice /C YN /M "Install for non-commercial use"
if errorlevel 2 exit /b 1
python -B scripts\install_ai.py
if errorlevel 1 (
  echo AI setup failed. Check the error above and retry.
  pause
  exit /b 1
)
echo AI setup complete. Reopen the watermark editor.
pause
