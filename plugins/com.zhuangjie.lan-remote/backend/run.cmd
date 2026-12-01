@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
"%~dp0ms-remote-backend.exe"
exit /b %errorlevel%
