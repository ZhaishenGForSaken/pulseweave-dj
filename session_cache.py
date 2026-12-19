"""Local, per-launch audio cache managed by PULSE."""

from __future__ import annotations

import json
import os
import re
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path


PROJECT_ROOT = Path(__file__).resolve().parent
DEFAULT_CACHE_ROOT = PROJECT_ROOT / ".session-cache"
DEFAULT_SAVED_ROOT = PROJECT_ROOT / "saved-sessions"

# Explicitly allow only descriptive metadata. Backend credentials and audio
# context must never end up in the session manifest.
SAFE_METADATA = {
    "name", "title", "deck", "key", "key_scale", "keyscale",
    "model", "mode", "duration", "sample_rate",
    "source", "target", "source_deck", "target_deck",
    "source_title", "target_title",
}

AUDIO_EXTENSIONS = {
    "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/wave": ".wav",
    "audio/mpeg": ".mp3", "audio/mp3": ".mp3", "audio/flac": ".flac",
    "audio/x-flac": ".flac", "audio/ogg": ".ogg", "audio/opus": ".opus",
    "audio/aac": ".aac", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a",
    "audio/webm": ".webm", "audio/aiff": ".aiff", "audio/x-aiff": ".aiff",
}


def _timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _filename_label(value):
    label = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(value))
    return re.sub(r"\s+", " ", label).strip(" ._")[:50].strip(" .") or "audio"


def _atomic_write(path, content):
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("xb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _remove_owned_directory(path, parent):
    """Remove only an immediate, real child of the root we created it in."""
    path = Path(path)
    parent = Path(parent).resolve()
    if path.is_symlink() or path.resolve().parent != parent:
        raise ValueError("Refusing to remove a directory outside its intended root.")
    if path.exists():
        shutil.rmtree(path)


class SessionCache:
    """A cache sealed on discard; archived audio persists independently."""

    def __init__(self, root=DEFAULT_CACHE_ROOT, saved_root=DEFAULT_SAVED_ROOT):
        self.root = Path(root).resolve()
        self.saved_root = Path(saved_root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)

        self.session = (
            "session-" + datetime.now().strftime("%Y%m%d-%H%M%S")
            + "-" + uuid.uuid4().hex[:10]
        )
        self.path = self.root / self.session
        self.path.mkdir()
        self._lock = threading.RLock()
        self._created_at = _timestamp()
        self._entries = []
        self._archives = {}
        self._pending = 0
        self._state = "open"
        self._saved_path = None
        self._write_manifest(self.path)

    def _manifest(self, entries, *, saved_at=None):
        result = {
            "version": 1,
            "session": self.session,
            "created_at": self._created_at,
            "count": len(entries),
            "tracks": sum(entry["kind"] == "track" for entry in entries),
            "transitions": sum(entry["kind"] == "transition" for entry in entries),
            "audio": entries,
        }
        if saved_at:
            result["saved_at"] = saved_at
        return result

    def _write_manifest(self, directory, *, entries=None, saved_at=None):
        content = json.dumps(
            self._manifest(self._entries if entries is None else entries, saved_at=saved_at),
            ensure_ascii=False, indent=2
        ).encode("utf-8")
        _atomic_write(directory / "manifest.json", content)

    def job_started(self):
        with self._lock:
            if self._state != "open":
                return False
            self._pending += 1
            return True

    def job_finished(self):
        with self._lock:
            self._pending = max(0, self._pending - 1)

    def record(self, audio, media_type, *, kind, prompt="", bpm=None,
               metadata=None, name="", archive=False, destination=None):
        """Cache a completed track and archive it immediately when enabled."""
        if kind not in {"track", "transition"}:
            raise ValueError("Unknown audio cache kind.")
        if not audio:
            raise ValueError("Cannot cache empty audio.")
        media_type = media_type.lower().split(";", 1)[0].strip()
        details = {
            key: value for key, value in (metadata or {}).items()
            if key in SAFE_METADATA and isinstance(value, (str, int, float, bool))
        }
        prompt_title = prompt.strip().splitlines()[0] if prompt.strip() else ""
        title = str(name or details.get("title") or details.get("name")
                    or prompt_title or kind)
        with self._lock:
            if self._state != "open":
                return None
            sequence = len(self._entries) + 1
            filename = (
                f"{sequence:04d}-{kind}-{_filename_label(title)}"
                + AUDIO_EXTENSIONS.get(media_type, ".audio")
            )
            path = self.path / filename
            entry = {
                "file": filename, "kind": kind, "title": title,
                "created_at": _timestamp(), "prompt": prompt, "bpm": bpm,
                "media_type": media_type, "bytes": len(audio),
                "metadata": details,
            }
            _atomic_write(path, audio)
            self._entries.append(entry)
            try:
                self._write_manifest(self.path)
            except Exception:
                self._entries.pop()
                path.unlink(missing_ok=True)
                raise
            if archive:
                self._archive_audio(audio, entry, destination)
            return path

    def _archive_audio(self, audio, entry, destination):
        parent = Path(destination or self.saved_root).resolve()
        if parent == self.root or self.root in parent.parents:
            raise ValueError("Select a saved-session folder outside the cache.")
        parent.mkdir(parents=True, exist_ok=True)
        first = parent not in self._archives
        if first:
            directory = parent / self.session
            if directory.exists():
                directory = parent / (self.session + "-" + uuid.uuid4().hex[:8])
            directory.mkdir()
            entries = []
        else:
            directory, entries = self._archives[parent]

        path = directory / entry["file"]
        if path.exists():
            raise FileExistsError(path)
        try:
            _atomic_write(path, audio)
            self._write_manifest(
                directory, entries=[*entries, entry], saved_at=_timestamp()
            )
        except Exception:
            path.unlink(missing_ok=True)
            if first:
                _remove_owned_directory(directory, parent)
            raise

        entries.append(entry)
        self._archives[parent] = directory, entries
        self._saved_path = directory

    def summary(self):
        with self._lock:
            archived = [entry for _, entries in self._archives.values()
                        for entry in entries]
            return {
                "session": self.session, "path": str(self.path),
                "state": self._state, "count": len(self._entries),
                "tracks": sum(entry["kind"] == "track" for entry in self._entries),
                "transitions": sum(entry["kind"] == "transition" for entry in self._entries),
                "bytes": sum(entry["bytes"] for entry in self._entries),
                "pending": self._pending,
                "saved_count": len(archived),
                "saved_tracks": sum(entry["kind"] == "track" for entry in archived),
                "saved_transitions": sum(entry["kind"] == "transition" for entry in archived),
                "saved_path": str(self._saved_path) if self._saved_path else "",
                "saved_root": str(self.saved_root),
            }

    def discard(self):
        """Remove only this launch's temporary files, never model outputs."""
        with self._lock:
            if self._state == "discarded":
                return
            _remove_owned_directory(self.path, self.root)
            self._state = "discarded"
