@echo off
setlocal
where pwsh.exe >nul 2>&1
if errorlevel 1 (
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0start_chrome_relay.ps1" %*
) else (
    pwsh.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0start_chrome_relay.ps1" %*
)
set "relayExit=%errorlevel%"
rem Keep double-click errors visible briefly. timeout exits immediately on redirected stdin.
if not "%relayExit%"=="0" if "%~1"=="" "%SystemRoot%\System32\timeout.exe" /t 15 2>nul
exit /b %relayExit%
