"""Local HTTP adapter and desktop launcher for PulseWeave."""
import base64
import binascii
import json
import math
import os
import socket
import sys
import threading
import time
import traceback
from io import BytesIO
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import numpy as np
import requests
import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from scipy.io import wavfile
from scipy.signal import resample_poly
from starlette.concurrency import run_in_threadpool
from session_cache import SessionCache
from music_library import create_library_router

FROZEN = bool(getattr(sys, "frozen", False))
ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
DATA_ROOT = Path(os.environ.get("PULSE_DATA_ROOT") or (
    Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "PulseWeave"
    if FROZEN else ROOT
)).resolve()
SAVED_ROOT = DATA_ROOT / "saved-sessions"
VERSION = "0.2.0-alpha.1"
SMOKE_STATUS = None
LOCAL_ENDPOINT = "http://127.0.0.1:8001"
GENERATION_TIMEOUT = 1200
MAX_AUDIO_BYTES = 256 * 1024 * 1024
MAX_ANALYSIS_BYTES = 64 * 1024 * 1024

app = FastAPI()
app.mount("/static", StaticFiles(directory=ROOT / "static", check_dir=False), name="static")
app.include_router(create_library_router(DATA_ROOT))


class BackendConfig(BaseModel):
    mode: str = "local"
    url: str = ""
    token: str = ""


class TrackRequest(BackendConfig):
    prompt: str = Field(default="", max_length=10000)
    lyrics: str = Field(default="", max_length=20000)
    bpm: int = Field(default=128, ge=30, le=300)
    duration: float = Field(default=60, ge=10, le=600)
    key_scale: str = ""
    model: str = ""
    thinking: bool = False
    deck: str = Field(default="", max_length=8)
    save: bool = False


class TransitionRequest(BackendConfig):
    prompt: str = Field(default="", max_length=10000)
    bpm: int = Field(default=128, ge=30, le=300)
    duration: float = Field(default=8, ge=2, le=30)
    left: str
    right: str
    model: str = ""
    from_deck: str = Field(default="", max_length=8)
    to_deck: str = Field(default="", max_length=8)
    save: bool = False


def endpoint(config):
    """Respect explicit URLs while defaulting only local connections."""
    mode = config.mode.lower()
    if mode not in {"local", "ace", "remote", "api", "generic", "demo"}:
        raise HTTPException(422, "Unknown generation backend.")
    url = (config.url or (LOCAL_ENDPOINT if mode == "local" else "")).rstrip("/")
    if mode == "demo":
        return ""
    try:
        parts = urlsplit(url)
        if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username:
            raise ValueError()
        _ = parts.port
    except ValueError as exc:
        raise HTTPException(422, "Provide a valid HTTP or HTTPS backend URL.") from exc
    if mode == "local" and parts.hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise HTTPException(422, "Local ACE-Step requires a loopback URL. Select Remote ACE-Step for other hosts.")
    return url


def headers_for(config):
    if not config.token.strip():
        return {}
    return {"Authorization": "Bearer " + config.token.strip()}


def check_response(response):
    try:
        response.raise_for_status()
    except requests.HTTPError as exc:
        raise RuntimeError(f"Backend returned HTTP {response.status_code}.") from exc
    return response


def ace_data(response):
    body = check_response(response).json()
    if body.get("code", 200) != 200 or body.get("error"):
        raise RuntimeError(str(body.get("error") or "ACE-Step request failed."))
    return body.get("data")


def origin(url):
    parts = urlsplit(url)
    default_port = 443 if parts.scheme == "https" else 80
    return parts.scheme, parts.hostname, parts.port or default_port


def download_audio(base, audio_url, headers):
    url = urljoin(base + "/", audio_url)
    if urlsplit(url).scheme not in {"http", "https"}:
        raise RuntimeError("Backend returned an invalid audio download URL.")
    # Signed URLs on a separate CDN do not require the generation API token.
    download_headers = headers if origin(url) == origin(base) else {}
    with requests.get(url, headers=download_headers, timeout=(15, 120), stream=True) as response:
        check_response(response)
        content = bytearray()
        for chunk in response.iter_content(65536):
            content.extend(chunk)
            if len(content) > MAX_AUDIO_BYTES:
                raise RuntimeError("Audio download exceeds the 256 MB limit.")
        media_type = response.headers.get("Content-Type", "").split(";")[0]
    return audio_response(bytes(content), media_type)


def audio_response(content, media_type="", metadata=None):
    if not content:
        raise RuntimeError("Backend returned an empty audio file.")
    if len(content) > MAX_AUDIO_BYTES:
        raise RuntimeError("Audio response exceeds the 256 MB limit.")
    if content[:4] == b"RIFF" and content[8:12] == b"WAVE":
        media_type = "audio/wav"
    elif content[:4] == b"fLaC":
        media_type = "audio/flac"
    elif content[:4] == b"OggS":
        media_type = "audio/ogg"
    elif content[:3] == b"ID3" or (len(content) > 1 and content[0] == 255 and content[1] & 224 == 224):
        media_type = "audio/mpeg"
    if not media_type.startswith("audio/"):
        raise RuntimeError("Backend did not return a recognized audio file.")
    response_headers = {}
    if metadata:
        bpm = metadata.get("bpm")
        key = metadata.get("keyscale") or metadata.get("key_scale")
        if isinstance(bpm, (int, float)) and math.isfinite(bpm):
            response_headers["X-Track-BPM"] = str(bpm)
        if isinstance(key, str) and key.isascii() and key.isprintable():
            response_headers["X-Track-Key"] = key
    return Response(content, media_type=media_type, headers=response_headers)


def ace_generate(base, headers, payload, source=None):
    """Submit asynchronous ACE-Step job, poll and fetch its first audio file."""
    if source is None:
        submitted = requests.post(base + "/release_task", json=payload, headers=headers, timeout=(10, 60))
    else:
        form = {
            key: json.dumps(value) if isinstance(value, bool) else str(value)
            for key, value in payload.items()
        }
        submitted = requests.post(
            base + "/release_task", data=form,
            files={"src_audio": ("transition-context.wav", source, "audio/wav")},
            headers=headers, timeout=(10, 60)
        )
    task = ace_data(submitted)["task_id"]
    deadline = time.monotonic() + GENERATION_TIMEOUT
    while time.monotonic() < deadline:
        result = requests.post(
            base + "/query_result", json={"task_id_list": [task]},
            headers=headers, timeout=(10, 30)
        )
        entries = ace_data(result)
        entry = next((item for item in entries if item.get("task_id") == task), None)
        if entry is None and len(entries) == 1:
            entry = entries[0]
        if entry:
            status = str(entry.get("status"))
            if status == "2":
                raise RuntimeError(str(entry.get("result") or "ACE-Step generation failed."))
            if status == "1":
                items = entry["result"]
                if isinstance(items, str):
                    items = json.loads(items)
                if isinstance(items, dict):
                    items = [items]
                selected = next((item for item in items if item.get("file")), None)
                if not selected:
                    raise RuntimeError("ACE-Step returned no generated audio.")
                response = download_audio(base, selected["file"], headers)
                return audio_response(response.body, response.media_type, selected.get("metas"))
        time.sleep(2)
    raise TimeoutError("Generation timed out after 20 minutes.")


def generation_error(exc):
    if isinstance(exc, requests.ConnectionError):
        return HTTPException(502, "Cannot connect to the music generator. Check its address and confirm the model server is running.")
    if isinstance(exc, (requests.Timeout, TimeoutError)):
        return HTTPException(504, "The music generator timed out. Check model progress, then retry.")
    if isinstance(exc, (RuntimeError, ValueError)):
        return HTTPException(502, str(exc)[:500])
    return HTTPException(502, "Unexpected response from the music generator.")


@app.get("/")
def index():
    return FileResponse(ROOT / "index.html")


@app.get("/session-cache")
def cache_summary():
    cache = getattr(app.state, "session_cache", None)
    if cache is None:
        return {"tracks": 0, "transitions": 0, "count": 0, "pending": 0,
                "saved_count": 0, "saved_path": str(SAVED_ROOT)}
    return cache.summary()


def local_backend_manager():
    manager = getattr(app.state, "local_backend", None)
    if manager is None:
        raise HTTPException(503, "The desktop local-model manager is unavailable.")
    return manager


@app.get("/local-backend/status")
def local_backend_status():
    return local_backend_manager().status()


def require_local_backend_action(request: Request):
    # A custom header keeps cross-origin browser pages from initiating a large
    # local installation through a simple form submission.
    if request.headers.get("X-PulseWeave-Action") != "local-backend":
        raise HTTPException(403, "Start or stop the local model from PulseWeave settings.")


@app.post("/local-backend/start")
def local_backend_start(request: Request):
    require_local_backend_action(request)
    return local_backend_manager().start()


@app.post("/local-backend/stop")
def local_backend_stop(request: Request):
    require_local_backend_action(request)
    return local_backend_manager().stop()


@app.post("/analyze")
async def analyze_track(
    request: Request, bpm_hint: float | None = Query(default=None, ge=30, le=300)
):
    """Analyze decoded PCM received from either a generated or imported track."""
    from music_analysis import analyze_music

    audio = bytearray()
    async for chunk in request.stream():
        if len(audio) + len(chunk) > MAX_ANALYSIS_BYTES:
            raise HTTPException(413, "Audio exceeds the local analysis size limit.")
        audio.extend(chunk)
    if not audio:
        raise HTTPException(422, "Audio is required.")
    try:
        return await run_in_threadpool(analyze_music, bytes(audio), bpm_hint)
    except (ValueError, EOFError) as exc:
        raise HTTPException(422, str(exc)) from exc


def cached_generation(data, kind, generate_audio):
    """Keep a session copy and optionally archive the result as soon as it arrives."""
    cache = getattr(app.state, "session_cache", None)
    if cache is None:
        return generate_audio(data)
    if not cache.job_started():
        raise HTTPException(409, "The DJ session is closing.")
    try:
        response = generate_audio(data)
        metadata = {
            "duration": data.duration, "mode": data.mode, "model": data.model,
        }
        if kind == "track":
            metadata.update(deck=data.deck, key_scale=data.key_scale)
        else:
            metadata.update(source_deck=data.from_deck, target_deck=data.to_deck)
        try:
            bpm = float(response.headers.get("X-Track-BPM", data.bpm))
            path = cache.record(response.body, response.media_type, kind=kind,
                                prompt=data.prompt, bpm=bpm, metadata=metadata,
                                archive=data.save)
            status = "archived" if data.save else "cached"
            response.headers["X-Pulse-Cache-Status"] = status if path else "closed"
        except Exception as exc:
            # A disk failure must not stop music playback.
            print(f"Could not cache {kind}: {exc}", flush=True)
            response.headers["X-Pulse-Cache-Status"] = "error"
        return response
    finally:
        cache.job_finished()


@app.post("/backend/check")
def check_backend(config: BackendConfig):
    base = endpoint(config)
    mode = config.mode.lower()
    if mode == "demo":
        return {"ok": True, "message": "Built-in demo synthesizer ready."}
    headers = headers_for(config)
    try:
        if mode in {"generic", "api"}:
            result = requests.get(base, headers=headers, timeout=10)
            if result.status_code not in {200, 204, 405}:
                check_response(result)
            return {"ok": True, "message": "API endpoint reachable. Generation requires a compatible POST response."}
        payload = ace_data(requests.get(base + "/v1/models", headers=headers, timeout=10))
        return {
            "ok": True, "message": "ACE-Step connected.",
            "models": payload.get("models", []),
            "default_model": payload.get("default_model")
        }
    except Exception as exc:
        return {"ok": False, "message": generation_error(exc).detail}


@app.post("/generate")
def generate(data: TrackRequest):
    return cached_generation(data, "track", generate_track_audio)


def generate_track_audio(data: TrackRequest):
    base = endpoint(data)
    mode = data.mode.lower()
    if mode == "demo":
        return audio_response(demo(data), "audio/wav", {"bpm": data.bpm})
    if not data.prompt.strip():
        raise HTTPException(422, "Enter a prompt before generating music.")
    headers = headers_for(data)
    payload = {
        "prompt": data.prompt.strip(),
        "lyrics": data.lyrics.strip() or "[Instrumental]",
        "bpm": data.bpm, "audio_duration": data.duration, "audio_format": "wav",
        "batch_size": 1, "thinking": data.thinking,
        "use_cot_caption": data.thinking, "use_cot_language": data.thinking,
    }
    if data.key_scale:
        payload["key_scale"] = data.key_scale
    if data.model:
        payload["model"] = data.model
    try:
        if mode in {"generic", "api"}:
            result = check_response(requests.post(base, json=payload, headers=headers, timeout=(15, GENERATION_TIMEOUT)))
            media_type = result.headers.get("Content-Type", "").split(";")[0]
            if media_type.startswith("audio/") or result.content[:4] in {b"RIFF", b"fLaC", b"OggS"}:
                return audio_response(result.content, media_type)
            return download_audio(base, result.json()["audio_url"], headers)
        return ace_generate(base, headers, payload)
    except Exception as exc:
        raise generation_error(exc) from exc


def encode_wav(samples, rate):
    output = BytesIO()
    wavfile.write(output, rate, (np.clip(samples, -1, 1) * 32767).astype(np.int16))
    return output.getvalue()


def decode_wav(content):
    rate, samples = wavfile.read(BytesIO(content))
    if rate <= 0 or samples.size == 0 or samples.ndim > 2:
        raise ValueError("Invalid WAV audio.")
    if np.issubdtype(samples.dtype, np.signedinteger):
        samples = samples.astype(np.float32) / float(-np.iinfo(samples.dtype).min)
    elif samples.dtype == np.uint8:
        samples = (samples.astype(np.float32) - 128) / 128
    else:
        samples = samples.astype(np.float32)
    if not np.isfinite(samples).all():
        raise ValueError("WAV contains invalid samples.")
    if samples.ndim == 1:
        samples = np.repeat(samples[:, None], 2, axis=1)
    elif samples.shape[1] == 1:
        samples = np.repeat(samples, 2, axis=1)
    elif samples.shape[1] != 2:
        raise ValueError("Use mono or stereo WAV clips.")
    return rate, samples


def context_clip(encoded, target_rate):
    if len(encoded) > 25 * 1024 * 1024:
        raise ValueError("Transition context is too large.")
    try:
        content = base64.b64decode(encoded.split(",", 1)[-1], validate=True)
        rate, samples = decode_wav(content)
    except (ValueError, binascii.Error, EOFError) as exc:
        raise ValueError("Transition requires valid base64 WAV clips.") from exc
    if not 1 <= len(samples) / rate <= 30:
        raise ValueError("Each transition context clip must be between 1 and 30 seconds.")
    if rate != target_rate:
        divisor = math.gcd(rate, target_rate)
        samples = resample_poly(samples, target_rate // divisor, rate // divisor, axis=0)
    return samples


@app.post("/transition")
def generate_transition(data: TransitionRequest):
    return cached_generation(data, "transition", generate_bridge_audio)


def generate_bridge_audio(data: TransitionRequest):
    base = endpoint(data)
    if data.mode.lower() in {"demo", "generic", "api"}:
        raise HTTPException(422, "AI bridging requires an ACE-Step backend. Use the DSP crossfade for this backend.")
    target_rate = 48000
    try:
        left = context_clip(data.left, target_rate)
        right = context_clip(data.right, target_rate)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    start = len(left) / target_rate
    end = start + data.duration
    combined = np.concatenate((left, np.zeros((round(data.duration * target_rate), 2), dtype=np.float32), right))
    payload = {
        "prompt": (data.prompt + ", seamless instrumental DJ transition between the two supplied rhythmic patterns, "
                   "preserve a continuous kick and groove, gradually evolve the outgoing rhythm and texture "
                   "into the incoming rhythm and texture, with no sudden cut or silence").strip(", "),
        "lyrics": "[Instrumental]",
        "bpm": data.bpm,
        "audio_duration": len(combined) / target_rate,
        "audio_format": "wav", "batch_size": 1, "thinking": False,
        "use_cot_caption": False, "use_cot_language": False,
        "task_type": "repaint", "repainting_start": start,
        "repainting_end": end, "chunk_mask_mode": "explicit",
    }
    if data.model:
        payload["model"] = data.model
    try:
        result = ace_generate(base, headers_for(data), payload, source=encode_wav(combined, target_rate))
        rate, generated = decode_wav(result.body)
        bridge = generated[round(start * rate):round(end * rate)]
        if len(bridge) < round(data.duration * rate) * 0.9:
            raise RuntimeError("Generated transition is too short.")
        return audio_response(encode_wav(bridge, rate), "audio/wav")
    except Exception as exc:
        raise generation_error(exc) from exc


def demo(data):
    """Create a tempo-known stereo test track using a small procedural synthesizer."""
    rate = 44100
    bpm = data.bpm
    seconds = min(180, max(10, data.duration))
    t = np.arange(round(rate * seconds), dtype=np.float32) / rate
    beat = t * bpm / 60
    phase = beat % 1 * 60 / bpm
    rng = np.random.default_rng()
    kick = np.sin(2*np.pi*(48*phase + 2.7*(1-np.exp(-phase*38)))) * np.exp(-phase*12)
    hat_phase = (beat * 2) % 1
    hat = rng.uniform(-1, 1, len(t)).astype(np.float32) * np.exp(-hat_phase*20)*.1
    notes = rng.choice([43.65, 49, 55, 65.4], 8)
    bass_freq = notes[(beat.astype(int)//2)%8]
    bass = np.sin(2*np.pi*np.cumsum(bass_freq)/rate)*np.exp(-((beat+.5)%1)*3)*.28
    chord = np.sin(2*np.pi*220*t)*.04 + np.sin(2*np.pi*329.63*t)*.04
    signal = np.tanh(kick*.65 + hat + bass + chord)
    return encode_wav(np.column_stack((signal, signal)), rate)


def launch(smoke_test=False):
    if smoke_test:
        os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
    smoke_cache = smoke_test and os.environ.get("PULSE_SMOKE_CACHE") == "1"
    DATA_ROOT.mkdir(parents=True, exist_ok=True)
    saved_root = SAVED_ROOT
    if smoke_cache and os.environ.get("PULSE_SMOKE_SAVE_ROOT"):
        saved_root = Path(os.environ["PULSE_SMOKE_SAVE_ROOT"])
    cache = SessionCache(root=DATA_ROOT / ".session-cache", saved_root=saved_root)
    app.state.session_cache = cache
    from local_backend import LocalBackendManager
    manager = LocalBackendManager(DATA_ROOT)
    app.state.local_backend = manager
    from PySide6.QtCore import QTimer, QUrl
    from PySide6.QtWidgets import QApplication, QFileDialog, QMessageBox
    from PySide6.QtWebEngineWidgets import QWebEngineView
    from PySide6.QtWebEngineCore import QWebEnginePage, QWebEngineProfile, QWebEngineSettings

    sock = socket.socket()
    try:
        sock.bind(("127.0.0.1", 8765))
    except OSError:
        sock.bind(("127.0.0.1", 0))
    sock.listen()
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning"))
    worker = threading.Thread(target=lambda: server.run(sockets=[sock]), daemon=True)
    worker.start()
    for _ in range(200):
        if server.started or not worker.is_alive():
            break
        time.sleep(.05)
    if not server.started:
        raise RuntimeError("Could not start the local DJ application server.")

    qt = QApplication([])
    if FROZEN:
        qt.setApplicationName("PulseWeave")
        qt.setApplicationVersion(VERSION)
    view = QWebEngineView()
    if smoke_test:
        profile = QWebEngineProfile(view)
    else:
        profile = QWebEngineProfile("PULSE", view)
        if FROZEN or os.environ.get("PULSE_DATA_ROOT"):
            profile.setPersistentStoragePath(str(DATA_ROOT / "browser-profile"))
            profile.setCachePath(str(DATA_ROOT / "browser-cache"))
    page = QWebEnginePage(profile, view)
    view.setPage(page)

    def save_library_download(download):
        url = download.url()
        if (url.scheme() != "http" or url.host() != "127.0.0.1"
                or url.port() != port or not url.path().startswith("/library/audio/")):
            download.cancel()
            return
        suggested = Path(download.suggestedFileName()).name or "PulseWeave-audio"
        location, _ = QFileDialog.getSaveFileName(
            view, "导出音频", str(Path.home() / "Downloads" / suggested),
            "音频文件 (*.wav *.webm *.ogg *.mp4 *.m4a *.mp3 *.flac *.opus *.aac *.aiff);;所有文件 (*)",
        )
        if not location:
            download.cancel()
            return
        destination = Path(location)
        download.setDownloadDirectory(str(destination.parent))
        download.setDownloadFileName(destination.name)
        download.accept()

    profile.downloadRequested.connect(save_library_download)
    def answer_audio_permission(origin, feature):
        # Chromium requires input permission on some systems to reveal output
        # device names. The settings UI requests this only on an explicit refresh.
        trusted_origin = (origin.scheme() == "http" and origin.host() == "127.0.0.1"
                          and origin.port() == port)
        allowed = False
        if trusted_origin and feature == QWebEnginePage.Feature.MediaAudioCapture:
            if smoke_test:
                allowed = os.environ.get("PULSE_AUDIO_PROBE_PERMISSION") == "1"
            else:
                allowed = QMessageBox.question(
                    view, "音频设备识别",
                    "系统需要临时访问音频输入，才能显示完整的主输出和耳机设备名称。"
                    "设备列表获取后会立即关闭音频输入，程序不会录音。是否允许？",
                    QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
                    QMessageBox.StandardButton.No,
                ) == QMessageBox.StandardButton.Yes
        policy = (QWebEnginePage.PermissionPolicy.PermissionGrantedByUser if allowed
                  else QWebEnginePage.PermissionPolicy.PermissionDeniedByUser)
        page.setFeaturePermission(origin, feature, policy)

    page.featurePermissionRequested.connect(answer_audio_permission)
    view.settings().setAttribute(QWebEngineSettings.WebAttribute.LocalStorageEnabled, True)
    view.setWindowTitle("PulseWeave · AI DJ Workstation")
    view.resize(1440, 900)
    if smoke_test:
        view.settings().setAttribute(QWebEngineSettings.WebAttribute.PlaybackRequiresUserGesture, False)
        smoke_mode = os.environ.get("PULSE_SMOKE_MODE", "demo")
        smoke_routing = os.environ.get("PULSE_SMOKE_ROUTING") == "1"
        smoke_model_manager = os.environ.get("PULSE_SMOKE_MODEL_MANAGER") == "1"
        smoke_v02 = os.environ.get("PULSE_SMOKE_V02") == "1"
        def finish_load(ok):
            if not ok:
                qt.exit(1)
                return
            if os.environ.get("PULSE_AUDIO_PROBE") == "1":
                probe_permission = os.environ.get("PULSE_AUDIO_PROBE_PERMISSION") == "1"
                page.runJavaScript("window.pulseProbePermission = " + json.dumps(probe_permission) + ";" + """
                    document.body.dataset.smoke = "pending";
                    (async () => {
                        try {
                            let devices = await navigator.mediaDevices.enumerateDevices();
                            if (window.pulseProbePermission) {
                                const temporaryInput = await navigator.mediaDevices.getUserMedia({audio: true, video: false});
                                try {
                                    devices = await navigator.mediaDevices.enumerateDevices();
                                } finally {
                                    temporaryInput.getTracks().forEach(track => track.stop());
                                }
                            }
                            const testAudio = new AudioContext();
                            const result = {
                                secure: isSecureContext,
                                contextSink: typeof testAudio.setSinkId,
                                elementSink: typeof HTMLMediaElement.prototype.setSinkId,
                                outputs: devices.filter(x => x.kind === "audiooutput").map(
                                    x => ({label: x.label, hasId: !!x.deviceId, default: x.deviceId === "default"})
                                )
                            };
                            const other = devices.find(x => x.kind === "audiooutput" && x.deviceId && x.deviceId !== "default" && x.deviceId !== "communications");
                            if (other && typeof testAudio.setSinkId === "function") {
                                await testAudio.setSinkId(other.deviceId);
                                result.contextDeviceSelected = testAudio.sinkId === other.deviceId;
                            }
                            if (other && typeof HTMLMediaElement.prototype.setSinkId === "function") {
                                const output = new Audio();
                                await output.setSinkId(other.deviceId);
                                result.elementDeviceSelected = output.sinkId === other.deviceId;
                            }
                            await testAudio.close();
                            document.body.dataset.audioProbe = JSON.stringify(result);
                            document.body.dataset.smoke = "passed";
                        } catch (error) {
                            document.body.dataset.smoke = error.message;
                        }
                    })();
                """)
                poll_smoke()
                return
            page.runJavaScript("window.pulseSmokeMode = " + json.dumps(smoke_mode) + ";" +
                               "window.pulseSmokeCache = " + json.dumps(smoke_cache) + ";" +
                               "window.pulseSmokeRouting = " + json.dumps(smoke_routing) + ";" +
                               "window.pulseSmokeModelManager = " + json.dumps(smoke_model_manager) + ";" +
                               "window.pulseSmokeV02 = " + json.dumps(smoke_v02) + ";" + """
                document.body.dataset.smoke = "pending";
                (async () => {
                    try {
                        for (const id of ["play-a", "generate-a", "play-b", "generate-b", "crossfade"]) {
                            if (!document.getElementById(id)) throw Error("Missing control " + id);
                        }
                        config.mode = window.pulseSmokeMode;
                        config.url = "http://127.0.0.1:8001";
                        updateBackend();
                        const realModel = config.mode === "local";
                        const testCache = window.pulseSmokeCache;
                        const testRouting = window.pulseSmokeRouting;
                        if (window.pulseSmokeModelManager) {
                            const blocked = await fetch("/local-backend/start", {method: "POST"});
                            if (blocked.status !== 403) throw Error("Local installer did not require an explicit action");
                            const model = await fetch("/local-backend/status").then(r => r.json());
                            if (typeof model.state !== "string" || !Array.isArray(model.logs)) {
                                throw Error("Local backend status unavailable");
                            }
                            if (model.external) {
                                const header = {"X-PulseWeave-Action": "local-backend"};
                                await fetch("/local-backend/start", {method: "POST", headers: header});
                                await new Promise(resolve => setTimeout(resolve, 1000));
                                await fetch("/local-backend/stop", {method: "POST", headers: header});
                                const after = await fetch("/local-backend/status").then(r => r.json());
                                if (!after.external) throw Error("Externally managed local model was not preserved");
                            }
                        }
                        const setSaveOptions = (tracks, transitions) => {
                            if (!testCache) return;
                            showSettings();
                            document.getElementById("save-tracks").checked = tracks;
                            document.getElementById("save-transitions").checked = transitions;
                            document.getElementById("save-settings").click();
                            const stored = JSON.parse(localStorage.getItem("pulse-backend") || "{}");
                            if (stored.save_tracks !== tracks || stored.save_transitions !== transitions) {
                                throw Error("Save options were not persisted");
                            }
                        };
                        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
                        let testMaster, testHeadphones;
                        const chooseRoutes = async (main, headphones) => {
                            showSettings();
                            document.getElementById("master-device").value = main;
                            document.getElementById("cue-device").value = headphones;
                            document.getElementById("save-settings").click();
                            await audioReady();
                            await audioRouting.applyRouting();
                        };
                        if (testRouting) {
                            await audioRouting.refreshDevices({ask: true});
                            const outputs = audioRouting.devices.filter(device =>
                                device.deviceId !== "default" && device.deviceId !== "communications");
                            testMaster = outputs[0]?.deviceId;
                            testHeadphones = outputs.find(device =>
                                testMaster && !audioRouting.sameOutput(testMaster, device.deviceId))?.deviceId;
                            if (!testMaster || !testHeadphones) throw Error("Need two discrete audio outputs for routing test");
                            for (const [id, value] of [["master","5"],["cue-volume","5"],["cue-blend","0"]]) {
                                const input = document.getElementById(id);
                                input.value = value;
                                input.dispatchEvent(new Event("input"));
                            }
                            await chooseRoutes(testMaster, testHeadphones);
                            if (audioRouting.masterActual !== testMaster ||
                                audioRouting.cueActual !== testHeadphones ||
                                audioRouting.cueOutput.element.sinkId !== testHeadphones ||
                                audioRouting.cueOutput.element.paused) {
                                throw Error("Independent audio endpoints not selected");
                            }
                            await chooseRoutes(testMaster, testMaster);
                            if (audioRouting.cueActual !== "none") throw Error("Same output was not isolated");
                            await chooseRoutes(testMaster, testHeadphones);
                            const savedRoutes = JSON.parse(localStorage.getItem("pulse-audio-routing") || "{}");
                            if (savedRoutes.master !== testMaster || savedRoutes.cue !== testHeadphones) {
                                throw Error("Audio routing preferences not persisted");
                            }
                        }
                        const until = async predicate => {
                            const deadline = Date.now() + (window.pulseSmokeV02 ? 65000 : 35000);
                            while (!predicate()) {
                                if (Date.now() > deadline) throw Error("Timed out waiting for transition");
                                await wait(100);
                            }
                        };
                        const verifyAnalysis = async (...tracks) => {
                            await waitForTrackAnalysis(tracks, 20000);
                            for (const deck of tracks) {
                                const analysis = deck.analysis;
                                if (!analysis || !Number.isFinite(analysis.bpm) || !analysis.key?.name ||
                                    analysis.beats.length < 8 || analysis.bars.length < 2 ||
                                    analysis.bars.some(bar => bar.pattern.length !== 16) ||
                                    deck.manualCue) {
                                    throw Error("Music analysis unavailable for Deck " + deck.id);
                                }
                            }
                        };
                        const verifyAutoPlan = (mix, playbackPosition) => {
                            const plan = mix.plan;
                            if (!plan?.analyzed || plan.manualCue || !Number.isFinite(plan.match?.score) ||
                                !Number.isFinite(plan.cue) ||
                                Math.abs(mix.incoming.offset - plan.cue) > .03 ||
                                !document.getElementById("auto-cue").checked) {
                                throw Error("Automatic BPM/key/pattern plan not used for playback");
                            }
                            if (playbackPosition !== undefined && Math.abs(plan.anchor - playbackPosition) > 18) {
                                throw Error("Automatic transition did not choose a nearby phrase");
                            }
                            if (mix.incoming.keyLock &&
                                (!mix.incoming.sourceTempo?.locked || Math.abs(mix.incoming.sourceTempo.nativeRate - 1) > .02)) {
                                throw Error("Key Lock was not used for synchronized playback");
                            }
                            return {anchor: plan.anchor, cue: plan.cue, match: plan.match};
                        };
                        if (window.pulseSmokeV02) {
                            const click = id => document.getElementById(id).click();
                            click("workspace-performance");
                            if (document.body.dataset.workspace !== "performance") throw Error("Performance mode unavailable");
                            click("workspace-studio");
                            if (document.body.dataset.workspace !== "studio") throw Error("Studio mode unavailable");
                            config.save_tracks = true;
                            config.save_transitions = false;
                            document.getElementById("master").value = "5";
                            document.getElementById("master").dispatchEvent(new Event("input"));
                            document.getElementById("fade-bars").value = "4";
                            await setSession.start({
                                duration: 10, styles: "Melodic Techno → Peak-Time Techno",
                                bpmStart: 126, bpmEnd: 132, energyArc: "rise",
                                vocalRatio: 20, trackDuration: 30, bufferDepth: 2
                            });
                            await until(() => setSession.running && setSession.readyCount() >= 2 &&
                                Object.values(decks).some(deck => deck.playing));
                            const readyTracks = setSession.readyCount();
                            const before = Object.values(decks).find(deck => deck.playing);
                            if (!before) throw Error("Set session did not begin playback");
                            const queued = setSession.items.filter(item => item.state === "ready");
                            if (queued.length < 2 || queued.some(item => !item.plan)) {
                                throw Error("Generated buffer did not contain planned tracks");
                            }
                            click("workspace-performance");
                            await mixRecording.start("PulseWeave v0.2 mix verification");
                            await wait(3000);
                            const recorded = await mixRecording.stop();
                            if (!recorded?.id || recorded.source !== "recording" || recorded.bytes < 1000) {
                                throw Error("Master recording was not saved");
                            }
                            const recordingResponse = await fetch("/library/audio/" + recorded.id);
                            if (!recordingResponse.ok) throw Error("Saved recording inaccessible");
                            const mixAudio = await context.decodeAudioData(await recordingResponse.arrayBuffer());
                            const samples = mixAudio.getChannelData(0);
                            let sum = 0;
                            for (let i = 0; i < samples.length; i += 32) sum += samples[i] * samples[i];
                            if (mixAudio.duration < 1.5 || sum < 1e-7) throw Error("Recorded master audio is silent or too short");
                            await setSession.stop();
                            await until(() => !setSession.running);
                            if (!Object.values(decks).some(deck => deck.playing)) throw Error("Stopping set planning stopped the music");
                            if (transition) await until(() => !transition);
                            const libraryItems = await musicLibrary.refresh(true);
                            const savedTrack = libraryItems.find(item => item.source === "generated");
                            if (!savedTrack || !libraryItems.some(item => item.id === recorded.id)) {
                                throw Error("Library did not index generated music and recordings");
                            }
                            const idle = Object.values(decks).find(deck => !deck.playing);
                            if (!idle) throw Error("No idle deck for library load");
                            await musicLibrary.load(savedTrack.id, idle.id);
                            if (!idle.buffer || idle.buffer.duration < 20) throw Error("Library deck loading failed");
                            click("workspace-performance");
                            await wait(250);
                            document.body.dataset.audioProbe = JSON.stringify({
                                plannedQueueReady: readyTracks,
                                recordedSeconds: mixAudio.duration,
                                recordingBytes: recorded.bytes,
                                libraryItems: libraryItems.length,
                                libraryLoad: idle.id,
                                workspaceModes: true
                            });
                            document.body.dataset.smoke = "passed";
                            return;
                        }
                        let bridgeCalls = 0;
                        const bridgePatterns = [];
                        if (realModel) {
                            const fetchAudio = window.fetch.bind(window);
                            window.fetch = async (resource, options) => {
                                if (resource === "/transition") {
                                    bridgeCalls++;
                                    const payload = JSON.parse(options.body);
                                    const plan = pendingTransition?.plan;
                                    if (plan) bridgePatterns.push({
                                        anchor: plan.anchor, phraseEnd: plan.phraseEnd,
                                        cue: plan.cue, score: plan.match?.score,
                                        duration: payload.duration, modelSeconds: plan.modelSeconds
                                    });
                                    await wait(350);
                                }
                                return fetchAudio(resource, options);
                            };
                        }
                        document.getElementById("length-a").value = "30";
                        document.getElementById("length-b").value = "30";
                        setSaveOptions(true, true);
                        await generate(decks.a);
                        if (!decks.a.buffer || decks.a.buffer.duration < 29) throw Error("Deck A not generated");
                        await startManual(decks.a);
                        if (!decks.a.playing) throw Error("Deck A did not play");
                        setSaveOptions(false, true);
                        await generate(decks.b);
                        if (!decks.a.playing || !decks.b.buffer || decks.b.buffer.duration < 29) {
                            throw Error("Parallel Deck B generation failed");
                        }
                        await verifyAnalysis(decks.a, decks.b);
                        const musicAnalysis = [decks.a, decks.b].map(deck => ({
                            deck: deck.id, bpm: deck.analysis.bpm, key: deck.analysis.key.name,
                            barCount: deck.analysis.bars.length
                        }));
                        if (!realModel && (Math.abs(musicAnalysis[0].bpm - 128) > 8 ||
                            Math.abs(musicAnalysis[1].bpm - 132) > 8)) {
                            throw Error("Tempo estimates outside demo tolerance");
                        }
                        if (testRouting) {
                            document.getElementById("pfl-b").click();
                            await startManual(decks.b);
                            await wait(200);
                            if (!audioRouting.pfl.b || audioRouting.pfl.a ||
                                audioRouting.pflGains.b.gain.value < 0.8 ||
                                decks.b.fade.gain.value > 0.05 ||
                                audioRouting.cueActual !== testHeadphones) {
                                throw Error("Deck B PFL is not isolated from the master crossfader");
                            }
                            stop(decks.b);
                            document.getElementById("pfl-b").click();
                            document.body.dataset.audioProbe = JSON.stringify({
                                master: audioRouting.name(testMaster),
                                headphones: audioRouting.name(testHeadphones),
                                independentPFL: true, sameDeviceRejected: true
                            });
                        }
                        if (realModel) {
                            document.getElementById("ai-bridge").checked = true;
                            const firstPosition = position(decks.a);
                            const startFirst = smartTransition(true);
                            await wait(100);
                            if (transition) throw Error("AI transition started before generation finished");
                            await startFirst;
                            await until(() => transition !== null);
                            if (!transition.ai) throw Error("Expected AI transition after generation");
                            if (bridgeCalls !== 1) throw Error("Expected one AI bridge request");
                            const firstMix = transition;
                            const firstPlan = verifyAutoPlan(firstMix, firstPosition);
                            if (!bridgePatterns[0] || bridgePatterns[0].anchor <= 0 ||
                                bridgePatterns[0].phraseEnd >= decks.a.buffer.duration ||
                                Math.abs(bridgePatterns[0].duration - firstMix.duration) > 1 ||
                                firstMix.duration < 12 || Math.abs(decks.b.started - firstMix.start) > .01) {
                                throw Error("AI transition did not use a live phrase and full overlapping mix");
                            }
                            await until(() => context.currentTime >= firstMix.start + firstMix.duration * .35);
                            if (decks.a.fade.gain.value < .35 || decks.b.fade.gain.value < .12) {
                                throw Error("Outgoing and incoming did not overlap in first half");
                            }
                            await until(() => context.currentTime >= firstMix.start + firstMix.duration * .65);
                            if (decks.a.fade.gain.value < .12 || decks.b.fade.gain.value < .35) {
                                throw Error("Outgoing and incoming did not overlap in second half");
                            }
                            await until(() => !transition && decks.b.playing && !decks.a.playing);
                            setSaveOptions(false, false);
                            await generate(decks.a);
                            await verifyAnalysis(decks.a);
                            if (!document.getElementById("ai-bridge").checked) throw Error("AI checkbox was reset");
                            await smartTransition(true);
                            await until(() => transition !== null);
                            if (!transition.ai || !decks.a.playing || bridgeCalls !== 2) {
                                throw Error("Second AI bridge was not automatically generated");
                            }
                            const secondMix = transition;
                            const secondPlan = verifyAutoPlan(secondMix);
                            await until(() => context.currentTime >= secondMix.start + secondMix.duration * .5);
                            if (decks.a.fade.gain.value < .15 || decks.b.fade.gain.value < .15) {
                                throw Error("Second AI transition lost overlap");
                            }
                            document.body.dataset.audioProbe = JSON.stringify({
                                musicAnalysis, bridgePatterns, firstPlan, secondPlan,
                                firstMixSeconds: firstMix.duration,
                                secondMixSeconds: secondMix.duration,
                                bothDirectionsOverlapped: true
                            });
                        } else {
                            const playbackPosition = position(decks.a);
                            await smartTransition(true);
                            if (!transition || !decks.b.playing) throw Error("Smart transition did not start");
                            const autoPlan = verifyAutoPlan(transition, playbackPosition);
                            const priorProbe = document.body.dataset.audioProbe ? JSON.parse(document.body.dataset.audioProbe) : {};
                            document.body.dataset.audioProbe = JSON.stringify({...priorProbe, musicAnalysis, autoPlan});
                        }
                        if (testCache) {
                            const report = await fetch("/session-cache").then(r => r.json());
                            const expectedTracks = realModel ? 3 : 2;
                            const expectedBridges = realModel ? 2 : 0;
                            const expectedSaved = realModel ? 2 : 1;
                            if (report.tracks !== expectedTracks ||
                                report.transitions !== expectedBridges ||
                                report.saved_count !== expectedSaved) {
                                throw Error("Unexpected session cache counts: " + JSON.stringify(report));
                            }
                        }
                        document.body.dataset.smoke = "passed";
                    } catch (error) {
                        document.body.dataset.smoke = error.message;
                    }
                })();
            """)
            poll_smoke()

        def poll_smoke():
            page.runJavaScript(
                "JSON.stringify({title: document.title, result: document.body.dataset.smoke, audioProbe: document.body.dataset.audioProbe})",
                0, finish_script
            )

        def finish_script(status):
            global SMOKE_STATUS
            status = json.loads(status) if status else {}
            if status.get("result") in (None, "pending"):
                QTimer.singleShot(150, poll_smoke)
                return
            print("Desktop smoke:", status)
            SMOKE_STATUS = status
            screenshot = os.environ.get("PULSE_SMOKE_SCREENSHOT")
            if screenshot and not view.grab().save(screenshot):
                print("Could not save requested screenshot.")
            exit_status = 0 if status.get("title") and status.get("result") == "passed" else 1
            studio_screenshot = os.environ.get("PULSE_SMOKE_STUDIO_SCREENSHOT")
            if studio_screenshot and exit_status == 0:
                page.runJavaScript("document.getElementById('workspace-studio').click();")
                def save_studio():
                    if not view.grab().save(studio_screenshot):
                        print("Could not save requested Studio screenshot.")
                    qt.exit(exit_status)
                QTimer.singleShot(400, save_studio)
            else:
                qt.exit(exit_status)

        view.loadFinished.connect(finish_load)
        QTimer.singleShot(180000 if smoke_mode == "local" or smoke_v02 else 30000, lambda: qt.exit(2))
    view.load(QUrl(f"http://127.0.0.1:{port}"))
    view.show()
    exit_code = qt.exec()
    server.should_exit = True
    manager.close()
    if smoke_cache:
        print("Cache before closing:", cache.summary(), flush=True)
    try:
        cache.discard()
    except OSError as exc:
        print(f"Could not clear the temporary DJ session cache: {exc}", flush=True)
    worker.join(timeout=2)
    return exit_code


def main():
    import multiprocessing

    multiprocessing.freeze_support()
    smoke_test = "--smoke-test" in sys.argv
    error = None
    if FROZEN and (sys.stdout is None or sys.stderr is None):
        DATA_ROOT.mkdir(parents=True, exist_ok=True)
        stream = (DATA_ROOT / "desktop.log").open("a", encoding="utf-8", buffering=1)
        if sys.stdout is None:
            sys.stdout = stream
        if sys.stderr is None:
            sys.stderr = stream
    try:
        exit_code = launch(smoke_test)
    except Exception as exc:
        error = str(exc)
        traceback.print_exc()
        exit_code = 1
        manager = getattr(app.state, "local_backend", None)
        if manager is not None:
            manager.close()
        if FROZEN and not smoke_test:
            from PySide6.QtWidgets import QApplication, QMessageBox
            qt = QApplication.instance() or QApplication([])
            QMessageBox.critical(
                None, "PulseWeave",
                f"PulseWeave could not start.\n{error}\n\nLog: {DATA_ROOT / 'desktop.log'}",
            )
    if smoke_test and os.environ.get("PULSE_SMOKE_RESULT"):
        result = Path(os.environ["PULSE_SMOKE_RESULT"])
        result.parent.mkdir(parents=True, exist_ok=True)
        status = dict(SMOKE_STATUS or {})
        if not status:
            status["result"] = error or "Smoke test did not complete"
        status["exit_code"] = exit_code
        result.write_text(json.dumps(status, ensure_ascii=False), encoding="utf-8")
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
