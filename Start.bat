@echo off
rem ======================================================================
rem  StrixCharts launcher. Double-click to start.
rem  First start: downloads a private copy of Python (about 300 MB) into
rem  this folder. Nothing is installed system-wide. Later starts take a
rem  few seconds.
rem ======================================================================
setlocal EnableExtensions
cd /d "%~dp0"
title StrixCharts

set "UV_VERSION=0.13.6"
rem SHA-256 of uv-x86_64-pc-windows-msvc.zip of that version (from the .sha256 file next to it on uv's release
rem page). The download is only unpacked when it matches. Change it together with UV_VERSION.
set "UV_SHA256=a2a8820d5eea32f08ef467ef3b7f66883a9b076d5737a2fc2fbb5f458d1bb50f"
set "TOOLS=%~dp0.tools"
set "UV=%TOOLS%\uv\uv.exe"
set "PY=%~dp0.venv\Scripts\python.exe"
rem keep everything uv downloads inside this folder, and use the Windows certificate store
set "UV_PYTHON_INSTALL_DIR=%TOOLS%\python"
set "UV_CACHE_DIR=%TOOLS%\cache"
set "UV_NATIVE_TLS=1"
set "UV_NO_CONFIG=1"

echo.
echo   StrixCharts - order flow charts for Binance USDT-M futures
echo   and for any market from your own trade files
echo   ---------------------------------------------------------
echo.

rem Already set up and up to date? Then just run.
if not exist "%PY%" goto setup
fc /b "requirements.txt" ".venv\requirements.installed" >nul 2>nul
if errorlevel 1 goto setup
goto run

:setup
if exist "%UV%" goto have_uv
echo   First start: downloading the setup tool (uv %UV_VERSION%)...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';" ^
  "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" ^
  "$z=Join-Path $env:TEMP 'orderflow-uv.zip';" ^
  "Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/astral-sh/uv/releases/download/%UV_VERSION%/uv-x86_64-pc-windows-msvc.zip' -OutFile $z;" ^
  "if ((Get-FileHash -Algorithm SHA256 -Path $z).Hash -ne $env:UV_SHA256) { Remove-Item $z; Write-Host '  The downloaded setup tool is not the file this app expects (its checksum does not match).'; Write-Host '  It was deleted and nothing from it was run.'; exit 1 };" ^
  "Expand-Archive -Force -Path $z -DestinationPath $env:TOOLS\uv; Remove-Item $z"
if errorlevel 1 goto fail
if not exist "%UV%" goto fail

:have_uv
if exist "%PY%" goto install_deps
echo   Setting up a private Python for StrixCharts (one time only)...
"%UV%" venv --quiet --python 3.13 --python-preference only-managed ".venv"
if errorlevel 1 goto fail

:install_deps
echo   Installing components...
"%UV%" pip install --quiet --python "%PY%" -r requirements.txt
if errorlevel 1 goto fail
copy /y "requirements.txt" ".venv\requirements.installed" >nul
echo   Setup complete.
echo.

:run
"%PY%" -m server %*
if errorlevel 1 goto runfail
goto :eof

:runfail
echo.
echo   StrixCharts stopped because of an error (see the messages above).
echo   Double-click Start.bat to start it again. If it keeps happening, the
echo   messages above say what went wrong.
echo.
pause
exit /b 1

:fail
echo.
echo   Something went wrong (see the messages above).
echo   Check your internet connection and try again. If it keeps failing,
echo   delete the ".venv" and ".tools" folders next to Start.bat and retry.
echo.
pause
exit /b 1
