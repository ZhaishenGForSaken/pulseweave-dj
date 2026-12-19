@echo off
setlocal
cd /d "%~dp0"

rem Explorer may put other Python installations first on PATH.
rem Prefer PulseWeave's configured interpreter, then the installed Anaconda base.
if defined PULSE_PYTHON goto verify

if exist "%~dp0.venv\Scripts\python.exe" (
    set "PULSE_PYTHON=%~dp0.venv\Scripts\python.exe"
    goto verify
)

if exist "%USERPROFILE%\anaconda3\python.exe" (
    set "PULSE_PYTHON=%USERPROFILE%\anaconda3\python.exe"
    echo Activating the PulseWeave desktop Python environment...
    call "%USERPROFILE%\anaconda3\Scripts\activate.bat" "%USERPROFILE%\anaconda3"
    if errorlevel 1 (
        echo Using Anaconda directly.
        set "PATH=%USERPROFILE%\anaconda3;%USERPROFILE%\anaconda3\Scripts;%USERPROFILE%\anaconda3\Library\bin;%PATH%"
    )
    goto verify
)

set "PULSE_PYTHON=python"

:verify
echo Python: %PULSE_PYTHON%
"%PULSE_PYTHON%" -c "import numpy, scipy, fastapi, uvicorn, requests; from PySide6.QtWebEngineWidgets import QWebEngineView; print('Desktop dependencies OK (NumPy ' + numpy.__version__ + ')')"
if errorlevel 1 goto environment_error

if /i "%~1"=="--check" exit /b 0
"%PULSE_PYTHON%" "%~dp0app.py" %*
set "PULSE_EXIT_CODE=%ERRORLEVEL%"
if not "%PULSE_EXIT_CODE%"=="0" (
    echo PulseWeave exited with error %PULSE_EXIT_CODE%.
    pause
)
exit /b %PULSE_EXIT_CODE%

:environment_error
echo.
echo PulseWeave could not load its desktop Python environment.
echo Check the Python path above, or install the requirements in that environment:
echo   "%PULSE_PYTHON%" -m pip install -r "%~dp0requirements.txt"
pause
exit /b 1
