@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0lan-share.ps1" %*
if errorlevel 1 (
  echo.
  echo [lan-share] failed, see the message above.
  pause
)
endlocal
