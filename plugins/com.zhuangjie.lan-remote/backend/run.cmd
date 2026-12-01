@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
node "index.mjs"
exit /b %errorlevel%
