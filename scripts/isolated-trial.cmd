@echo off
rem Double-clickable isolated local trial.
rem
rem It runs the local sample in a private browser, a private service and a
rem private page, then exits with the trial's own code. Nothing here touches
rem the daily browser, the daily service or any account.
rem
rem Pass arguments to change the mode, for example:
rem   isolated-trial.cmd --watch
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
node scripts\isolated-trial.mjs %*
set "CODE=%ERRORLEVEL%"
if not defined MORI_TRIAL_NO_PAUSE pause
exit /b %CODE%
