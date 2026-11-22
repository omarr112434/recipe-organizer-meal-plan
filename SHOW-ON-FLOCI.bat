@echo off
setlocal
cd /d "%~dp0"
title Recipe Organizer - what is running on Floci

docker info >nul 2>nul
if errorlevel 1 goto nodocker
if not exist "infra\floci\deploy\out\deployment.json" goto nodeploy
curl.exe -s -f -o NUL http://localhost:4566/_floci/health
if errorlevel 1 goto nofloci

echo  Reading everything back from Floci (changes nothing)...
docker run --rm --network team07_net -v "%cd%:/project" -v team07_npm_cache:/root/.npm -e PROJECT_DIR=/project node:22-alpine sh -c "cp -r /project/infra/floci/deploy /tmp/deploy && cd /tmp/deploy && npm ci --no-audit --no-fund --loglevel=error >/dev/null && node show.js"
echo.
pause
exit /b 0

:nodocker
echo  Docker Desktop is not running. Open it, wait for "Engine running", then try again.
echo.
pause
exit /b 1

:nodeploy
echo  Nothing is deployed yet: double-click DEPLOY-FLOCI.bat first.
echo.
pause
exit /b 1

:nofloci
echo  Floci is not running: double-click DEPLOY-FLOCI.bat (it starts Floci and deploys again).
echo.
pause
exit /b 1
