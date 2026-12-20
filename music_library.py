"""Persistent local audio library and chunked master-output recordings."""
from __future__ import annotations

import hashlib
import json
import math
import os
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

MAX_IMPORT_BYTES = 256 * 1024 * 1024
MAX_CHUNK_BYTES = 16 * 1024 * 1024
MAX_RECORDING_BYTES = 8 * 1024 * 1024 * 1024
FORMATS = {
    ".wav": "audio/wav", ".mp3": "audio/mpeg", ".flac": "audio/flac",
    ".ogg": "audio/ogg", ".opus": "audio/ogg", ".m4a": "audio/mp4",
    ".mp4": "audio/mp4", ".aac": "audio/aac", ".webm": "audio/webm",
    ".aiff": "audio/aiff", ".aif": "audio/aiff",
}
RECORDING_FORMATS = {"audio/webm": ".webm", "audio/ogg": ".ogg", "audio/mp4": ".m4a"}


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _identifier(prefix):
    return prefix + uuid.uuid4().hex


def _valid_identifier(value, prefix=None):
    prefixes = (prefix,) if prefix else ("g", "i", "r")
    return len(value) == 34 and value[0] in prefixes and value[1] == "-" and all(
        char in "0123456789abcdef" for char in value[2:]
    )


def _number(value, maximum):
    if isinstance(value, (float, int)) and math.isfinite(value) and 0 <= value <= maximum:
        return float(value)
    return None


def _text(value, limit=120):
    return value.strip()[:limit] if isinstance(value, str) else ""


def _safe_title(value):
    name = _text(value)
    invalid = '<>:"/\\|?*'
    return "".join("_" if char in invalid or ord(char) < 32 else char for char in name).strip(" .")[:100] or "PulseWeave audio"


def _atomic_json(path, data):
    temporary = path.with_name("." + uuid.uuid4().hex + ".tmp")
    try:
        with temporary.open("x", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _try_lock(path, timeout=0.0):
    """File-backed locks also guard simultaneous PulseWeave windows."""
    handle = path.open("a+b")
    try:
        if handle.tell() == 0:
            handle.write(b"\0")
            handle.flush()
        deadline = time.monotonic() + timeout
        while True:
            try:
                handle.seek(0)
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                return handle
            except OSError:
                if time.monotonic() >= deadline:
                    handle.close()
                    return None
                time.sleep(.025)
    except BaseException:
        handle.close()
        raise


def _unlock(handle):
    try:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    finally:
        handle.close()


def _valid_audio(path, ext):
    with path.open("rb") as stream:
        header = stream.read(32)
    if ext == ".wav":
        return header[:4] in (b"RIFF", b"RF64", b"RIFX") and header[8:12] == b"WAVE"
    if ext == ".flac":
        return header.startswith(b"fLaC")
    if ext in (".ogg", ".opus"):
        return header.startswith(b"OggS")
    if ext in (".mp3", ".aac"):
        return header.startswith(b"ID3") or (len(header) >= 2 and header[0] == 255 and header[1] & 224 == 224)
    if ext in (".mp4", ".m4a"):
        return header[4:8] == b"ftyp"
    if ext == ".webm":
        return header.startswith(b"\x1a\x45\xdf\xa3")
    if ext in (".aiff", ".aif"):
        return header.startswith(b"FORM") and header[8:12] in (b"AIFF", b"AIFC")
    return False


class MusicLibrary:
    """References existing generated archives and owns copies of imports/recordings."""

    def __init__(self, data_root):
        self.root = Path(data_root).resolve() / "library"
        self.saved_root = Path(data_root).resolve() / "saved-sessions"
        self.audio_root = self.root / "audio"
        self.recordings_root = self.root / "recordings"
        self.pending_root = self.root / ".pending"
        self.index_path = self.root / "index.json"
        self.lock_path = self.root / ".index.lock"
        self._lock = RLock()
        self._active = {}
        for directory in (self.audio_root, self.recordings_root, self.pending_root):
            directory.mkdir(parents=True, exist_ok=True)
            if directory.resolve() != directory:
                raise ValueError("Library directory cannot point outside user data.")

    @contextmanager
    def _index(self, write=False):
        with self._lock:
            handle = _try_lock(self.lock_path, 10)
            if handle is None:
                raise RuntimeError("Music library is busy in another window.")
            try:
                if self.index_path.exists():
                    data = json.loads(self.index_path.read_text(encoding="utf-8"))
                    if not isinstance(data.get("items"), dict) or not isinstance(data.get("overrides"), dict):
                        raise ValueError("Music library index is invalid.")
                else:
                    data = {"version": 1, "items": {}, "overrides": {}}
                yield data
                if write:
                    _atomic_json(self.index_path, data)
            finally:
                _unlock(handle)

    @staticmethod
    def _row(identifier, source, title, mime, size, created_at, **metadata):
        return {
            "id": identifier, "source": source, "title": _text(title) or "Untitled",
            "media_type": mime, "bytes": size, "created_at": _text(created_at, 60) or timestamp(),
            "bpm": _number(metadata.get("bpm"), 350), "key": _text(metadata.get("key")),
            "duration": _number(metadata.get("duration"), 604800), "genre": _text(metadata.get("genre")),
            "favorite": False, "incomplete": False,
        }

    def _generated(self):
        """Read saved-session manifests without following paths supplied by metadata."""
        records = {}
        if not self.saved_root.is_dir() or self.saved_root.resolve() != self.saved_root:
            return records
        for directory in self.saved_root.glob("session-*"):
            try:
                if not directory.is_dir() or directory.is_symlink() or directory.resolve().parent != self.saved_root:
                    continue
                manifest = directory / "manifest.json"
                if not manifest.is_file() or manifest.is_symlink() or manifest.stat().st_size > 8 * 1024 * 1024:
                    continue
                data = json.loads(manifest.read_text(encoding="utf-8"))
                for entry in data.get("audio", []):
                    if not isinstance(entry, dict):
                        continue
                    name = entry.get("file")
                    if not isinstance(name, str) or not name or "/" in name or "\\" in name or ":" in name:
                        continue
                    path = directory / name
                    if not path.is_file() or path.is_symlink() or path.resolve().parent != directory.resolve():
                        continue
                    mime = FORMATS.get(path.suffix.lower())
                    if mime is None and path.suffix.lower() == ".audio":
                        candidate = _text(entry.get("media_type"))
                        if candidate in FORMATS.values() and _valid_audio(path, next(s for s, m in FORMATS.items() if m == candidate)):
                            mime = candidate
                    if not mime:
                        continue
                    metadata = entry.get("metadata") if isinstance(entry.get("metadata"), dict) else {}
                    source = "transition" if entry.get("kind") == "transition" else "generated"
                    identifier = "g-" + uuid.uuid5(uuid.NAMESPACE_URL, f"{directory.name}/{name}").hex
                    row = self._row(
                        identifier, source, entry.get("title"), mime, path.stat().st_size, entry.get("created_at"),
                        bpm=entry.get("bpm"), key=metadata.get("key") or metadata.get("key_scale"),
                        duration=metadata.get("duration"), genre=metadata.get("genre"),
                    )
                    records[identifier] = (row, path)
            except (OSError, ValueError, TypeError, AttributeError):
                continue
        return records

    def _managed_path(self, entry):
        identifier = entry.get("id")
        extension = entry.get("extension")
        if not isinstance(identifier, str) or not _valid_identifier(identifier) or extension not in FORMATS:
            return None
        if identifier.startswith("i-"):
            directory = self.audio_root
        elif identifier.startswith("r-"):
            directory = self.recordings_root
        else:
            return None
        path = directory / (identifier + extension)
        if not path.is_file() or path.is_symlink() or path.resolve().parent != directory:
            return None
        return path

    def _entries(self, data):
        entries = self._generated()
        for identifier, entry in data["items"].items():
            if not isinstance(entry, dict) or not isinstance(identifier, str) or identifier != entry.get("id"):
                continue
            path = self._managed_path(entry)
            if not path:
                continue
            row = {key: value for key, value in entry.items() if key != "extension"}
            entries[identifier] = (row, path)
        for identifier, (row, path) in list(entries.items()):
            overlay = data["overrides"].get(identifier, {})
            if overlay.get("hidden"):
                entries.pop(identifier)
            else:
                entries[identifier] = ({**row, **overlay}, path)
        return entries

    def list(self):
        self.recover_recordings()
        with self._index() as data:
            rows = [item[0] for item in self._entries(data).values()]
        rows.sort(key=lambda row: (row.get("created_at", ""), row["id"]), reverse=True)
        return {"items": rows, "library_path": str(self.root), "recordings_path": str(self.recordings_root)}

    def lookup(self, identifier):
        if not _valid_identifier(identifier):
            raise FileNotFoundError("Library item not found.")
        with self._index() as data:
            result = self._entries(data).get(identifier)
        if result is None:
            raise FileNotFoundError("Library item not found.")
        return result

    def update(self, identifier, changes):
        safe = {}
        for name in ("title", "key", "genre"):
            if name in changes and changes[name] is not None:
                safe[name] = _text(changes[name])
        for name, maximum in (("bpm", 350), ("duration", 604800)):
            if name in changes and changes[name] is not None:
                safe[name] = _number(changes[name], maximum)
        if changes.get("favorite") is not None:
            safe["favorite"] = bool(changes["favorite"])
        with self._index(write=True) as data:
            existing = self._entries(data).get(identifier)
            if existing is None:
                raise FileNotFoundError("Library item not found.")
            overlay = data["overrides"].setdefault(identifier, {})
            overlay.update(safe)
            return {**existing[0], **safe}

    def remove(self, identifier):
        # Generated archives are only hidden, and imported originals are never touched.
        # Keep the index intact until an owned copy can actually be removed.
        with self._index(write=True) as data:
            existing = self._entries(data).get(identifier)
            if existing is None:
                raise FileNotFoundError("Library item not found.")
            row, path = existing
            if identifier.startswith("g-"):
                data["overrides"][identifier] = {"hidden": True}
            else:
                # A managed file might still be open in an external player on Windows.
                # Hiding it is non-destructive and permits a later manual cleanup.
                try:
                    path.unlink()
                except OSError:
                    data["overrides"][identifier] = {"hidden": True}
                    return {"removed": True, "file_removed": False}
                data["items"].pop(identifier, None)
                data["overrides"].pop(identifier, None)
            return {"removed": True, "file_removed": not identifier.startswith("g-")}

    def store_import(self, staged, filename):
        extension = Path(filename).suffix.lower()
        if extension not in FORMATS or not _valid_audio(staged, extension):
            raise ValueError("Unsupported or invalid audio file.")
        identifier = _identifier("i-")
        path = self.audio_root / (identifier + extension)
        row = self._row(identifier, "imported", Path(filename).stem, FORMATS[extension], staged.stat().st_size, timestamp())
        os.replace(staged, path)
        try:
            with self._index(write=True) as data:
                data["items"][identifier] = {**row, "extension": extension}
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        return row

    def _pending_paths(self, identifier):
        if not _valid_identifier(identifier, "r"):
            raise FileNotFoundError("Recording not found.")
        return tuple(self.pending_root / (identifier + ending) for ending in (".part", ".json", ".lock"))

    def start_recording(self, title, mime_type):
        mime = mime_type.lower().split(";", 1)[0].strip()
        if mime not in RECORDING_FORMATS:
            raise ValueError("This recording format is not supported.")
        identifier = _identifier("r-")
        part, state_path, lock_path = self._pending_paths(identifier)
        guard = _try_lock(lock_path)
        if guard is None:
            raise RuntimeError("Could not lock recording.")
        try:
            with part.open("xb"):
                pass
            state = {
                "id": identifier, "title": _text(title) or "Live mix", "media_type": mime,
                "extension": RECORDING_FORMATS[mime], "created_at": timestamp(),
                "next_index": 0, "bytes": 0, "duration": 0,
            }
            _atomic_json(state_path, state)
            with self._lock:
                self._active[identifier] = (state, guard, time.monotonic())
        except BaseException:
            _unlock(guard)
            part.unlink(missing_ok=True)
            state_path.unlink(missing_ok=True)
            lock_path.unlink(missing_ok=True)
            raise
        return {"id": identifier, "mime_type": mime, "next_index": 0}

    def append_recording(self, identifier, index, chunk):
        part, state_path, _ = self._pending_paths(identifier)
        if not chunk or len(chunk) > MAX_CHUNK_BYTES:
            raise ValueError("Invalid recording chunk.")
        with self._lock:
            if identifier not in self._active:
                raise FileNotFoundError("Recording not found.")
            state, guard, started = self._active[identifier]
            digest = hashlib.sha256(chunk).hexdigest()
            if index == state["next_index"] - 1 and digest == state.get("last_digest"):
                return {"next_index": state["next_index"], "bytes": state["bytes"]}
            if index != state["next_index"]:
                raise ValueError("Recording chunks arrived out of order.")
            size = state["bytes"] + len(chunk)
            if size > MAX_RECORDING_BYTES:
                raise ValueError("Recording has reached the storage limit.")
            updated = {**state, "next_index": index + 1, "bytes": size,
                       "duration": time.monotonic() - started, "last_digest": digest}
            with part.open("r+b") as stream:
                stream.truncate(state["bytes"])
                stream.seek(state["bytes"])
                stream.write(chunk)
                stream.flush()
                os.fsync(stream.fileno())
                try:
                    _atomic_json(state_path, updated)
                except BaseException:
                    stream.truncate(state["bytes"])
                    raise
            self._active[identifier] = (updated, guard, started)
            return {"next_index": updated["next_index"], "bytes": size}

    def _publish_recording(self, state, part, duration, incomplete):
        identifier = state["id"]
        extension = state["extension"]
        if extension not in RECORDING_FORMATS.values() or state["media_type"] != FORMATS[extension]:
            # audio/ogg, audio/webm, audio/mp4 are the only recorder data types.
            raise ValueError("Invalid recording format.")
        destination = self.recordings_root / (identifier + extension)
        if part.exists():
            if not state.get("bytes") or not _valid_audio(part, extension):
                raise ValueError("Recording contains no playable audio.")
            with part.open("r+b") as stream:
                stream.truncate(state["bytes"])
            os.replace(part, destination)
        if not destination.is_file() or not _valid_audio(destination, extension):
            raise ValueError("Recording contains no playable audio.")
        row = self._row(identifier, "recording", state["title"], state["media_type"],
                        destination.stat().st_size, state["created_at"], duration=duration)
        row["incomplete"] = bool(incomplete)
        try:
            with self._index(write=True) as data:
                existing = data["items"].get(identifier)
                if existing:
                    return {key: val for key, val in existing.items() if key != "extension"}
                data["items"][identifier] = {**row, "extension": extension}
        except BaseException:
            os.replace(destination, part)
            raise
        return row

    def finish_recording(self, identifier, duration=None, incomplete=False):
        part, state_path, lock_path = self._pending_paths(identifier)
        with self._lock:
            if identifier not in self._active:
                row, _ = self.lookup(identifier)
                if row["source"] != "recording":
                    raise FileNotFoundError("Recording not found.")
                return row
            state, guard, _ = self._active[identifier]
            row = self._publish_recording(state, part, _number(duration, 604800) or state["duration"], incomplete)
            self._active.pop(identifier)
            _unlock(guard)
            state_path.unlink(missing_ok=True)
            lock_path.unlink(missing_ok=True)
            return row

    def abort_recording(self, identifier):
        part, state_path, lock_path = self._pending_paths(identifier)
        with self._lock:
            if identifier not in self._active:
                return {"cancelled": False}
            _, guard, _ = self._active.pop(identifier)
            part.unlink(missing_ok=True)
            state_path.unlink(missing_ok=True)
            _unlock(guard)
            lock_path.unlink(missing_ok=True)
        return {"cancelled": True}

    def recover_recordings(self):
        """Recover only unowned files. A still-running second app holds its own lock."""
        with self._lock:
            for state_path in self.pending_root.glob("r-*.json"):
                identifier = state_path.stem
                if not _valid_identifier(identifier, "r") or identifier in self._active:
                    continue
                part, _, lock_path = self._pending_paths(identifier)
                guard = _try_lock(lock_path)
                if guard is None:
                    continue
                recovered = False
                try:
                    if not state_path.is_file():
                        continue
                    state = json.loads(state_path.read_text(encoding="utf-8"))
                    if state.get("id") != identifier:
                        continue
                    if not state.get("bytes"):
                        part.unlink(missing_ok=True)
                    else:
                        self._publish_recording(state, part, state.get("duration"), True)
                    state_path.unlink(missing_ok=True)
                    recovered = True
                except (OSError, ValueError, KeyError, TypeError):
                    # Keep unrecognized or unavailable files for manual recovery.
                    pass
                finally:
                    _unlock(guard)
                    if recovered:
                        lock_path.unlink(missing_ok=True)

    def close(self):
        with self._lock:
            for identifier, (state, _, _) in list(self._active.items()):
                try:
                    if state["bytes"]:
                        self.finish_recording(identifier, incomplete=True)
                    else:
                        self.abort_recording(identifier)
                except (OSError, ValueError, RuntimeError):
                    # If finalization fails, unlock and leave the partial files to recover later.
                    active = self._active.pop(identifier, None)
                    if active:
                        _unlock(active[1])


class EditItem(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    genre: str | None = Field(default=None, max_length=120)
    key: str | None = Field(default=None, max_length=120)
    bpm: float | None = Field(default=None, ge=0, le=350)
    duration: float | None = Field(default=None, ge=0, le=604800)
    favorite: bool | None = None


class StartRecording(BaseModel):
    title: str = Field(default="Live mix", max_length=120)
    mime_type: str = Field(max_length=80)


class FinishRecording(BaseModel):
    duration: float | None = Field(default=None, ge=0, le=604800)
    incomplete: bool = False


def create_library_router(data_root):
    library = MusicLibrary(data_root)
    router = APIRouter(prefix="/library")
    router.add_event_handler("shutdown", library.close)

    def authorize(request):
        # A custom header prevents an arbitrary website from sending simple cross-origin writes.
        if request.headers.get("X-Pulse-Library") != "1":
            raise HTTPException(403, "Library writes must originate in the PulseWeave interface.")

    def result(action, *args):
        try:
            return action(*args)
        except FileNotFoundError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except (OSError, RuntimeError) as exc:
            raise HTTPException(500, "Could not access local music library.") from exc

    @router.get("")
    def list_items():
        return result(library.list)

    @router.get("/audio/{identifier}")
    def get_audio(identifier: str, download: bool = False):
        row, path = result(library.lookup, identifier)
        return FileResponse(path, media_type=row["media_type"],
                            filename=_safe_title(row["title"]) + path.suffix,
                            content_disposition_type="attachment" if download else "inline")

    @router.post("/import")
    async def import_audio(request: Request, filename: str = Query(max_length=200)):
        authorize(request)
        if Path(filename).suffix.lower() not in FORMATS or "/" in filename or "\\" in filename:
            raise HTTPException(400, "Unsupported audio filename.")
        staging = library.audio_root / ("." + uuid.uuid4().hex + ".tmp")
        size = 0
        try:
            with staging.open("xb") as stream:
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > MAX_IMPORT_BYTES:
                        raise HTTPException(413, "Audio file exceeds 256 MB.")
                    stream.write(chunk)
            return result(library.store_import, staging, filename)
        finally:
            staging.unlink(missing_ok=True)

    @router.patch("/item/{identifier}")
    def edit_item(identifier: str, request: Request, changes: EditItem):
        authorize(request)
        return result(library.update, identifier, changes.model_dump(exclude_unset=True))

    @router.delete("/item/{identifier}")
    def delete_item(identifier: str, request: Request):
        authorize(request)
        return result(library.remove, identifier)

    @router.post("/recordings/start")
    def start_recording(request: Request, data: StartRecording):
        authorize(request)
        return result(library.start_recording, data.title, data.mime_type)

    @router.put("/recordings/{identifier}/chunk")
    async def append_chunk(identifier: str, request: Request, index: int = Query(ge=0)):
        authorize(request)
        chunk = bytearray()
        async for section in request.stream():
            if len(chunk) + len(section) > MAX_CHUNK_BYTES:
                raise HTTPException(413, "Recording chunk exceeds 16 MB.")
            chunk.extend(section)
        return result(library.append_recording, identifier, index, chunk)

    @router.post("/recordings/{identifier}/finish")
    def finish_recording(identifier: str, request: Request, data: FinishRecording):
        authorize(request)
        return result(library.finish_recording, identifier, data.duration, data.incomplete)

    @router.delete("/recordings/{identifier}")
    def abort_recording(identifier: str, request: Request):
        authorize(request)
        return result(library.abort_recording, identifier)

    return router
