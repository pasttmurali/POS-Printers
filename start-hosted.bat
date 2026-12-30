@echo off
cd /d "%~dp0"
title Online POS (test on this computer)
start "" /b cmd /c "ping -n 3 127.0.0.1 >nul & start http://admin.localhost:4100"
node hosted.js
pause
