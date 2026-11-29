@echo off
setlocal
chcp 65001 >nul
set "ELECTRON_RUN_AS_NODE=1"
set "BIODL_HEADLESS=1"
"%~dp0BioDownloader Lite.exe" "%~dp0resources\app.asar\packages\cli\bin.js" %*
exit /b %errorlevel%
