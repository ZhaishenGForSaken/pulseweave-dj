@echo off
setlocal
cd /d "%~dp0"
where git >nul 2>nul || (
    echo Git is required: https://git-scm.com/download/win
    exit /b 1
)
where uv >nul 2>nul || (
    echo uv is required: https://docs.astral.sh/uv/getting-started/installation/
    exit /b 1
)
if not exist "local-model\pyproject.toml" (
    git -c http.version=HTTP/1.1 clone --depth 1 https://github.com/ACE-Music/ACE-Step-1.5.git local-model
    if errorlevel 1 exit /b 1
)
cd local-model
uv sync --locked
if errorlevel 1 exit /b 1
uv run --no-sync python -c "import torch; print('PyTorch:', torch.__version__, 'CUDA:', torch.version.cuda); assert torch.cuda.is_available(), 'CUDA unavailable'; print('GPU:', torch.cuda.get_device_name(0))"
if errorlevel 1 exit /b 1
echo.
echo Dependencies installed. Use Start-Local-Model.bat next.
pause
