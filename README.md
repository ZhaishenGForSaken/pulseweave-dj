# PulseWeave · AI DJ Workstation

**v0.1.0-alpha.2** · Repository: `pulseweave-dj`

Windows desktop DJ workstation with independent A/B music generation and playback, a real-time mixer, and automatic transitions.

## Windows quick start

Download the Windows x64 installer from the [GitHub release](https://github.com/ZhaishenGForSaken/pulseweave-dj/releases/tag/v0.1.0-alpha.2) and run it. Launch PulseWeave from the Start menu or the installed shortcut. The installer includes the desktop application, Python runtime and audio/UI dependencies; no Python installation or virtual environment is needed.

The alpha installer is unsigned. Its SHA-256 checksum is provided with the release.

In Settings, choose **Demo** to exercise the mixer immediately, an API backend to use a hosted generation service, or **Local ACE-Step** to install and start the local model. Local model setup requires Internet access, additional disk space and compatible hardware. Its separate Python environment and model files are managed by PulseWeave.

### Run from source (development)

Install 64-bit Python 3.11 for Windows, then clone this repository or extract the source archive. In the project directory, run these commands in PowerShell:

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\Launch.bat --check
.\Launch.bat
```

If the Windows Python launcher `py` is unavailable, use `python -m venv .venv` with Python 3.11 installed. On later runs, double-click `Launch.bat`. The launcher automatically uses the project environment when it exists.

For an initial test without downloading a generation model, open **Settings**, choose **Demo**, then generate and play music on both decks. Demo audio is synthesized locally.

The application binds a private loopback HTTP port (8765 by default) and opens its own desktop window. Imports, audio analysis, demo mode, and playback work locally. A separate generation backend is required for prompt-based AI music.

## Choose a generation backend

- Local ACE-Step: select Local ACE-Step in Settings and use the local model installation/start control. PulseWeave downloads the model service, managed Python environment, dependencies and model weights as needed. If an ACE-Step API service is already running, connect to it at `http://127.0.0.1:8001`. See the [local model guide](LOCAL-MODEL.md) for hardware and configuration.
- Remote ACE-Step API: select the ACE-Step API backend and enter a compatible service URL and optional bearer token in Settings. The token must be entered again after restarting the desktop application.
- Generic API: configure a POST endpoint that returns audio bytes or JSON with an `audio_url` field. AI transition generation also requires an ACE-Step-compatible repaint API; ordinary DSP mixing works with generated or imported audio.
- Demo: generates a simple synthesized beat locally for checking the interface, mixer, and transitions without model weights.

ACE-Step's code and model weights are obtained separately from their upstream project and are subject to their own terms. The Windows installer contains the workstation runtime; users who choose an API or demo backend need no model download.

## DJ workflow

1. Enter a music prompt for either deck, select a target BPM and duration, and generate.
2. Start the first deck and generate the second in parallel.
3. Keep automatic phrase matching enabled and use Smart Transition. PulseWeave analyzes the audio and selects the outgoing and incoming mix points automatically. Enable Auto DJ for continuous unattended playback.
4. Keep the generation machine connected to the audio output device throughout your set.

### Automatic phrase matching

Each generated or imported track is analyzed for tempo (BPM), estimated musical key, beat and bar positions, rhythmic accents, and musical energy. Automatic phrase matching compares candidate sections of both tracks and uses their rhythmic and tonal compatibility, the current play position, and the selected 4/8/16-bar mix length to choose a nearby transition point. The mixer shows the proposed handoff so it can be checked before playback.

The detected tempo, key and musical structure are estimates from the audio signal; confidence and matching quality depend on the material. Disable automatic phrase matching to use CUE points and conventional beat alignment, or right-click a deck's CUE to override the incoming selection for that deck (Shift+right-click restores automatic selection).

AI transitions use tempo-aligned stereo phrases from the selected handoff and incoming cue. The original tracks overlap for the selected mix length. A level-matched AI layer fades in and out across that blend, and the low frequencies are handed over gradually in automatic DJ mix mode.

See the local model setup files for installation and startup of ACE-Step. Prompt-controlled music generation requires an available model server; demo mode is an audio-engine test.

## Local music storage

The backend settings include independent automatic-save options for generated songs and AI transition clips. Each result is archived immediately when its option was enabled at submission, with its audio and generation metadata in `saved-sessions`. The installed app stores its user data under `%LOCALAPPDATA%\PulseWeave`; the source version stores it in the project directory. Temporary session audio is cleaned up on normal exit. Imported originals and the model server's separately managed temporary files are unaffected.

## Audio routing

Choose the MASTER and HEADPHONES output devices in Settings. Refresh the output list and test each device before a DJ set. Separate devices enable pre-fader listening (PFL A/B), headphone volume and the PFL/MASTER headphone blend. Selecting the same physical output for both disables independent headphone monitoring to avoid duplicate audio.

## Verification

With the project environment installed, run the local analysis and cache tests:

```powershell
.\.venv\Scripts\python.exe -m unittest test_music_analysis test_session_cache test_local_backend
.\Launch.bat --smoke-test
```

With Node.js available, also run `node test_transition_planner.js` to test automatic phrase matching. The desktop smoke test uses demo audio by default and exercises playback, analysis, and transitions. To test real model generation and AI bridging, start an ACE-Step API server and follow [LOCAL-MODEL.md](LOCAL-MODEL.md).

## Build the Windows installer

From a Windows x64 development machine with Python 3.11, run:

```powershell
powershell -ExecutionPolicy Bypass -File .\packaging\Build-Desktop.ps1
powershell -ExecutionPolicy Bypass -File .\packaging\Build-Installer.ps1 -BootstrapCompiler
```

The first script creates a separate build environment and the self-contained `dist\PulseWeave` desktop folder. The second compiles the per-user Windows installer. The model weights are acquired separately by the local model manager.

To test the frozen executable using only the Windows system PATH and isolated user data, run:

```powershell
powershell -ExecutionPolicy Bypass -File .\packaging\Test-Desktop.ps1 -CheckCache -CheckLocalBackend
```

## Alpha limitations

- Tempo, beat and bar positions, key, and transition compatibility are estimated from the audio. Results depend on the track, and manual CUE and tempo controls remain available.
- The local model was tested on Windows with an NVIDIA RTX 4080 (16 GB). Generation quality, download size, and performance depend on model version and hardware.
- Audio routing depends on the available Windows output devices. Test the main and headphone outputs, as well as mix quality and uninterrupted playback, before a public performance. Extended live-set stability is still being evaluated.
- Prompt-based music and AI repainting require compatible generation backends. Demo mode and imported tracks can be used to exercise the mixer without a model.

Chinese usage guide: [使用说明.md](使用说明.md).

[ACE-Step upstream project and HTTP API](https://github.com/ACE-Step/ACE-Step-1.5)
