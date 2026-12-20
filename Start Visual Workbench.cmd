@echo off
setlocal
cd /d "%~dp0"
set ELECTRON_RUN_AS_NODE=
set NODE_ENV=production
if exist "%~dp0dist-app\Visual Workbench.exe" (
  start "" "%~dp0dist-app\Visual Workbench.exe"
) else if exist "%~dp0dist-app\T3 Visual Workbench.exe" (
  start "" "%~dp0dist-app\T3 Visual Workbench.exe"
) else (
  start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0apps\desktop"
)
