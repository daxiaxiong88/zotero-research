@echo off
setlocal
where pwsh.exe >nul 2>&1
if errorlevel 1 (
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0start_chrome_relay.ps1" %*
) else (
    pwsh.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0start_chrome_relay.ps1" %*
)
set "relayExit=%errorlevel%"
if not "%relayExit%"=="0" if "%~1"=="" pause
exit /b %relayExit%
