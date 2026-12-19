"""Collect license/attribution documents from the packaging environment."""

from importlib.metadata import distributions, version
from pathlib import Path
import shutil
import sys


def collect(destination: Path) -> None:
    destination.mkdir(parents=True, exist_ok=True)
    packages = destination / "PythonPackages"
    packages.mkdir(exist_ok=True)
    summaries = []
    prefixes = ("LICENSE", "LICENCE", "COPYING", "NOTICE", "AUTHORS", "COPYRIGHT", "PATENTS")

    for distribution in sorted(distributions(), key=lambda item: item.metadata["Name"].lower()):
        name = distribution.metadata["Name"]
        summaries.append(f"{name} {distribution.version}")
        for listed_file in distribution.files or []:
            if not listed_file.name.upper().startswith(prefixes):
                continue
            source = Path(distribution.locate_file(listed_file))
            if not source.is_file() or not source.stat().st_size:
                continue
            relative = Path(*[part for part in listed_file.parts if part not in {"..", "."}])
            target = packages / name / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)

    for prefix in {Path(sys.base_prefix), Path(sys.prefix)}:
        for license_name in ("LICENSE.txt", "LICENSE_PYTHON.txt", "LICENSE"):
            source = prefix / license_name
            if source.is_file():
                shutil.copyfile(source, destination / f"Python-{license_name}")

    for source in Path(__file__).with_name("licenses").iterdir():
        if source.is_file():
            shutil.copyfile(source, destination / source.name)

    qt_version = version("PySide6")
    notices = f"""PulseWeave Windows distribution — third-party software notices

PulseWeave contains unmodified shared libraries of Qt and Qt for Python
(PySide6 {qt_version}), including Qt WebEngine. These libraries remain replaceable
by compatible versions. See the accompanying license texts and upstream sources:

- Qt for Python: https://code.qt.io/cgit/pyside/pyside-setup.git/tree/?h=v{qt_version}
- Qt source: https://download.qt.io/archive/qt/{'.'.join(qt_version.split('.')[:2])}/{qt_version}/single/
- Qt license information: https://doc.qt.io/qt-6/licensing.html
- Qt WebEngine licensing and Chromium third-party credits:
  https://doc.qt.io/qt-6/qtwebengine-licensing.html

GNU GPL v3 and LGPL v3 license texts are included here. The PythonPackages
directory preserves license and notice files provided by the Python wheels
used for the build, including the PyInstaller bootloader license exception.
The following package inventory includes build tools as well as runtime
dependencies; all licenses and copyrights remain those of the respective
projects.

{chr(10).join(summaries)}
"""
    (destination / "THIRD-PARTY-NOTICES.txt").write_text(notices, encoding="utf-8")


if __name__ == "__main__":
    collect(Path(sys.argv[1]))
