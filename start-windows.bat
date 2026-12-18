@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 22.13+ from https://nodejs.org/
  pause
  exit /b 1
)

echo Starting BOSS Job Hunter local web workspace...
node "%~dp0bin\boss-app.mjs" %*
if errorlevel 1 (
  echo.
  echo [ERROR] Server exited unexpectedly. Check Node.js version ^(requires 22.13+^).
  pause
)
