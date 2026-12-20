"""Expenses.exe, the Windows launcher: it matches the app's port and name, and it builds with Windows' own compiler."""

import json
import os
import re
import socket
import subprocess
import sys
from pathlib import Path

import pytest

import config

LAUNCHER = config.BASE_DIR / "scripts" / "windows" / "launcher" / "Expenses.cs"
CSC = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Microsoft.NET" / "Framework64" / "v4.0.30319" / "csc.exe"


def test_launcher_matches_the_app():
    src = LAUNCHER.read_text(encoding="utf-8")
    assert re.search(r"static int Port = (\d+);", src).group(1) == str(config.PORT)
    assert "EXPENSE_TRACKER_PORT" in src  # same override as config.PORT
    # It recognises the app by the name in its manifest, so it never mistakes another program for it.
    manifest = json.loads((config.BASE_DIR / "static" / "manifest.webmanifest").read_text(encoding="utf-8"))
    assert manifest["name"] == "Expenses" and '"\\"Expenses\\""' in src
    assert r".venv\Scripts\pythonw.exe" in src and '"app.py"' in src
    assert (config.BASE_DIR / "static" / "icons" / "expenses.ico").exists()


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.mark.skipif(sys.platform != "win32" or not CSC.exists(), reason="needs Windows' .NET Framework C# compiler")
def test_launcher_builds_and_stop_is_harmless_when_nothing_runs(tmp_path):
    exe = tmp_path / "Expenses.exe"
    built = subprocess.run([str(CSC), "/nologo", "/target:winexe", f"/out:{exe}", "/reference:System.Windows.Forms.dll",
                            str(LAUNCHER)], capture_output=True, text=True, timeout=120)
    assert built.returncode == 0, built.stdout + built.stderr
    # Outside the project folder it can't find app.py and says so (exit 2), without starting anything.
    assert subprocess.run([str(exe), "--quiet", "--no-window"], timeout=60).returncode == 2
    # Inside it, --stop on a port nothing listens on just reports that and exits cleanly.
    inside = config.BASE_DIR / "scripts" / f"test-launcher-{os.getpid()}.exe"  # app.py is one folder up
    try:
        inside.write_bytes(exe.read_bytes())
        env = {**os.environ, "EXPENSE_TRACKER_PORT": str(_free_port())}
        assert subprocess.run([str(inside), "--stop", "--quiet"], env=env, timeout=60).returncode == 0
    finally:
        inside.unlink(missing_ok=True)
