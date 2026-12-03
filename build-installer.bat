@echo off
cd /d "%~dp0"
echo Building the BlueRed installer...
call npm install || goto :fail
call npm test || goto :fail
call npm run dist || goto :fail
echo.
echo Done. Installer is in the "release" folder.
start "" "%~dp0release"
pause
exit /b 0
:fail
echo.
echo Build failed - copy the error above and send it to Claude.
pause
exit /b 1
