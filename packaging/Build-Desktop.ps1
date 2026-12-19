param(
    [string]$Python = "python",
    [switch]$ReuseEnvironment
)

$ErrorActionPreference = "Stop"
$project = Split-Path -Parent $PSScriptRoot
$buildRoot = Join-Path $project "build"
$environment = Join-Path $buildRoot "packaging-venv"
$buildPython = Join-Path $environment "Scripts\python.exe"

if (-not $ReuseEnvironment) {
    if (-not (Test-Path -LiteralPath $buildPython)) {
        & $Python -m venv $environment
        if ($LASTEXITCODE -ne 0) { throw "Could not create the packaging environment." }
    }
    & $buildPython -m pip install --disable-pip-version-check -r (Join-Path $PSScriptRoot "requirements-build.txt")
    if ($LASTEXITCODE -ne 0) { throw "Could not install packaging dependencies." }
} elseif (-not (Test-Path -LiteralPath $buildPython)) {
    throw "The packaging environment does not exist. Run this script without -ReuseEnvironment first."
}

& $buildPython -m PyInstaller --clean --noconfirm --distpath (Join-Path $project "dist") --workpath (Join-Path $buildRoot "pyinstaller") (Join-Path $PSScriptRoot "PulseWeave.spec")
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed." }

$app = Join-Path $project "dist\PulseWeave\PulseWeave.exe"
if (-not (Test-Path -LiteralPath $app)) { throw "The frozen executable is missing." }
& $buildPython (Join-Path $PSScriptRoot "collect_licenses.py") (Join-Path $project "dist\PulseWeave\ThirdPartyLicenses")
if ($LASTEXITCODE -ne 0) { throw "Could not collect third-party licenses." }
Write-Host "Windows application built: $app"
