@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0"
if not exist "runtime\python.exe" (
    echo Missing bundled runtime. Extract the complete ZIP before starting.
    pause
    popd
    exit /b 1
)
echo Microwell Controller - local interface
echo Keep this window open. Press Ctrl+C to close the local service.
echo.
"runtime\python.exe" -X utf8 -B "app\app.py" %*
set "microwellExitCode=%errorlevel%"
if not "%microwellExitCode%"=="0" (
    echo.
    echo Startup failed. Check that this package matches your Windows architecture.
    pause
)
popd
exit /b %microwellExitCode%
