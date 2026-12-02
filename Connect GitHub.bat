@echo off
title Connect GitHub (estimating skill updates)
cd /d "%~dp0"
node scripts\connect-github.mjs
echo.
pause
