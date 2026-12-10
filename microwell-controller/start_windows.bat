@echo off
setlocal
cd /d "%~dp0"
if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" app.py
  goto end
)
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 app.py
  goto end
)
where python >nul 2>nul
if %errorlevel%==0 (
  python app.py
  goto end
)
echo Python 3.10 or newer is required for serial diagnostics.
echo Open Microwell_Controller_v0.1.1.html for the offline editor.
:end
pause
