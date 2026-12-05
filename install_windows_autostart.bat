@echo off
setlocal
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "STARTUP_VBS=%STARTUP_DIR%\OLED_Stopwatch_Server.vbs"

(
  echo Set WshShell = CreateObject("WScript.Shell"^)
  echo WshShell.Run "wscript.exe """ ^& "%APP_DIR%\run_background.vbs" ^& """", 0, False
  echo Set WshShell = Nothing
) > "%STARTUP_VBS%"

if errorlevel 1 (
  echo Failed to create Windows Startup launcher at:
  echo   %STARTUP_VBS%
  pause
  exit /b 1
)

wscript.exe "%APP_DIR%\run_background.vbs"
echo.
echo CHRONO FOCUS background sync server is now installed for Windows Startup
echo and running at http://127.0.0.1:24810
echo.
echo Startup entry: %STARTUP_VBS%
pause
