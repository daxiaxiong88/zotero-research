from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pymupdf
import pytest

from scripts import prepare_zotero_smoke
from scripts.prepare_zotero_smoke import FIXTURE_ID, PLUGIN_ID, launch, prepare


@pytest.mark.parametrize("native_checks", [False, True])
def test_smoke_profile_uses_only_new_synthetic_data_and_isolated_config(
    tmp_path: Path, native_checks: bool
) -> None:
    source = tmp_path / "research.xpi"
    executable = tmp_path / "bridge.exe"
    executable.write_bytes(b"retired bridge executable, never launched")
    original_config = {"bridgeExecutable": "original", "workingDirectory": "real-repository"}
    with zipfile.ZipFile(source, "w") as archive:
        archive.writestr(
            "manifest.json", json.dumps({"applications": {"zotero": {"id": PLUGIN_ID}}})
        )
        archive.writestr("config.json", json.dumps(original_config))
        archive.writestr("bootstrap.js", "/* synthetic package */")

    root, port = prepare(source, tmp_path / "artifacts", executable, native_checks=native_checks)

    assert root.is_relative_to(tmp_path / "artifacts")
    assert root.name.startswith("zotero-smoke-")
    assert 1 <= port <= 65535 and port != 23119
    assert (root / "profile").is_dir()
    assert (root / "data").is_dir()
    preferences = (root / "profile" / "user.js").read_text(encoding="utf-8")
    assert json.dumps(str(root / "data")) in preferences
    assert '"extensions.zotero.researchAssistant.apiBaseUrl", ""' in preferences
    assert '"extensions.zotero.researchAssistant.apiKey", ""' in preferences
    assert '"extensions.zotero.researchAssistant.mineruExecutable", ""' in preferences
    assert '"extensions.zoteroWinWordIntegration.skipInstallation", true' in preferences
    assert '"extensions.zoteroOpenOfficeIntegration.skipInstallation", true' in preferences
    assert f'"extensions.zotero.httpServer.port", {port}' in preferences
    with zipfile.ZipFile(root / "profile" / "extensions" / f"{PLUGIN_ID}.xpi") as archive:
        assert "config.json" not in archive.namelist()
    with zipfile.ZipFile(source) as archive:
        assert json.loads(archive.read("config.json")) == original_config
    with zipfile.ZipFile(root / "profile" / "extensions" / f"{FIXTURE_ID}.xpi") as archive:
        fixture = json.loads(archive.read("fixture.json"))
        assert fixture["profileDirectory"] == str(root / "profile")
        assert fixture["dataDirectory"] == str(root / "data")
        assert fixture["reportPath"] == str(root / "fixture-report.json")
        assert fixture["nativeChecks"] is native_checks
        assert "ZRM_SMOKE_ROOT" in archive.read("bootstrap.js").decode()
        assert "runSyntheticNativeChecks" in archive.read("native-checks.js").decode()
    with pymupdf.open(root / "synthetic.pdf") as document:
        assert len(document) == 2
        assert "not a real scientific paper" in document[0].get_text()


def test_native_smoke_rejects_missing_research_addon_before_creating_files(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="require the research addon"):
        prepare(
            tmp_path / "unused.xpi", tmp_path / "artifacts", tmp_path / "unused.exe",
            include_research=False, native_checks=True,
        )
    assert not (tmp_path / "artifacts").exists()


def test_smoke_launch_strips_real_assistant_configuration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    executable = tmp_path / "zotero.exe"
    executable.write_bytes(b"not executable")
    monkeypatch.setenv("ZRM_MODEL_API_KEY", "must-not-inherit")
    monkeypatch.setenv("ZRM_MODEL_BASE_URL", "https://example.test/v1")
    monkeypatch.setenv("ZRM_LOCAL_MODEL_NAME", "must-not-inherit")
    captured: dict[str, object] = {}

    def capture(arguments: list[str], **kwargs: object) -> object:
        captured.update({"args": arguments, **kwargs})
        return object()

    monkeypatch.setattr(prepare_zotero_smoke, "_spawn", capture)
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    launch(executable, tmp_path, port)
    assert captured["args"] == [
        str(executable),
        "-no-remote",
        "-profile",
        str(tmp_path / "profile"),
        "-datadir",
        str(tmp_path / "data"),
    ]
    environment = captured["env"]
    assert isinstance(environment, dict)
    assert "ZRM_MODEL_API_KEY" not in environment
    assert "ZRM_MODEL_BASE_URL" not in environment
    assert "ZRM_LOCAL_MODEL_NAME" not in environment
    assert environment["ZRM_ZOTERO_BASE_URL"] == f"http://127.0.0.1:{port}/api/"
    assert environment["ZRM_STATE_DIRECTORY"] == str(tmp_path / "assistant-state")


@pytest.mark.parametrize("report", ['{"status":"fixture_failed"}', "null"])
def test_failed_smoke_report_terminates_the_launch_tree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, report: str
) -> None:
    (tmp_path / "fixture-report.json").write_text(report, encoding="utf-8")
    monkeypatch.setattr(
        prepare_zotero_smoke, "prepare", lambda *_args, **_kwargs: (tmp_path, 23120)
    )
    child = Mock(pid=123)
    monkeypatch.setattr(prepare_zotero_smoke, "launch", lambda *_args: child)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "prepare_zotero_smoke.py",
            "--xpi",
            "unused.xpi",
            "--bridge-executable",
            "unused.exe",
            "--launch",
        ],
    )
    assert prepare_zotero_smoke.main() == 1
    child.terminate.assert_called_once()
    child.close.assert_called_once()


def test_smoke_terminates_the_launch_tree_on_report_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    child = Mock(pid=123)
    monkeypatch.setattr(prepare_zotero_smoke, "prepare", Mock(return_value=(tmp_path, 23120)))
    monkeypatch.setattr(prepare_zotero_smoke, "launch", Mock(return_value=child))
    monkeypatch.setattr(
        prepare_zotero_smoke, "_fixture_status", Mock(side_effect=KeyboardInterrupt)
    )
    monkeypatch.setattr(sys, "argv", ["smoke", "--xpi", "unused.xpi", "--launch"])
    with pytest.raises(KeyboardInterrupt):
        prepare_zotero_smoke.main()
    child.terminate.assert_called_once()
    child.close.assert_called_once()


def test_launch_refuses_a_port_taken_after_preparation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "fixture.xpi"
    source.touch()
    root, port = prepare(source, tmp_path, include_research=False)
    spawn = Mock()
    monkeypatch.setattr(prepare_zotero_smoke, "_spawn", spawn)
    with socket.socket() as other:
        other.bind(("127.0.0.1", port))
        other.listen()
        with pytest.raises(OSError):
            launch(Path(sys.executable), root, port)
    spawn.assert_not_called()


@pytest.mark.parametrize("matches", [False, True])
def test_smoke_ready_requires_the_fixture_server_on_the_announced_port(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, matches: bool
) -> None:
    from zotero_research_mcp.zotero import ZoteroLocalClient

    (tmp_path / "fixture-report.json").write_text(
        '{"status":"fixture_ready","serverID":"synthetic"}', encoding="utf-8"
    )
    health = Mock(
        return_value=SimpleNamespace(
            server_id="synthetic" if matches else "other", read_supported=True, reachable=True
        )
    )
    monkeypatch.setattr(ZoteroLocalClient, "health", health)
    child = Mock(pid=123)
    monkeypatch.setattr(prepare_zotero_smoke, "launch", lambda *_args: child)
    monkeypatch.setattr(
        prepare_zotero_smoke, "prepare", lambda *_args, **_kwargs: (tmp_path, 23120)
    )
    monkeypatch.setattr(sys, "argv", ["smoke", "--xpi", "unused.xpi", "--launch"])
    assert prepare_zotero_smoke.main() == (0 if matches else 1)
    health.assert_called_once()
    if matches:
        child.terminate.assert_not_called()
    else:
        child.terminate.assert_called_once()


@pytest.mark.parametrize("recovers", [False, True])
def test_smoke_retries_unreachable_api_only_until_the_original_deadline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, recovers: bool
) -> None:
    from zotero_research_mcp.models import ZoteroStatus

    (tmp_path / "fixture-report.json").write_text(
        '{"status":"fixture_ready","serverID":"synthetic"}', encoding="utf-8"
    )
    unavailable = ZoteroStatus(reachable=False)
    ready = ZoteroStatus(reachable=True, read_supported=True, server_id="synthetic")
    health = Mock(side_effect=[unavailable, ready if recovers else unavailable])
    monkeypatch.setattr(prepare_zotero_smoke.ZoteroLocalClient, "health", health)
    clock = SimpleNamespace(monotonic=Mock(side_effect=[0, 0, 89, 91]), sleep=Mock())
    monkeypatch.setattr(prepare_zotero_smoke, "time", clock)
    status = prepare_zotero_smoke._fixture_status(tmp_path, 23120)
    assert status == ("fixture_ready" if recovers else "fixture_timeout")
    assert health.call_count == 2


def test_smoke_timeout_terminates_the_launch_tree_after_the_launcher_exits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    marker = tmp_path / "worker"
    worker = """
import os, sys, time
with open(sys.argv[1], "wb") as marker:
    if os.name == "posix":
        import fcntl
        fcntl.flock(marker, fcntl.LOCK_EX)
    marker.write(b"ready")
    marker.flush()
    time.sleep(8)
"""
    launcher = (
        "import subprocess, sys; subprocess.Popen([sys.executable, '-I', '-c', *sys.argv[1:]])"
    )
    python = getattr(sys, "_base_executable", sys.executable)
    args = [python, "-I", "-c", launcher, worker, str(marker)]

    def fake_zotero(*_args: object) -> object:
        return prepare_zotero_smoke._spawn(args, cwd=tmp_path, env=dict(os.environ))

    def skip_wait(_delay: float) -> None:
        deadline = time.monotonic() + 4
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        time.sleep(0.1)

    clock = SimpleNamespace(monotonic=Mock(side_effect=[0, 0, 91]), sleep=skip_wait)
    monkeypatch.setattr(prepare_zotero_smoke, "time", clock)
    monkeypatch.setattr(prepare_zotero_smoke, "launch", fake_zotero)
    monkeypatch.setattr(
        prepare_zotero_smoke, "prepare", lambda *_args, **_kwargs: (tmp_path, 23120)
    )
    monkeypatch.setattr(sys, "argv", ["smoke", "--xpi", "unused.xpi", "--launch"])
    with subprocess.Popen(
        [python, "-I", "-c", "import time; time.sleep(10)"],
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as unrelated:
        try:
            assert prepare_zotero_smoke.main() == 1
            result = json.loads(capsys.readouterr().out.splitlines()[-1])
            assert result["status"] == "fixture_timeout"
            assert unrelated.poll() is None
            assert marker.read_bytes() == b"ready"
            # OS handles may outlive job termination by a scheduler tick.
            deadline = time.monotonic() + 1
            while True:
                try:
                    if os.name == "nt":
                        marker.unlink()
                    else:
                        import fcntl

                        with marker.open("rb") as released:
                            fcntl.flock(released, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except (PermissionError, BlockingIOError):
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.01)
        finally:
            unrelated.kill()
