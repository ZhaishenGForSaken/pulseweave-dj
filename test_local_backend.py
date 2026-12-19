import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from local_backend import LocalBackendManager, _extract_zip, _redacted


class LocalBackendTests(unittest.TestCase):
    def test_existing_service_is_not_managed(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = LocalBackendManager(Path(directory))
            with (
                patch.object(manager, "_probe", return_value={"models_initialized": False}),
                patch.object(manager, "_ensure_uv") as install,
                patch.object(manager, "_terminate") as terminate,
            ):
                status = manager.status()
                self.assertTrue(status["external"])
                self.assertFalse(status["ready"])
                manager.start()
                manager._thread.join(timeout=2)
                manager.stop()
                manager.close()
                install.assert_not_called()
                terminate.assert_not_called()
                self.assertFalse(manager.root.exists())

    def test_conflicting_service_blocks_install(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = LocalBackendManager(Path(directory))
            with (
                patch.object(manager, "_probe", return_value=None),
                patch.object(manager, "_port_used", return_value=True),
                patch.object(manager, "_ensure_uv") as install,
            ):
                manager.start()
                manager._thread.join(timeout=2)
                status = manager.status()
                self.assertEqual(status["state"], "error")
                self.assertIn("8001", status["message"])
                install.assert_not_called()

    def test_extract_valid_and_reject_traversal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = root / "test.zip"
            destination = root / "extracted"
            destination.mkdir()
            with zipfile.ZipFile(archive, "w") as bundle:
                bundle.writestr("package/uv.exe", b"sample")
            _extract_zip(archive, destination, lambda: None)
            self.assertEqual((destination / "package" / "uv.exe").read_bytes(), b"sample")
            with zipfile.ZipFile(archive, "w") as bundle:
                bundle.writestr("../escaped.txt", b"outside")
            with self.assertRaises(RuntimeError):
                _extract_zip(archive, destination, lambda: None)
            self.assertFalse((root / "escaped.txt").exists())

    def test_redaction(self):
        message = _redacted("https://user:secret@example.com token=abcdef hf_0123456789abcdef")
        self.assertNotIn("secret", message)
        self.assertNotIn("abcdef", message)

    def test_model_environment_cannot_inherit_python_or_network_bind(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = LocalBackendManager(Path(directory))
            with patch.dict("os.environ", {
                "PYTHONHOME": "external",
                "VIRTUAL_ENV": "wrong-runtime",
                "ACESTEP_API_HOST": "0.0.0.0",
                "ACESTEP_API_PORT": "9001",
                "HF_TOKEN": "secret",
            }):
                environment = manager._environment()
            self.assertNotIn("PYTHONHOME", environment)
            self.assertNotIn("VIRTUAL_ENV", environment)
            self.assertNotIn("HF_TOKEN", environment)
            self.assertEqual(environment["ACESTEP_API_HOST"], "127.0.0.1")
            self.assertEqual(environment["ACESTEP_API_PORT"], "8001")
            self.assertEqual(environment["UV_PYTHON_INSTALL_DIR"], str(manager.root / "python"))


if __name__ == "__main__":
    unittest.main()
