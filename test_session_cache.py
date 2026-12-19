"""Regression tests for PULSE-owned audio cache lifecycle."""

import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from session_cache import SessionCache


class SessionCacheTests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory(dir=Path(__file__).resolve().parent)
        self.root = Path(self.temporary.name)
        self.cache = SessionCache(self.root / "cache", self.root / "saved")

    def tearDown(self):
        self.temporary.cleanup()

    def test_archive_completed_audio_and_ignore_late_job(self):
        cache = self.cache
        self.assertTrue(cache.job_started())
        audio = b"RIFF-test-audio"
        file = cache.record(
            audio, "audio/wav", kind="track", prompt="Test techno",
            bpm=128, name='Deck A / <Song> ?', metadata={"deck": "A", "token": "secret"},
            archive=True,
        )
        self.assertEqual(file.suffix, ".wav")
        self.assertNotIn("?", file.name)
        cache.record(b"bridge", "audio/mpeg", kind="transition", archive=True)
        cache.record(b"temporary", "audio/wav", kind="track")
        self.assertEqual(cache.summary()["pending"], 1)
        self.assertEqual(cache.summary()["tracks"], 2)
        self.assertEqual(cache.summary()["transitions"], 1)
        self.assertEqual(cache.summary()["saved_count"], 2)

        destination = Path(cache.summary()["saved_path"])
        self.assertEqual((destination / file.name).read_bytes(), audio)
        manifest = json.loads((destination / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["count"], 2)
        self.assertEqual(manifest["audio"][0]["metadata"], {"deck": "A"})
        self.assertNotIn("secret", json.dumps(manifest))
        self.assertTrue(cache.path.exists())
        cache.discard()
        self.assertFalse(cache.path.exists())
        self.assertEqual((destination / file.name).read_bytes(), audio)
        self.assertEqual(len(list(destination.glob("*.wav"))), 1)
        self.assertEqual(cache.summary()["state"], "discarded")
        self.assertFalse(cache.job_started())
        self.assertIsNone(cache.record(b"late", "audio/wav", kind="track"))
        cache.job_finished()
        self.assertEqual(cache.summary()["pending"], 0)

    def test_discard_only_current_session(self):
        other = SessionCache(self.cache.root, self.cache.saved_root)
        self.cache.record(b"first", "audio/wav", kind="track")
        other_file = other.record(b"second", "audio/wav", kind="track")
        self.assertNotEqual(other.path, self.cache.path)
        self.cache.discard()
        self.assertFalse(self.cache.path.exists())
        self.assertEqual(other_file.read_bytes(), b"second")
        self.assertEqual(self.cache.summary()["state"], "discarded")
        self.assertIsNone(self.cache.record(b"late", "audio/wav", kind="track"))

    def test_archive_failure_retains_cache_for_playback(self):
        with patch.object(self.cache, "_archive_audio", side_effect=OSError("test failure")):
            with self.assertRaises(OSError):
                self.cache.record(b"test", "audio/wav", kind="track", archive=True)
        self.assertEqual(len(list(self.cache.path.glob("*.wav"))), 1)
        self.assertEqual(self.cache.summary()["saved_count"], 0)
        self.assertEqual(self.cache.summary()["state"], "open")
        with self.assertRaises(ValueError):
            self.cache.record(b"test", "audio/wav", kind="track", archive=True,
                              destination=self.cache.path / "invalid")
        # A subsequent generation can still archive successfully.
        result = self.cache.record(b"new", "audio/wav", kind="track", archive=True)
        self.assertEqual(self.cache.summary()["saved_count"], 1)
        destination = Path(self.cache.summary()["saved_path"])
        self.assertEqual((destination / result.name).read_bytes(), b"new")

    def test_change_destination_and_preserve_both_archives(self):
        first = self.cache.record(b"1", "audio/wav", kind="track", archive=True)
        folder_a = Path(self.cache.summary()["saved_path"])
        alternate = self.root / "alternate"
        second = self.cache.record(b"2", "audio/wav", kind="transition",
                                   archive=True, destination=alternate)
        folder_b = Path(self.cache.summary()["saved_path"])
        self.assertEqual(folder_b.parent, alternate)
        self.assertEqual(self.cache.summary()["saved_count"], 2)
        self.cache.discard()
        self.assertEqual((folder_a / first.name).read_bytes(), b"1")
        self.assertEqual((folder_b / second.name).read_bytes(), b"2")

    def test_concurrent_writes_have_unique_names(self):
        with ThreadPoolExecutor(max_workers=4) as workers:
            files = list(workers.map(
                lambda i: self.cache.record(
                    str(i).encode(), "audio/wav", kind="track", name="same"
                ), range(8)
            ))
        self.assertEqual(len(set(files)), 8)
        manifest = json.loads((self.cache.path / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["count"], 8)
        self.assertEqual(self.cache.summary()["count"], 8)


if __name__ == "__main__":
    unittest.main()
