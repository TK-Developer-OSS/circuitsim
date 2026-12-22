@echo off
rem CircuitSim を Chrome のアプリモード（専用ウインドウ）で起動する
setlocal
set "ROOT=%~dp0"
set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" (
    echo Chrome not found.
    pause
    exit /b 1
)
set "URL=file:///%ROOT:\=/%index.html"
start "" "%CHROME%" --app="%URL%" --window-size=1680,1050 --user-data-dir="%ROOT%.chrome-profile"
