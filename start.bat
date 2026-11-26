@echo off
rem BULBA AI - one-click launch for Windows.
rem Checks Node.js, installs dependencies, asks which server to join (saved
rem profiles or a new IP:port), pings the server and Ollama, then starts the bot.
rem
rem   start.bat                          normal launch (server menu)
rem   start.bat --profile "Friends"      launch a saved server without the menu
rem   start.bat --no-menu                skip the server menu
rem   start.bat --server 192.168.1.10:25565 --nick Bulba
rem   start.bat --doctor                 diagnostics only
rem   start.bat --help                   all flags

chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [X] Node.js not found.
  echo       Install the LTS version from https://nodejs.org/ru
  echo       and run this file again.
  echo.
  pause
  exit /b 1
)

node "scripts\launch.js" %*
set "CODE=%ERRORLEVEL%"

if not "%CODE%"=="0" (
  echo.
  echo   Bot exited with code %CODE%.
  pause
)
exit /b %CODE%
