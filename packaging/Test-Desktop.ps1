param(
    [string]$App,
    [switch]$CheckLocalBackend,
    [switch]$CheckCache
)

$ErrorActionPreference = "Stop"
$project = Split-Path -Parent $PSScriptRoot
if (-not $App) { $App = Join-Path $project "dist\PulseWeave\PulseWeave.exe" }
$App = (Resolve-Path -LiteralPath $App).Path
$testRoot = Join-Path $project ("build\desktop-smoke-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $testRoot -Force | Out-Null

# Prevent accidental reliance on the developer's Python or Qt environment.
$testEnv = @{
    PATH = "$env:WINDIR\System32;$env:WINDIR;$env:WINDIR\System32\Wbem"
    PYTHONHOME = $null
    PYTHONPATH = $null
    CONDA_PREFIX = $null
    CONDA_DEFAULT_ENV = $null
    VIRTUAL_ENV = $null
    QT_PLUGIN_PATH = $null
    QT_QPA_PLATFORM_PLUGIN_PATH = $null
    QT_QPA_PLATFORM = "offscreen"
    PULSE_DATA_ROOT = Join-Path $testRoot "data"
    PULSE_SMOKE_RESULT = Join-Path $testRoot "result.json"
    PULSE_SMOKE_SCREENSHOT = Join-Path $testRoot "screen.png"
    PULSE_SMOKE_MODE = "demo"
    PULSE_SMOKE_ROUTING = "0"
    PULSE_AUDIO_PROBE_PERMISSION = "0"
    PULSE_SMOKE_MODEL_MANAGER = $(if ($CheckLocalBackend) { "1" } else { "0" })
    PULSE_SMOKE_CACHE = $(if ($CheckCache) { "1" } else { "0" })
    PULSE_SMOKE_SAVE_ROOT = Join-Path $testRoot "saved"
}
$previousEnv = @{}

try {
    foreach ($name in $testEnv.Keys) {
        $previousEnv[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
        [Environment]::SetEnvironmentVariable($name, $testEnv[$name], "Process")
    }
    $process = Start-Process -FilePath $App -ArgumentList "--smoke-test" -WorkingDirectory $testRoot -WindowStyle Hidden -PassThru
    if (-not $process.WaitForExit(90000)) {
        $process.Kill()
        throw "Frozen app smoke test timed out. Inspect $testRoot."
    }
    if (-not (Test-Path -LiteralPath $env:PULSE_SMOKE_RESULT)) {
        throw "Frozen app exited ($($process.ExitCode)) without a smoke report. Inspect $testRoot."
    }
    $result = Get-Content -Raw -LiteralPath $env:PULSE_SMOKE_RESULT | ConvertFrom-Json
    $result | ConvertTo-Json -Depth 10
    if ($process.ExitCode -ne 0 -or $result.exit_code -ne 0 -or $result.result -ne "passed") {
        throw "Frozen app smoke test failed. Inspect $testRoot."
    }
    Write-Host "Frozen app passed using Windows system PATH only. Report: $testRoot"
} finally {
    foreach ($name in $previousEnv.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previousEnv[$name], "Process")
    }
}
