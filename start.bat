@echo off
cd /d "%~dp0"
title Printing Shop POS
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b 1)
start "" /b cmd /c "ping -n 3 127.0.0.1 >nul & start http://localhost:4000"
node server.js
pause
