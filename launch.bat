@echo off
title LithoLab

cd /d "%~dp0"

where npm >nul 2>nul
if errorlevel 1 goto :no_node

if not exist "node_modules\" goto :install
goto :run

:install
echo Installing dependencies on first run...
call npm install
if errorlevel 1 goto :install_failed
goto :run

:run
rem Start the dev server hidden; it stops itself when the browser tab is closed.
rem Server log: %TEMP%\lithoLab-server.log
start "" wscript //nologo "%~dp0launch-hidden.vbs"
exit /b 0

:no_node
echo.
echo [ERROR] Node.js / npm not found on PATH.
echo Install Node.js LTS from https://nodejs.org and try again.
echo.
pause
exit /b 1

:install_failed
echo.
echo [ERROR] npm install failed. See messages above.
echo.
pause
exit /b 1
