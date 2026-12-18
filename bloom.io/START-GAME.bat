@echo off
title bloom.io server
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js was not found on this PC.
  echo Please install it once from https://nodejs.org  ^(the LTS button^), then double-click START-GAME.bat again.
  echo.
  pause
  exit /b 1
)

if not exist node_modules (
  echo First run: installing game files ^(about a minute^)...
  call npm install
  if errorlevel 1 (
    echo.
    echo Install failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

echo Starting bloom.io...
start "bloom.io game" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3000"
node server.js
pause
