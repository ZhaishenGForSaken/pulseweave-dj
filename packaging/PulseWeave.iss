; Standard per-user Windows installer for the PyInstaller desktop bundle.
#define MyAppName "PulseWeave"
#define MyAppVersion "0.2.0-alpha.1"
#define MyAppExeName "PulseWeave.exe"
#define MyAppURL "https://github.com/ZhaishenGForSaken/pulseweave-dj"

[Setup]
AppId={{96C35B0C-D308-4AC4-83D8-FA2F9A0742DF}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher=PulseWeave
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}/issues
AppUpdatesURL={#MyAppURL}/releases
DefaultDirName={localappdata}\Programs\PulseWeave
DefaultGroupName=PulseWeave
DisableProgramGroupPage=yes
DisableWelcomePage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
CloseApplications=yes
RestartApplications=no
UninstallDisplayName=PulseWeave
UninstallDisplayIcon={app}\{#MyAppExeName}
SetupIconFile=PulseWeave.ico
OutputDir=..\dist
OutputBaseFilename=PulseWeave-Setup-v{#MyAppVersion}-windows-x64
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
VersionInfoVersion=0.2.0.1
VersionInfoProductName=PulseWeave
VersionInfoDescription=PulseWeave Windows Setup
VersionInfoTextVersion={#MyAppVersion}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
WelcomeLabel2=This will install PulseWeave with its own desktop runtime.%n%nAfter installation, select a local AI model or a remote API inside the app. The optional local model is downloaded separately when requested.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "..\dist\PulseWeave\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\PulseWeave"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"
Name: "{autodesktop}\PulseWeave"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "Launch PulseWeave"; Flags: nowait postinstall skipifsilent

; User recordings, settings, and downloaded models reside in the app's
; separate data directory and are deliberately outside this installer.
