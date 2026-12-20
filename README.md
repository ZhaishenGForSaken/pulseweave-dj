<p align="center">
  <img src="docs/assets/pulseweave-logo.png" alt="PulseWeave logo" width="112" />
</p>

<h1 align="center">PulseWeave</h1>

<p align="center">
  <strong>AI-powered dual-deck DJ workstation for Windows</strong><br />
  Music generation, intelligent track analysis, and continuous beat-aligned mixing.
</p>

<p align="center">
  <a href="https://github.com/ZhaishenGForSaken/pulseweave-dj/releases">
    <img src="https://img.shields.io/github/v/release/ZhaishenGForSaken/pulseweave-dj?include_prereleases&style=flat-square&color=56cdbb" alt="GitHub Release" />
  </a>
  <a href="#installation">
    <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-0078D4?style=flat-square&logo=windows&logoColor=white" alt="Windows 10 and 11 x64" />
  </a>
  <a href="#music-generation-backends">
    <img src="https://img.shields.io/badge/Generation-Local%20%2B%20API-a78bfa?style=flat-square" alt="Local and API generation" />
  </a>
  <a href="https://github.com/ZhaishenGForSaken/pulseweave-dj/stargazers">
    <img src="https://img.shields.io/github/stars/ZhaishenGForSaken/pulseweave-dj?style=flat-square&color=ffbd70" alt="GitHub stars" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/ZhaishenGForSaken/pulseweave-dj/releases/download/v0.2.0-alpha.1/PulseWeave-Setup-v0.2.0-alpha.1-windows-x64.exe"><strong>Download Windows Installer</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/ZhaishenGForSaken/pulseweave-dj/releases">Releases</a>
  &nbsp;·&nbsp;
  <a href="使用说明.md">中文使用指南</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/ZhaishenGForSaken/pulseweave-dj/issues">Issues</a>
</p>

![PulseWeave DJ workspace showing dual decks, waveforms and the central mixer](docs/assets/workstation.png)

PulseWeave brings AI music generation and DJ mixing into a single desktop application. Generate a new track while another plays, analyze the musical structure of both tracks, and automatically choose compatible transition points for continuous sets. Use a local music model, connect to a hosted generation API, or import your own audio.

## Features

| | Capability |
| --- | --- |
| **Dual-deck workstation** | Independently generate, import, cue, loop and play music on Deck A and Deck B. |
| **AI music generation** | Prompt-based generation with tempo and duration controls using local ACE-Step or compatible APIs. |
| **Intelligent song analysis** | Estimate BPM, musical key, beat positions, rhythmic patterns and energy from audio. |
| **Automatic transitions** | Find nearby compatible phrases, synchronize tempo and blend tracks over 4, 8 or 16 bars. |
| **AI transition clips** | Generate a musical bridge conditioned on the actual outgoing and incoming phrases with an ACE-Step-compatible backend. |
| **AI set planning** | Define a set duration, style progression, BPM range, energy curve and vocal preference. |
| **Generation queue** | Prepare 2–3 upcoming tracks while the active deck plays, with manual queue controls. |
| **Live mixing controls** | Key Lock, beat quantization, beatgrid adjustment, EQ, filter, tempo, volume, CUE, SYNC, loop and crossfader. |
| **Headphone monitoring** | Separate MASTER and headphone outputs, per-deck PFL controls, headphone mix and level. |
| **Music library** | Browse saved AI tracks, imported audio and mixes, with search, favorites and deck loading. |
| **Master recording** | Record and export the live master mix including the transition layer. |
| **Performance and Studio** | Switch between a focused live deck layout and set planning, generation, and library management. |

## Installation

### Windows installer

The current alpha is **v0.2.0-alpha.1**.

Download [**PulseWeave Setup for Windows x64**](https://github.com/ZhaishenGForSaken/pulseweave-dj/releases/download/v0.2.0-alpha.1/PulseWeave-Setup-v0.2.0-alpha.1-windows-x64.exe) from GitHub Releases.

1. Run the installer and follow the setup wizard.
2. Launch PulseWeave from the Start menu or optional desktop shortcut.
3. Open **Settings** and select a music generation backend.

The installer includes the desktop application, Python runtime, Qt WebEngine and audio-processing dependencies. No separate Python setup is required.

The alpha installer is unsigned. A [SHA-256 checksum](https://github.com/ZhaishenGForSaken/pulseweave-dj/releases/download/v0.2.0-alpha.1/PulseWeave-Setup-v0.2.0-alpha.1-windows-x64.exe.sha256) is available for download verification.

## Music generation backends

Choose a backend in Settings. The mixer and music analysis run on your computer in every mode.

| Backend | Setup | Transition support |
| --- | --- | --- |
| **Demo** | Available immediately after installation. No model download or API key. | DSP mixing |
| **Local ACE-Step** | Install and start from the in-app model manager, or connect to an existing local service. | AI bridge and DSP mixing |
| **Remote ACE-Step API** | Enter a compatible service URL and optional bearer token. | AI bridge and DSP mixing |
| **Generic music API** | Enter a POST endpoint returning audio bytes or JSON with an `audio_url` field. | DSP mixing |

The managed local backend downloads its own Python environment, CUDA dependencies and model weights. It requires Internet access for first-time setup, a compatible NVIDIA CUDA GPU and approximately 30 GB of free disk space. The local service uses `http://127.0.0.1:8001` by default.

See the [local model guide](LOCAL-MODEL.md) for detailed hardware and configuration information and the [ACE-Step project](https://github.com/ACE-Step/ACE-Step-1.5) for its model and API.

## How PulseWeave works

```mermaid
flowchart LR
    S["AI set plan"] --> Q["Generation queue"]
    G["Local model / API"] --> Q
    Q --> D["Deck A and Deck B"]
    F["Imported audio"] --> D
    D --> A["BPM, key, and pattern analysis"]
    A --> P["Automatic phrase planning"]
    P --> B["AI bridge and DSP mixing"]
    D --> B
    B --> M["Master output / recording"]
    D --> H["PFL headphone monitoring"]
```

### Continuous DJ workflow

1. In Studio, configure an AI set with a target duration, changing style, tempo, energy profile and queue depth. Alternatively, generate or import tracks manually.
2. Start the set and let the generation queue prepare upcoming tracks. You can inspect, reorder or regenerate queue items.
3. Switch to Performance mode for transport, waveforms, the mixer, queue status and recording controls.
4. Enable automatic phrase matching and let Auto DJ transition between ready tracks, or manually trigger transitions and adjust mixing controls.
5. Stop the master recording to retain and export the mix through the music library.

![Studio workspace with AI set planning and the local music library](docs/assets/studio.png)

### Intelligent phrase matching

PulseWeave compares adjacent musical phrases using beat positions, estimated key compatibility, rhythmic accents, low-frequency energy and the selected mix length. It chooses nearby outgoing and incoming mix points automatically.

With an ACE-Step-compatible backend, the generated transition clip is conditioned on stereo audio from the selected phrases. Both original tracks remain in the mix, with a level-matched AI layer and gradual low-frequency handoff.

Manual CUE override remains available. Right-click a deck's CUE button to set its incoming position; Shift+right-click restores automatic selection.

Key Lock provides pitch-preserving tempo adjustment using overlap-based audio stretching. Quantized transport and beatgrid correction help align music at the beat boundary. Track analysis and the beatgrid remain editable estimates.

### Audio storage and routing

Enable automatic saving for generated music or AI transition clips independently. Audio and generation metadata are archived in `saved-sessions`. Installed versions store user data in `%LOCALAPPDATA%\PulseWeave`, while source versions store it in the project directory. Temporary session audio is cleared on normal exit.

The Studio music library exposes saved audio, explicitly imported copies and master recordings. Browse, filter, preview, favorite and load tracks onto the decks. Recordings are saved incrementally to the local library and can be downloaded from the workstation.

Select separate MASTER and HEADPHONES output devices in Settings to use PFL preview, headphone volume and the PFL/MASTER blend.

## Development

### Run from source

Install 64-bit Python 3.11, clone this repository, and run the following commands in PowerShell:

```powershell
git clone https://github.com/ZhaishenGForSaken/pulseweave-dj.git
cd pulseweave-dj
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\Launch.bat
```

If the `py` launcher is unavailable, use `python -m venv .venv` with Python 3.11 installed. The launcher automatically uses the project environment when available.

### Build the Windows installer

```powershell
powershell -ExecutionPolicy Bypass -File .\packaging\Build-Desktop.ps1
powershell -ExecutionPolicy Bypass -File .\packaging\Build-Installer.ps1 -BootstrapCompiler
```

The build scripts create the self-contained desktop bundle and compile the installer into `dist/`. Optional model weights are downloaded separately.

### Technology stack

- **Desktop** PySide6 and Qt WebEngine
- **Audio engine** Web Audio API
- **Backend** Python and FastAPI
- **Audio analysis** NumPy and SciPy
- **Music generation** ACE-Step and compatible HTTP APIs
- **Windows distribution** PyInstaller and Inno Setup

## Alpha status

PulseWeave is under active development. Audio analysis is optimized for steady-tempo, 4/4 music, and the detected BPM, key and phrase compatibility are estimates. Pitch-preserving stretching can affect transients, and unlocked playback changes pitch. Audio-device behavior and the quality and stability of long live sets depend on the hardware and music material.

## Contributing

Bug reports, feature suggestions and contributions are welcome through [GitHub Issues](https://github.com/ZhaishenGForSaken/pulseweave-dj/issues) and [pull requests](https://github.com/ZhaishenGForSaken/pulseweave-dj/pulls).

<p align="center">
  <a href="https://github.com/ZhaishenGForSaken/pulseweave-dj/releases">Download PulseWeave</a>
  &nbsp;·&nbsp;
  <a href="使用说明.md">中文文档</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/ZhaishenGForSaken/pulseweave-dj/issues">Report an issue</a>
</p>
