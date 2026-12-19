@echo off
setlocal
cd /d "%~dp0"
if not exist "local-model\pyproject.toml" (
    echo ACE-Step is missing. Run Setup-Local-Model.bat first.
    pause
    exit /b 1
)
cd local-model
if not exist ".venv\Scripts\python.exe" (
    echo ACE-Step dependencies are missing. Run Setup-Local-Model.bat first.
    pause
    exit /b 1
)
set ACESTEP_API_HOST=127.0.0.1
if not defined ACESTEP_API_PORT set ACESTEP_API_PORT=8001
if not defined ACESTEP_CONFIG_PATH set ACESTEP_CONFIG_PATH=acestep-v15-turbo
if not defined ACESTEP_DEVICE set ACESTEP_DEVICE=cuda
if not defined ACESTEP_INIT_LLM set ACESTEP_INIT_LLM=false
if not defined ACESTEP_LM_BACKEND set ACESTEP_LM_BACKEND=pt
if not defined ACESTEP_USE_FLASH_ATTENTION set ACESTEP_USE_FLASH_ATTENTION=false
if not defined ACESTEP_OFFLOAD_TO_CPU set ACESTEP_OFFLOAD_TO_CPU=true
set ACESTEP_QUEUE_WORKERS=1
".venv\Scripts\python.exe" -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:%ACESTEP_API_PORT%/health',timeout=2).close()" >nul 2>nul
if not errorlevel 1 (
    echo A local service is already running on port %ACESTEP_API_PORT%.
    echo Use the existing service in the DJ workstation.
    pause
    exit /b 0
)
echo Local music generator: http://127.0.0.1:%ACESTEP_API_PORT%
echo The first launch downloads model weights. Keep this window open.
uv run --no-sync acestep-api
pause
