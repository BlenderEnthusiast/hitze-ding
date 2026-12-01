@echo off
setlocal
set "stratum_optimizer=%~dp0tools\campus-overview"
echo Stratum campus optimizer 1.1.2
echo Using "%stratum_optimizer%\build.mjs"
where node.exe >nul 2>nul
if errorlevel 1 goto :node_missing
node -e "const [major,minor]=process.versions.node.split('.').map(Number); process.exit(major>20 || major===20 && minor>=19 ? 0 : 1)"
if errorlevel 1 goto :node_missing
node "%stratum_optimizer%\build.mjs" %*
if errorlevel 1 goto :failed
if /i not "%~1"=="--after-bake" pause
exit /b 0

:node_missing
echo Install Node.js 22 LTS or newer to rebuild a landscape.
:failed
if /i not "%~1"=="--after-bake" pause
exit /b 1
