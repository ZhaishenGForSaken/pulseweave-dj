"""Optional, self-managed Windows ACE-Step runtime for PulseWeave."""
from __future__ import annotations

import ctypes
import hashlib
import os
import platform
import re
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from collections import deque
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

import requests


LOCAL_URL = "http://127.0.0.1:8001"
ACE_COMMIT = "2e59c9d00d62c86ddb3d3b779203a20663f001f7"
ACE_ARCHIVE = f"https://codeload.github.com/ACE-Music/ACE-Step-1.5/zip/{ACE_COMMIT}"
UV_VERSION = "0.11.18"
UV_ARCHIVE = (
    f"https://releases.astral.sh/github/uv/releases/download/{UV_VERSION}/"
    "uv-x86_64-pc-windows-msvc.zip"
)
UV_SHA256 = "bf8e0021336b7c77bd80a078b612125f385b08f541437edaea8c8ca9e574db0d"
BUSY_STATES = {"checking", "downloading", "installing", "verifying", "loading", "stopping"}


class _Cancelled(Exception):
    pass


def _redacted(message: str) -> str:
    # Keep progress readable while avoiding proxy/index credentials and tokens.
    message = re.sub(r"(https?://)[^/\s@]+@", r"\1[redacted]@", str(message), flags=re.I)
    message = re.sub(
        r"(?i)(authorization:\s*(?:bearer|basic)\s+|(?:token|password|api[_-]?key|signature)[=:]\s*)[^\s&]+",
        r"\1[redacted]",
        message,
    )
    message = re.sub(r"\b(?:hf_|gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}", "[redacted]", message)
    return message.strip()[:700]


def _extract_zip(archive: Path, destination: Path, check_cancel) -> None:
    """Extract ordinary files only; never follow links or archive paths outside staging."""
    root = destination.resolve()
    with zipfile.ZipFile(archive) as bundle:
        if sum(member.file_size for member in bundle.infolist()) > 2 * 1024**3:
            raise RuntimeError("安装源码压缩包异常大")
        for member in bundle.infolist():
            check_cancel()
            relative = PurePosixPath(member.filename)
            if (
                relative.is_absolute()
                or ".." in relative.parts
                or "\\" in member.filename
                or ":" in member.filename
                or stat.S_ISLNK(member.external_attr >> 16)
            ):
                raise RuntimeError("安装压缩包包含不安全的路径")
            target = (root / Path(*relative.parts)).resolve()
            if target != root and root not in target.parents:
                raise RuntimeError("安装压缩包尝试写入目标目录之外")
            if member.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(member) as source, target.open("xb") as output:
                while chunk := source.read(1024 * 1024):
                    check_cancel()
                    output.write(chunk)


@contextmanager
def _install_lock(root: Path):
    """Prevent another desktop instance from modifying the same managed runtime."""
    root.mkdir(parents=True, exist_ok=True)
    with (root / ".install.lock").open("a+b") as handle:
        handle.seek(0, os.SEEK_END)
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)
        if os.name == "nt":
            import msvcrt

            try:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                raise RuntimeError("另一个 PulseWeave 窗口正在管理本地模型，请在该窗口操作") from exc
            try:
                yield
            finally:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                raise RuntimeError("另一个 PulseWeave 窗口正在管理本地模型，请在该窗口操作") from exc
            try:
                yield
            finally:
                fcntl.flock(handle, fcntl.LOCK_UN)


class LocalBackendManager:
    """Install and supervise one explicitly started, loopback-only ACE-Step service."""

    def __init__(self, data_root: Path):
        self.root = Path(data_root).resolve() / "managed-model"
        self.source = self.root / f"ACE-Step-{ACE_COMMIT}"
        self.uv = self.root / f"uv-{UV_VERSION}.exe"
        self._lock = threading.RLock()
        self._spawn_lock = threading.Lock()
        self._cancel = threading.Event()
        self._thread: threading.Thread | None = None
        self._process: subprocess.Popen | None = None
        self._state = "stopped"
        self._message = "本地模型未运行"
        self._logs: deque[str] = deque(maxlen=60)
        self._last_health = 0.0
        self._closed = False
        self._external_ready = False

    def _set(self, state: str, message: str) -> None:
        with self._lock:
            self._state, self._message = state, _redacted(message)

    def _log(self, message: str) -> None:
        line = _redacted(message)
        if line:
            with self._lock:
                self._logs.append(line)

    def _installed(self) -> bool:
        return (self.source / ".venv" / "Scripts" / "python.exe").is_file()

    def _snapshot(self) -> dict:
        with self._lock:
            return {
                "state": self._state,
                "message": self._message,
                "logs": list(self._logs),
                "ready": self._state == "ready" or (self._state == "external" and self._external_ready),
                "external": self._state == "external",
                "busy": self._state in BUSY_STATES,
                "installed": self._installed(),
                "url": LOCAL_URL,
            }

    @staticmethod
    def _probe() -> dict | None:
        try:
            with requests.Session() as session:
                session.trust_env = False
                response = session.get(f"{LOCAL_URL}/health", timeout=1, allow_redirects=False)
                if response.status_code != 200:
                    return None
                data = response.json()
                payload = data.get("data", data) if isinstance(data, dict) else {}
                if isinstance(payload, dict) and payload.get("service") == "ACE-Step API" and payload.get("status") == "ok":
                    return payload
        except (requests.RequestException, ValueError):
            pass
        return None

    @staticmethod
    def _port_used() -> bool:
        try:
            with socket.create_connection(("127.0.0.1", 8001), timeout=0.5):
                return True
        except OSError:
            return False

    def _mark_external(self, health: dict) -> None:
        with self._lock:
            self._external_ready = health.get("models_initialized") is True
            message = (
                "已连接正在独立运行的 ACE-Step 服务，无需安装"
                if self._external_ready
                else "已连接外部 ACE-Step 服务，首次生成时可能需要加载模型权重"
            )
            self._set("external", message)

    def status(self) -> dict:
        with self._lock:
            if self._thread and self._thread.is_alive() or self._closed:
                return self._snapshot()
            if time.monotonic() - self._last_health < 2:
                return self._snapshot()
            self._last_health = time.monotonic()
        external = self._probe()
        with self._lock:
            if self._thread and self._thread.is_alive() or self._closed:
                return self._snapshot()
            if external:
                self._mark_external(external)
            elif self._state in {"ready", "external"}:
                self._set("stopped", "本地模型已停止")
            return self._snapshot()

    def start(self) -> dict:
        with self._lock:
            if self._closed or (self._thread and self._thread.is_alive()):
                return self._snapshot()
            self._cancel = threading.Event()
            self._logs.clear()
            self._set("checking", "正在检查本机 ACE-Step 服务与运行环境…")
            self._thread = threading.Thread(
                target=self._worker,
                name="pulseweave-local-model",
                daemon=True,
            )
            self._thread.start()
            return self._snapshot()

    def stop(self) -> dict:
        with self._lock:
            if not self._thread or not self._thread.is_alive():
                return self._snapshot()
            self._cancel.set()
            self._set("stopping", "正在停止由 PulseWeave 启动的本地模型…")
            return self._snapshot()

    def close(self) -> None:
        with self._lock:
            self._closed = True
            thread = self._thread
        self.stop()
        if thread and thread.is_alive():
            thread.join(timeout=4)
        with self._lock:
            process = self._process
        if process is not None:
            self._terminate(process)

    def _check_cancel(self) -> None:
        if self._cancel.is_set():
            raise _Cancelled()

    def _download(
        self, url: str, destination: Path, label: str, expected_hash: str | None = None
    ) -> None:
        self._set("downloading", f"正在下载 {label}…")
        digest = hashlib.sha256()
        downloaded = 0
        next_update = 0
        with requests.get(url, stream=True, timeout=(15, 30)) as response:
            response.raise_for_status()
            total = int(response.headers.get("Content-Length") or 0)
            if total > 1024**3:
                raise RuntimeError("安装文件异常大")
            with destination.open("xb") as output:
                for chunk in response.iter_content(1024 * 1024):
                    self._check_cancel()
                    if not chunk:
                        continue
                    output.write(chunk)
                    digest.update(chunk)
                    downloaded += len(chunk)
                    if downloaded > 1024**3:
                        raise RuntimeError("安装文件异常大")
                    if downloaded >= next_update:
                        mb = downloaded / 1024**2
                        progress = f"{mb:.1f} / {total / 1024**2:.1f} MB" if total else f"{mb:.1f} MB"
                        self._set("downloading", f"正在下载 {label} · {progress}")
                        next_update = downloaded + 2 * 1024**2
        if expected_hash and digest.hexdigest() != expected_hash:
            raise RuntimeError(f"{label} 下载文件的 SHA256 校验失败")

    def _ensure_uv(self) -> None:
        if self.uv.is_file():
            return
        with tempfile.TemporaryDirectory(dir=self.root, prefix="uv-download-") as staged:
            stage = Path(staged)
            archive = stage / "uv.zip"
            self._download(UV_ARCHIVE, archive, "uv 运行环境管理器", UV_SHA256)
            unpacked = stage / "unpacked"
            unpacked.mkdir()
            _extract_zip(archive, unpacked, self._check_cancel)
            binaries = list(unpacked.rglob("uv.exe"))
            if len(binaries) != 1:
                raise RuntimeError("uv 官方压缩包中未找到预期的 Windows 程序")
            self._check_cancel()
            binaries[0].replace(self.uv)

    def _ensure_source(self) -> None:
        if self.source.is_dir():
            marker = self.source / ".pulseweave-commit"
            if (
                marker.is_file()
                and marker.read_text(encoding="utf-8").strip() == ACE_COMMIT
                and (self.source / "pyproject.toml").is_file()
                and (self.source / "uv.lock").is_file()
            ):
                return
            raise RuntimeError("本地 ACE-Step 安装目录不完整，请移动该目录后重试")
        with tempfile.TemporaryDirectory(dir=self.root, prefix="ace-download-") as staged:
            stage = Path(staged)
            archive = stage / "ace.zip"
            self._download(ACE_ARCHIVE, archive, "ACE-Step 固定版本源码")
            unpacked = stage / "unpacked"
            unpacked.mkdir()
            _extract_zip(archive, unpacked, self._check_cancel)
            project = unpacked / f"ACE-Step-1.5-{ACE_COMMIT}"
            if not (project / "pyproject.toml").is_file() or not (project / "uv.lock").is_file():
                raise RuntimeError("ACE-Step 压缩包中缺少固定版本运行环境定义")
            (project / ".pulseweave-commit").write_text(ACE_COMMIT, encoding="utf-8")
            self._check_cancel()
            project.replace(self.source)

    def _environment(self) -> dict[str, str]:
        environment = dict(os.environ)
        inherited_python_roots = [
            Path(environment[name]).resolve()
            for name in ("CONDA_PREFIX", "VIRTUAL_ENV")
            if environment.get(name)
        ]
        if getattr(sys, "frozen", False):
            inherited_python_roots.append(Path(sys._MEIPASS).resolve())
        unwanted = {
            "PYTHONHOME", "PYTHONPATH", "VIRTUAL_ENV", "CONDA_PREFIX",
            "CONDA_DEFAULT_ENV", "QT_PLUGIN_PATH", "QT_QPA_PLATFORM_PLUGIN_PATH",
            "PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL", "HF_TOKEN",
            "HUGGING_FACE_HUB_TOKEN", "MODELSCOPE_API_TOKEN",
        }
        for name in list(environment):
            if name.upper() in unwanted or name.upper().startswith(("_PYI_", "ACESTEP_", "UV_")):
                environment.pop(name, None)
        entries = []
        for entry in environment.get("PATH", "").split(os.pathsep):
            if entry:
                path = Path(entry).resolve()
                if not any(root == path or root in path.parents for root in inherited_python_roots):
                    entries.append(entry)
        environment["PATH"] = os.pathsep.join(entries)
        environment.update({
            "PYTHONNOUSERSITE": "1",
            "PYTHONUNBUFFERED": "1",
            "UV_CACHE_DIR": str(self.root / "uv-cache"),
            "UV_PYTHON_INSTALL_DIR": str(self.root / "python"),
            "UV_PYTHON_BIN_DIR": str(self.root / "python-bin"),
            "UV_PYTHON_CACHE_DIR": str(self.root / "python-cache"),
            "UV_PYTHON_INSTALL_BIN": "0",
            "UV_PYTHON_NO_REGISTRY": "1",
            "UV_NO_MODIFY_PATH": "1",
            "UV_NO_SYSTEM_CONFIG": "1",
            "UV_MANAGED_PYTHON": "1",
            "UV_PYTHON_DOWNLOADS": "automatic",
            "UV_NO_PROGRESS": "1",
            "HF_HOME": str(self.root / "huggingface"),
            "MODELSCOPE_CACHE": str(self.root / "modelscope"),
            "ACESTEP_API_HOST": "127.0.0.1",
            "ACESTEP_API_PORT": "8001",
            "ACESTEP_CONFIG_PATH": "acestep-v15-turbo",
            "ACESTEP_DEVICE": "cuda",
            "ACESTEP_INIT_LLM": "false",
            "ACESTEP_LM_BACKEND": "pt",
            "ACESTEP_USE_FLASH_ATTENTION": "false",
            "ACESTEP_OFFLOAD_TO_CPU": "true",
            "ACESTEP_QUEUE_WORKERS": "1",
            "ACESTEP_NO_INIT": "false",
        })
        return environment

    def _spawn(self, arguments: list[str]) -> subprocess.Popen:
        self._check_cancel()
        kwargs = {
            "cwd": str(self.source), "env": self._environment(),
            "stdout": subprocess.PIPE, "stderr": subprocess.STDOUT,
            "stdin": subprocess.DEVNULL, "text": True,
            "encoding": "utf-8", "errors": "replace", "bufsize": 1,
        }
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        with self._spawn_lock:
            # PyInstaller's DLL search directory must not leak into external uv/Python.
            reset = os.name == "nt" and getattr(sys, "frozen", False)
            if reset:
                ctypes.windll.kernel32.SetDllDirectoryW(None)
            try:
                process = subprocess.Popen(arguments, **kwargs)
            finally:
                if reset:
                    ctypes.windll.kernel32.SetDllDirectoryW(str(sys._MEIPASS))
        with self._lock:
            self._process = process
        threading.Thread(target=self._read_logs, args=(process,), daemon=True).start()
        return process

    def _read_logs(self, process: subprocess.Popen) -> None:
        if process.stdout is None:
            return
        with process.stdout:
            for line in process.stdout:
                self._log(line)

    @staticmethod
    def _terminate(process: subprocess.Popen) -> None:
        if process.poll() is not None:
            return
        if os.name == "nt":
            # Kill this exact still-running owned process and its Python subprocess.
            taskkill = Path(os.environ.get("SystemRoot", "C:/Windows")) / "System32" / "taskkill.exe"
            try:
                subprocess.run(
                    [str(taskkill), "/PID", str(process.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                    check=False, timeout=5,
                )
            except (OSError, subprocess.TimeoutExpired):
                pass
        if process.poll() is None:
            process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()

    def _wait_command(self, arguments: list[str], failure_message: str) -> None:
        process = self._spawn(arguments)
        try:
            while process.poll() is None:
                if self._cancel.wait(0.25):
                    raise _Cancelled()
            self._check_cancel()
            if process.returncode != 0:
                raise RuntimeError(f"{failure_message}（退出代码 {process.returncode}）")
        finally:
            self._terminate(process)
            with self._lock:
                if self._process is process:
                    self._process = None

    def _check_platform(self) -> None:
        if os.name != "nt" or platform.machine().lower() not in {"amd64", "x86_64"}:
            raise RuntimeError("当前自动安装的本地模型支持 Windows x64，请选择 API 或外部 ACE-Step 服务")
        try:
            driver = ctypes.WinDLL("nvcuda.dll")
            if driver.cuInit(0) != 0:
                raise OSError("CUDA unavailable")
        except (OSError, AttributeError) as exc:
            raise RuntimeError("未检测到可用的 NVIDIA CUDA 显卡与驱动，请更新 NVIDIA 驱动或选择 API") from exc

    def _run_service(self) -> None:
        self._set("loading", "正在下载或加载 ACE-Step 模型权重，首次启动需要较长时间…")
        process = self._spawn([
            str(self.uv), "run", "--no-sync", "--managed-python", "--python", "3.11",
            "acestep-api", "--host", "127.0.0.1", "--port", "8001",
        ])
        try:
            ready = False
            while process.poll() is None:
                self._check_cancel()
                if not ready:
                    health = self._probe()
                    if health and health.get("models_initialized") is True:
                        ready = True
                        self._set("ready", "本地 ACE-Step 模型已就绪，可以生成音乐")
                if self._cancel.wait(1.25):
                    raise _Cancelled()
            raise RuntimeError(f"ACE-Step 服务已退出（退出代码 {process.returncode}），请查看日志并重试")
        finally:
            self._terminate(process)
            with self._lock:
                if self._process is process:
                    self._process = None

    def _worker(self) -> None:
        try:
            self._check_cancel()
            health = self._probe()
            if health:
                self._mark_external(health)
                return
            if self._port_used():
                raise RuntimeError("8001 端口已被其他程序占用，请关闭占用程序后重试")
            self._check_platform()
            with _install_lock(self.root):
                self._check_cancel()
                health = self._probe()
                if health:
                    self._mark_external(health)
                    return
                self._ensure_uv()
                self._ensure_source()
                self._set("installing", "正在自动安装独立 Python 和 CUDA 依赖，首次需要下载多个 GB…")
                self._wait_command(
                    [str(self.uv), "sync", "--locked", "--managed-python", "--python", "3.11"],
                    "独立 Python 环境安装失败，请检查网络和磁盘空间",
                )
                self._set("verifying", "正在验证 CUDA 运行环境…")
                self._wait_command(
                    [
                        str(self.uv), "run", "--no-sync", "--managed-python", "--python", "3.11",
                        "python", "-c", "import torch; assert torch.cuda.is_available(), 'CUDA unavailable'; "
                        "print(torch.cuda.get_device_name(0))",
                    ],
                    "CUDA 初始化失败，请更新 NVIDIA 驱动或使用 API",
                )
                health = self._probe()
                if health:
                    self._mark_external(health)
                    return
                if self._port_used():
                    raise RuntimeError("8001 端口已被其他程序占用，请关闭占用程序后重试")
                self._run_service()
        except _Cancelled:
            self._set("stopped", "本地模型已停止，已下载的安装文件会保留")
        except Exception as exc:
            self._log(str(exc))
            if self._cancel.is_set():
                self._set("stopped", "本地模型已停止，已下载的安装文件会保留")
            else:
                self._set("error", f"本地模型启动失败：{exc}")
