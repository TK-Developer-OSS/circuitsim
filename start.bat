@echo off
rem Open CircuitSim in a dedicated Chrome (or Edge) window (keep comments in ASCII: cmd misreads UTF-8 and swallows the next line)
setlocal
set "ROOT=%~dp0"
set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe"
rem Edge ships with Windows and also runs WebGPU
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not exist "%CHROME%" (
    echo Chrome or Edge is required.
    pause
    exit /b 1
)
rem Chat server for the "ask" button. Without Python, only the chat is unavailable.
set "PY="
for /d %%d in ("%ProgramFiles%\KiCad\*") do if exist "%%d\bin\python.exe" set "PY=%%d\bin\python.exe"
rem KiCad installed elsewhere: ask the registry where it is
set "UNINST=SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"
if not defined PY for %%r in (HKLM HKCU) do for /f "delims=" %%k in ('reg query "%%r\%UNINST%" /k /f KiCad 2^>nul ^| findstr /b HKEY') do for /f "tokens=2,*" %%a in ('reg query "%%k" /v InstallLocation 2^>nul ^| findstr InstallLocation') do if exist "%%b\bin\python.exe" set "PY=%%b\bin\python.exe"
rem A launcher can point to a removed Python, so run each one once before using it
for %%p in (python.exe py.exe) do if not defined PY (%%p -I -c "import http.server" >nul 2>nul && set "PY=%%p")
if defined PY start "" /b "%PY%" -I "%ROOT%kicad_addon\plugins\chat.py" --shared "%ROOT%."
set "URL=file:///%ROOT:\=/%index.html"
start "" "%CHROME%" --app="%URL%" --window-size=1680,1050 --user-data-dir="%ROOT%.chrome-profile"
