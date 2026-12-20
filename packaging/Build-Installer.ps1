[CmdletBinding()]
param(
    [string]$CompilerPath = $env:PULSE_INNO_COMPILER,
    [switch]$BootstrapCompiler
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$desktopBundle = Join-Path $projectRoot 'dist\PulseWeave'
$desktopExe = Join-Path $desktopBundle 'PulseWeave.exe'
$compilerHome = Join-Path $projectRoot 'build\InnoSetup'
$installerScript = Join-Path $PSScriptRoot 'PulseWeave.iss'
$outputFile = Join-Path $projectRoot 'dist\PulseWeave-Setup-v0.2.0-alpha.1-windows-x64.exe'

if (-not (Test-Path -LiteralPath $desktopExe -PathType Leaf)) {
    throw 'Desktop executable is missing. Build the PyInstaller onedir bundle in dist\PulseWeave first.'
}

# Do not accidentally publish a build directory that was used for local data.
$privateDirectories = @('.git', '.venv', '.cache', '.session-cache', 'saved-sessions', 'library', 'recordings', 'local-model', 'managed-model', 'checkpoints')
$privateExtensions = @('.safetensors', '.ckpt', '.gguf', '.wav', '.mp3', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.aiff', '.webm', '.log')
$privateFiles = Get-ChildItem -LiteralPath $desktopBundle -Recurse -Force | Where-Object {
    ($_.PSIsContainer -and $_.Name -in $privateDirectories) -or
    (-not $_.PSIsContainer -and ($_.Name -eq '.env' -or $_.Name -like '.env.*' -or $_.Extension -in $privateExtensions))
}
if ($privateFiles) { throw 'Private model or session data was detected in the desktop bundle. Rebuild a clean bundle before publishing.' }

if (-not $CompilerPath) {
    $available = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($available) { $CompilerPath = $available.Source }
}

if (-not $CompilerPath) {
    $locations = @(
        (Join-Path $compilerHome 'ISCC.exe'),
        "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
        "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
        "${env:ProgramFiles(x86)}\Inno Setup 7\ISCC.exe",
        "$env:ProgramFiles\Inno Setup 7\ISCC.exe",
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
        "$env:LOCALAPPDATA\Programs\Inno Setup 7\ISCC.exe"
    )
    $CompilerPath = $locations | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}

if (-not $CompilerPath -and $BootstrapCompiler) {
    # Use a pinned, checksummed release from the official Inno Setup project.
    # The compiler installs in portable mode under the ignored build directory.
    $buildRoot = Split-Path -Parent $compilerHome
    New-Item -ItemType Directory -Path $buildRoot -Force | Out-Null
    $compilerSetup = Join-Path $buildRoot 'innosetup-6.7.4.exe'
    $downloadUri = 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe'
    $expectedHash = 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c'
    if (-not (Test-Path -LiteralPath $compilerSetup -PathType Leaf)) {
        Invoke-WebRequest -Uri $downloadUri -OutFile $compilerSetup
    }
    if ((Get-FileHash -LiteralPath $compilerSetup -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedHash) {
        throw 'Inno Setup compiler download failed its SHA256 integrity check.'
    }
    if ((Get-AuthenticodeSignature -LiteralPath $compilerSetup).Status -ne 'Valid') {
        throw 'The Inno Setup compiler installer does not have a valid Windows signature.'
    }
    $arguments = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/PORTABLE=1', '/NOICONS', '/TASKS=""', "/DIR=`"$compilerHome`"")
    $process = Start-Process -FilePath $compilerSetup -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Inno Setup compiler installation failed ($($process.ExitCode))." }
    $CompilerPath = Join-Path $compilerHome 'ISCC.exe'
}

if (-not $CompilerPath -or -not (Test-Path -LiteralPath $CompilerPath -PathType Leaf)) {
    throw 'Inno Setup compiler is missing. Install Inno Setup 6+, specify -CompilerPath, or rerun with -BootstrapCompiler.'
}

& $CompilerPath /Qp $installerScript
if ($LASTEXITCODE -ne 0) { throw "Inno Setup compilation failed ($LASTEXITCODE)." }
if (-not (Test-Path -LiteralPath $outputFile -PathType Leaf)) { throw 'Expected installer output is missing.' }
$installer = Get-Item -LiteralPath $outputFile
$hash = (Get-FileHash -LiteralPath $outputFile -Algorithm SHA256).Hash
Write-Output "Windows installer: $($installer.FullName)"
Write-Output "Bytes: $($installer.Length)"
Write-Output "SHA256: $hash"
