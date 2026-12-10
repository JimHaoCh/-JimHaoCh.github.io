@echo off
setlocal
cd /d "%~dp0"
echo This installs pySerial in a local Python environment for USB-RS485 diagnostics.
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 -m venv .venv
) else (
  python -m venv .venv
)
if errorlevel 1 goto failure
".venv\Scripts\python.exe" -m pip install -r requirements-hardware.txt
if errorlevel 1 goto failure
echo Ready. Run start_windows.bat.
goto end
:failure
echo Installation failed. The offline HTML editor still works without Python.
:end
pause
