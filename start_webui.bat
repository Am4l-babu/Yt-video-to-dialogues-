@echo off
rem Double-click to open Dialogue Studio (the web UI) in your browser.
cd /d "%~dp0"
if exist ".venv\Scripts\python.exe" (
    ".venv\Scripts\python.exe" src\webui.py %*
) else (
    python src\webui.py %*
)
pause
