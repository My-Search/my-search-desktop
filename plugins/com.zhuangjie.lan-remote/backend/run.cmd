@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
"%~dp0..\node.exe" "index.mjs"
exit /b %errorlevel%
