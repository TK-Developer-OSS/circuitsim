@echo off
rem Open CircuitSim in a dedicated Chrome window (keep comments in ASCII: cmd misreads UTF-8 and swallows the next line)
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
rem Chat server for the "ask" button. Without Python, only the chat is unavailable.
set "PY="
where pyw >nul 2>nul && set "PY=pyw"
if not defined PY for /d %%d in ("%ProgramFiles%\KiCad\*") do if exist "%%d\bin\pythonw.exe" set "PY=%%d\bin\pythonw.exe"
if defined PY start "" /b "%PY%" -I "%ROOT%kicad_addon\plugins\chat.py" --shared "%ROOT%."
set "URL=file:///%ROOT:\=/%index.html"
start "" "%CHROME%" --app="%URL%" --window-size=1680,1050 --user-data-dir="%ROOT%.chrome-profile"
