"""Prepare/launch a separate Zotero profile containing only synthetic test material.

No main-profile files are read or changed. The generated fixture extension refuses
to create items unless Zotero confirms the exact, explicitly marked data directory.
The fixture extension is never included in the distributable research XPI.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import zipfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import pymupdf

from zotero_research_mcp.zotero import ZoteroLocalClient

PLUGIN_ID = "zotero-research@local.invalid"
FIXTURE_ID = "zotero-research-smoke@local.invalid"


def prepare(
    xpi: Path,
    artifact_directory: Path,
    bridge_executable: Path | None = None,
    *,
    include_research: bool = True,
    native_checks: bool = False,
) -> tuple[Path, int]:
    """Create a disposable Zotero profile and synthetic two-page PDF.

    ``bridge_executable`` remains an accepted compatibility argument for old
    callers, but the current addon has no Python bridge and the value is never
    resolved, copied, launched, or written into the generated XPI.
    """
    if native_checks and not include_research:
        raise ValueError("Native integration checks require the research addon")
    del bridge_executable
    xpi = xpi.resolve(strict=True)
    artifact_directory.mkdir(parents=True, exist_ok=True)
    root = Path(tempfile.mkdtemp(prefix="zotero-smoke-", dir=artifact_directory.resolve()))
    profile = root / "profile"
    data = root / "data"
    extensions = profile / "extensions"
    extensions.mkdir(parents=True)
    data.mkdir()
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    if port == 23119:
        raise RuntimeError("Refusing to use the primary Zotero port")

    preferences = {
        "extensions.zotero.useDataDir": True,
        "extensions.zotero.dataDir": str(data),
        "extensions.zotero.httpServer.port": port,
        "extensions.zotero.httpServer.localAPI.enabled": True,
        "extensions.zotero.firstRun2": False,
        "extensions.zotero.firstRunGuidance": False,
        "extensions.zotero.automaticScraperUpdates": False,
        "extensions.zotero.sync.autoSync": False,
        # The native smoke must never inherit a model, API key, or local GPU
        # parser from a user's profile. These are profile-local defaults for
        # the disposable run only.
        "extensions.zotero.researchAssistant.apiProtocol": "auto",
        "extensions.zotero.researchAssistant.apiBaseUrl": "",
        "extensions.zotero.researchAssistant.apiModel": "",
        "extensions.zotero.researchAssistant.apiKey": "",
        "extensions.zotero.researchAssistant.mineruExecutable": "",
        "extensions.zotero.researchAssistant.mineruModelPath": "",
        # Do not let a fresh test profile install/replace the user's Word/LibreOffice add-ins.
        "extensions.zoteroWinWordIntegration.skipInstallation": True,
        "extensions.zoteroOpenOfficeIntegration.skipInstallation": True,
        # Developer-generated extensions in this empty, never-signed-in test profile only.
        "extensions.autoDisableScopes": 0,
        "extensions.enabledScopes": 1,
    }
    (profile / "user.js").write_text(
        "\n".join(
            f"user_pref({json.dumps(key)}, {json.dumps(value)});"
            for key, value in preferences.items()
        ),
        encoding="utf-8",
    )
    pdf_path = root / "synthetic.pdf"
    with pymupdf.open() as document:
        for text in [
            "Zotero Research Synthetic Test\n\n"
            "This is generated test material, not a real scientific paper.\n"
            "Results: The simulated treatment improved the endpoint by twelve percent.\n"
            "The values are fictional. No scientific conclusion should be inferred.\n"
            "Limitation: This fixture tests software integration only.",
            "Synthetic Methods\n\n"
            "A simulated randomized allocation used twenty-four fictional records.\n"
            "Assessors were masked in this synthetic scenario.\n"
            "No real participants, measurements or unpublished results are included.",
        ]:
            page = document.new_page(width=600, height=800)
            page.insert_textbox(pymupdf.Rect(60, 65, 540, 730), text, fontsize=12)
        document.save(pdf_path)

    if include_research:
        with (
            zipfile.ZipFile(xpi) as source,
            zipfile.ZipFile(extensions / f"{PLUGIN_ID}.xpi", "w") as destination,
        ):
            manifest = json.loads(source.read("manifest.json"))
            if manifest.get("applications", {}).get("zotero", {}).get("id") != PLUGIN_ID:
                raise ValueError("Expected the research plugin, not an arbitrary extension")
            for entry in source.infolist():
                # ``config.json`` belonged to the retired Python bridge. Do
                # not carry it into a smoke profile even when an old XPI is
                # supplied; current production code reads only Zotero prefs.
                if entry.filename == "config.json":
                    continue
                destination.writestr(entry, source.read(entry.filename))

    fixture_source = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "zotero_smoke"
    fixture_config = {
        "profileDirectory": str(profile),
        "dataDirectory": str(data),
        "pdfPath": str(pdf_path),
        "reportPath": str(root / "fixture-report.json"),
        "nativeChecks": native_checks,
    }
    with zipfile.ZipFile(extensions / f"{FIXTURE_ID}.xpi", "w") as archive:
        for name in ("manifest.json", "bootstrap.js", "native-checks.js"):
            archive.write(fixture_source / name, name)
        archive.writestr("fixture.json", json.dumps(fixture_config))
    return root, port


@dataclass(frozen=True)
class _SmokeProcess:
    pid: int
    terminate: Callable[[], None]
    close: Callable[[], object]


def _spawn(command: list[str], *, cwd: Path, env: dict[str, str]) -> _SmokeProcess:
    if sys.platform == "win32":
        import _winapi
        import ctypes
        from ctypes import wintypes

        from zotero_research_mcp import _mineru_windows as win

        # The launcher may exit before its Zotero child. Assign it to a private
        # job before resuming it, so cleanup never relies on names or stale PIDs.
        job = win._kernel.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            with contextlib.ExitStack() as handles:
                process, thread = win._create_suspended(command, cwd, env)
                handles.callback(_winapi.CloseHandle, process)
                handles.callback(_winapi.CloseHandle, thread)
                try:
                    pid = win._kernel.GetProcessId(wintypes.HANDLE(process))
                    if not pid or not win._kernel.AssignProcessToJobObject(job, process):
                        raise ctypes.WinError(ctypes.get_last_error())
                    if win._kernel.ResumeThread(thread) == 0xFFFFFFFF:
                        raise ctypes.WinError(ctypes.get_last_error())
                except BaseException:
                    _winapi.TerminateProcess(process, 1)
                    raise
        except BaseException:
            _winapi.CloseHandle(job)
            raise
        return _SmokeProcess(pid, lambda: win._terminate_job(job), lambda: _winapi.CloseHandle(job))

    child = subprocess.Popen(
        command, cwd=cwd, env=env, start_new_session=True,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )

    def terminate() -> None:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=5)

    return _SmokeProcess(child.pid, terminate, child.poll)


def launch(zotero_executable: Path, root: Path, port: int) -> _SmokeProcess:
    if not 1 <= port <= 65535 or port == 23119:
        raise ValueError("Expected a separate smoke port")
    environment = {
        key: value for key, value in os.environ.items() if not key.upper().startswith("ZRM_")
    }
    environment.update(
        {
            "MOZ_NO_REMOTE": "1",
            "ZRM_SMOKE_ROOT": str(root),
            "ZRM_ZOTERO_BASE_URL": f"http://127.0.0.1:{port}/api/",
            "ZRM_STATE_DIRECTORY": str(root / "assistant-state"),
            "PYTHONUTF8": "1",
        }
    )
    command = [
        str(zotero_executable.resolve(strict=True)),
        "-no-remote",
        "-profile",
        str(root / "profile"),
        "-datadir",
        str(root / "data"),
    ]
    # Recheck after profile creation. Zotero opens its own listener, so also
    # verify the actual server identity before accepting the fixture report.
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", port))
    return _spawn(command, cwd=root, env=environment)


def _fixture_status(root: Path, port: int) -> str:
    deadline = time.monotonic() + 90
    report = root / "fixture-report.json"
    while time.monotonic() < deadline:
        try:
            observed = json.loads(report.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            observed = {}
        if not isinstance(observed, dict) or observed.get("status") == "fixture_failed":
            return "fixture_failed"
        if observed.get("status") == "fixture_ready":
            expected = observed.get("serverID")
            if not isinstance(expected, str) or not expected:
                return "fixture_server_mismatch"
            with contextlib.closing(ZoteroLocalClient(f"http://127.0.0.1:{port}/api/")) as client:
                server = client.health()
            # The fixture can finish before the HTTP listener is reachable.
            # Retry only while offline, never after seeing a different server.
            if server.reachable:
                if server.read_supported and server.server_id == expected:
                    return "fixture_ready"
                return "fixture_server_mismatch"
        time.sleep(0.5)
    return "fixture_timeout"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--xpi", type=Path, required=True)
    parser.add_argument(
        "--bridge-executable",
        type=Path,
        default=None,
        help="Deprecated compatibility option; accepted but never launched or copied",
    )
    parser.add_argument("--artifacts", type=Path, default=Path("artifacts"))
    parser.add_argument(
        "--zotero-executable", type=Path, default=Path(r"C:\Program Files\Zotero\zotero.exe")
    )
    parser.add_argument("--launch", action="store_true")
    parser.add_argument("--without-research-addon", action="store_true", help="A/B control only")
    parser.add_argument(
        "--native-checks",
        action="store_true",
        help="Run the current production-code Zotero 10 native smoke in the isolated profile",
    )
    args = parser.parse_args()
    root, port = prepare(
        args.xpi,
        args.artifacts,
        args.bridge_executable,
        include_research=not args.without_research_addon,
        native_checks=args.native_checks,
    )
    info = {"root": str(root), "port": port, "status": "prepared"}
    if not args.launch:
        print(json.dumps(info), flush=True)
        return 0

    with contextlib.closing(launch(args.zotero_executable, root, port)) as child:
        ready = False
        try:
            info["pid"] = child.pid
            print(json.dumps(info), flush=True)
            info["status"] = _fixture_status(root, port)
            print(json.dumps(info), flush=True)
            ready = info["status"] == "fixture_ready"
        finally:
            if not ready:
                child.terminate()
    return int(not ready)


if __name__ == "__main__":
    raise SystemExit(main())
