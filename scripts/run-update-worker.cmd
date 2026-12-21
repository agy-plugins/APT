@echo off
setlocal DisableDelayedExpansion

set "WORKER=%~dp0update-worker.mjs"
set "PLAN=%~dp0..\..\plan.json"
set "NODE_PROBE=const [a,b]=process.versions.node.split('.').map(Number);process.exit((a===22?b>=13:a>22)?0:1)"

for /f "delims=" %%N in ('where node.exe 2^>nul') do (
  set "_APT_CAND=%%N"
  call :try_launch exe
  if not errorlevel 1 exit /b 0
)

call :try_env_rel ProgramFiles "\nodejs\node.exe" exe
if not errorlevel 1 exit /b 0
call :try_env_rel LOCALAPPDATA "\Programs\nodejs\node.exe" exe
if not errorlevel 1 exit /b 0
call :try_env_rel "ProgramFiles(x86)" "\nodejs\node.exe" exe
if not errorlevel 1 exit /b 0
call :try_env_rel LOCALAPPDATA "\Volta\bin\node.exe" exe
if not errorlevel 1 exit /b 0
call :try_env_rel NVM_SYMLINK "\node.exe" exe
if not errorlevel 1 exit /b 0

call :try_env_rel ANTIGRAVITY_USER_DATA_DIR "\bin\agy-node.exe" exe
if not errorlevel 1 exit /b 0
call :try_env_rel ANTIGRAVITY_USER_DATA_DIR "\bin\agy-node.cmd" cmd
if not errorlevel 1 exit /b 0
call :try_env_rel APPDATA "\Antigravity\bin\agy-node.exe" exe
if not errorlevel 1 exit /b 0
call :try_env_rel APPDATA "\Antigravity\bin\agy-node.cmd" cmd
if not errorlevel 1 exit /b 0

for /f "delims=" %%N in ('where agy-node 2^>nul') do (
  set "_APT_CAND=%%N"
  call :try_launch exe
  if not errorlevel 1 exit /b 0
)

call :try_env_rel LOCALAPPDATA "\Programs\antigravity\Antigravity.exe" electron
if not errorlevel 1 exit /b 0
call :try_env_rel ProgramFiles "\Antigravity\Antigravity.exe" electron
if not errorlevel 1 exit /b 0

exit /b 1

:try_env_rel
if not defined %~1 exit /b 1
setlocal EnableDelayedExpansion
set "_APT_ENV=!%~1!"
set _APT_NOQ=!_APT_ENV:"=!
if not "!_APT_NOQ!"=="!_APT_ENV!" (endlocal & exit /b 1)
set "_APT_CAND=!_APT_ENV!%~2"
endlocal & set "_APT_CAND=%_APT_CAND%"
call :try_launch %~3
exit /b %errorlevel%

:try_launch
if not defined _APT_CAND exit /b 1
setlocal EnableDelayedExpansion
set _APT_NOQ=!_APT_CAND:"=!
if not "!_APT_NOQ!"=="!_APT_CAND!" (endlocal & exit /b 1)
set _APT_NOP=!_APT_CAND:%%=!
if not "!_APT_NOP!"=="!_APT_CAND!" (endlocal & exit /b 1)
endlocal
if not exist "%_APT_CAND%" exit /b 1

set "_APT_CAND_EXT="
for %%X in ("%_APT_CAND%") do set "_APT_CAND_EXT=%%~xX"
if "%_APT_CAND_EXT%"=="" exit /b 1

if "%~1"=="electron" (
  set "ELECTRON_RUN_AS_NODE=1"
  "%_APT_CAND%" -e "%NODE_PROBE%" <nul >nul 2>nul
  if errorlevel 1 (
    set "ELECTRON_RUN_AS_NODE="
    exit /b 1
  )
  "%_APT_CAND%" "%WORKER%" --supervise --plan "%PLAN%"
  set "_APT_EXIT=%errorlevel%"
  set "ELECTRON_RUN_AS_NODE="
  if "%_APT_EXIT%"=="0" exit /b 0
  exit /b 1
)

if /i "%_APT_CAND_EXT%"==".cmd" goto :launch_cmd_shim
if /i "%_APT_CAND_EXT%"==".bat" goto :launch_cmd_shim
if "%~1"=="cmd" exit /b 1

"%_APT_CAND%" -e "%NODE_PROBE%" <nul >nul 2>nul
if errorlevel 1 exit /b 1
"%_APT_CAND%" "%WORKER%" --supervise --plan "%PLAN%"
if "%errorlevel%"=="0" exit /b 0
exit /b 1

:launch_cmd_shim
call "%_APT_CAND%" -e "%NODE_PROBE%" <nul >nul 2>nul
if errorlevel 1 exit /b 1
call "%_APT_CAND%" "%WORKER%" --supervise --plan "%PLAN%"
if "%errorlevel%"=="0" exit /b 0
exit /b 1
