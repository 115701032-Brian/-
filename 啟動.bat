@echo off
rem NCCU smart scheduler launcher (keep this file ASCII-only so cmd parses it correctly)
cd /d "%~dp0"
set PYTHONIOENCODING=utf-8
set PYTHONUTF8=1

if exist ".venv\Scripts\python.exe" goto run

echo [setup] First run: creating Python virtual environment (about 1 minute)...
set "BASEPY="
for %%V in (313 312 311 310) do (
  if not defined BASEPY if exist "%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe" set BASEPY="%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe"
)
if not defined BASEPY (
  py -3 --version >nul 2>nul && set "BASEPY=py -3"
)
if not defined BASEPY (
  python --version >nul 2>nul && set "BASEPY=python"
)
if not defined BASEPY (
  echo Python 3.10+ not found. Please install it from https://www.python.org/downloads/
  echo During install, check "Add python.exe to PATH", then run this file again.
  pause
  exit /b 1
)
%BASEPY% -m venv .venv
if not exist ".venv\Scripts\python.exe" (
  echo [setup] Could not create the virtual environment. Please reinstall Python 3.10+ and try again.
  pause
  exit /b 1
)
".venv\Scripts\python.exe" -m pip install -q -r requirements.txt
if errorlevel 1 (
  echo [setup] pip install failed. Check your network and try again.
  rmdir /s /q .venv
  pause
  exit /b 1
)

:run
if not exist ".env" copy ".env.example" ".env" >nul
".venv\Scripts\python.exe" app.py
pause
