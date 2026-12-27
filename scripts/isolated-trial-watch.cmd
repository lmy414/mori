@echo off
rem Double-clickable manual viewing mode of the isolated local trial.
rem
rem Opens a private browser with the local sample page, prints how to switch the
rem three trajectory tiers, how to stop and how to resume, and stays open until
rem Ctrl+C. Nothing here touches the daily browser, the daily service or any
rem account.
rem Set MORI_TRIAL_NO_PAUSE=1 to skip the final pause in automated runs.
setlocal
rem UTF-8 output for this console window only; no global setting is changed.
chcp 65001 >nul
cd /d "%~dp0.."
where node >nul 2>nul
if errorlevel 1 (
  echo 找不到 Node.js。请先安装 Node.js 22.19 或更高版本，然后重新双击本文件。
  if not defined MORI_TRIAL_NO_PAUSE pause
  exit /b 1
)
node scripts\isolated-trial.mjs --watch %*
set "CODE=%ERRORLEVEL%"
if not defined MORI_TRIAL_NO_PAUSE pause
exit /b %CODE%
