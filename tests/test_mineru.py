from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pymupdf as fitz
import pytest

from zotero_research_mcp import mineru
from zotero_research_mcp.config import Settings, build_service
from zotero_research_mcp.mineru import MinerUParser, MinerUParserError


def _save_blank_pdf(path: Path) -> None:
    with fitz.open() as document:  # type: ignore[no-untyped-call]
        document.new_page()
        document.new_page()
        document.save(path)


@pytest.mark.parametrize("blank", ["", " \t "])
def test_blank_model_setting_does_not_enable_mineru(
    monkeypatch: pytest.MonkeyPatch, blank: str
) -> None:
    monkeypatch.setenv("ZRM_MINERU_MODEL_PATH", blank)
    settings = Settings()
    assert settings.mineru_model_path is None
    service = build_service(settings)
    try:
        assert service.parser_status()["heavy"] is None
    finally:
        service.close()


def test_empty_path_object_does_not_select_the_working_directory() -> None:
    assert Settings(mineru_model_path=Path("")).mineru_model_path is None


def test_dotenv_must_be_selected_explicitly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("ZRM_MINERU_MODEL_PATH", raising=False)
    monkeypatch.delenv("ZRM_MINERU_EXECUTABLE", raising=False)
    dotenv = tmp_path / ".env"
    dotenv.write_text(
        "ZRM_MINERU_MODEL_PATH=models\nZRM_MINERU_EXECUTABLE=custom-cli\n", encoding="utf-8"
    )
    defaults = Settings()
    assert defaults.mineru_executable == "mineru"
    assert defaults.mineru_model_path is None
    explicit = Settings(_env_file=dotenv)
    assert explicit.mineru_executable == "custom-cli"
    assert explicit.mineru_model_path == Path("models")
    monkeypatch.setenv("ZRM_MINERU_EXECUTABLE", "from-environment")
    assert Settings(_env_file=dotenv).mineru_executable == "from-environment"


@pytest.mark.parametrize("executable", ["bin/cli", "./cli", "mineru"])
def test_executable_paths_are_bound_before_switching_working_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, executable: str
) -> None:
    monkeypatch.chdir(tmp_path)
    parser = MinerUParser(model_path=tmp_path, executable=f"  {executable}  ")
    pdf = tmp_path / "sample.pdf"
    _save_blank_pdf(pdf)
    monkeypatch.chdir(tmp_path.parent)
    with patch.object(mineru, "_run_cli", return_value=1) as run, pytest.raises(MinerUParserError):
        parser.extract_pages(pdf)
    assert run.call_args.args[0][0] == (
        "mineru" if executable == "mineru" else str(tmp_path / executable)
    )


def test_content_list_uses_the_literal_document_name(tmp_path: Path) -> None:
    expected = tmp_path / "[2024] Study_content_list.json"
    expected.touch()
    (tmp_path / "2 Study_content_list.json").touch()
    assert mineru._find_content_list(tmp_path, "[2024] Study") == expected


@pytest.mark.skipif(sys.platform != "win32", reason="Windows executable search")
@pytest.mark.parametrize("path_key", ["PATH", "Path"])
def test_bare_windows_command_uses_path_without_implicitly_searching_cwd(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, path_key: str
) -> None:
    import _winapi

    from zotero_research_mcp import _mineru_windows

    monkeypatch.chdir(tmp_path)
    (tmp_path / "mineru.exe").touch()
    installed = tmp_path / "bin" / "mineru.exe"
    installed.parent.mkdir()
    installed.touch()
    with patch.object(_winapi, "CreateProcess", return_value=(1, 2, 3, 4)) as create:
        _mineru_windows._create_suspended(["mineru"], tmp_path, {path_key: str(installed.parent)})
        assert create.call_args.args[0] == str(installed)
        with pytest.raises(FileNotFoundError):
            _mineru_windows._create_suspended(["mineru.exe"], tmp_path, {"PATH": ""})
        create.assert_called_once()


@pytest.mark.skipif(sys.platform != "win32", reason="Win32 wait uses DWORD milliseconds")
@pytest.mark.parametrize("timeout", [4294967.295, 4294967.296, 1e307])
def test_windows_rejects_infinite_or_wrapping_wait_before_launch(
    tmp_path: Path, timeout: float
) -> None:
    from zotero_research_mcp import _mineru_windows

    with (
        patch.object(_mineru_windows, "_create_suspended") as launch,
        pytest.raises(ValueError, match="timeout"),
    ):
        _mineru_windows.run_in_job(["mineru"], cwd=tmp_path, env={}, timeout=timeout)
    launch.assert_not_called()


def test_mineru_parser_runs_fixed_local_cli_and_reads_structured_content(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pdf_path = tmp_path / "synthetic.pdf"
    _save_blank_pdf(pdf_path)
    model_path = tmp_path / "pipeline-model"
    model_path.mkdir()
    original_digest = hashlib.sha256(pdf_path.read_bytes()).hexdigest()
    seen: dict[str, object] = {}

    def fake_run(command: list[str], *, cwd: Path, env: dict[str, str], timeout: float) -> int:
        seen["command"] = command
        seen["env"] = env
        output_directory = Path(command[command.index("-o") + 1])
        assert cwd == output_directory
        assert timeout == 600
        config_path = Path(env["MINERU_TOOLS_CONFIG_JSON"])
        config = json.loads(config_path.read_text(encoding="utf-8"))
        assert config == {
            "model-source": "local",
            "models-dir": {"pipeline": str(model_path.resolve())},
        }
        content_path = output_directory / "synthetic" / "synthetic_content_list.json"
        content_path.parent.mkdir()
        content_path.write_text(
            json.dumps(
                [
                    {
                        "type": "text",
                        "text": "Recovered text",
                        "page_idx": 0,
                    },
                    {
                        "type": "table",
                        "table_caption": ["Table caption"],
                        "table_body": "<table><tr><td>42</td></tr></table>",
                        "page_idx": 0,
                    },
                    {
                        "type": "equation",
                        "text": "E = mc^2",
                        "page_idx": 1,
                    },
                ]
            ),
            encoding="utf-8",
        )
        return 0

    monkeypatch.setattr(mineru, "_run_cli", fake_run)
    monkeypatch.setenv("MINERU_MODEL_SOURCE", "modelscope")
    monkeypatch.setenv("MINERU_API_URL", "https://remote.example/api")
    monkeypatch.setenv("MINERU_FORMULA_ENABLE", "false")
    monkeypatch.setenv("MINERU_TOOLS_CONFIG_JSON", "remote-mineru.json")
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.example:8080")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://remote.example/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "paper-secret")
    pages = MinerUParser(model_path=model_path).extract_pages(pdf_path)

    command = seen["command"]
    assert isinstance(command, list)
    assert "--api-url" not in command
    assert command[command.index("--backend") + 1] == "pipeline"
    assert command[command.index("--method") + 1] == "auto"
    assert command[command.index("--formula") + 1] == "true"
    assert command[command.index("--table") + 1] == "true"
    environment = seen["env"]
    assert isinstance(environment, dict)
    assert environment["MINERU_MODEL_SOURCE"] == "local"
    assert "MINERU_API_URL" not in environment
    assert "MINERU_FORMULA_ENABLE" not in environment
    assert environment["MINERU_TOOLS_CONFIG_JSON"] != "remote-mineru.json"
    assert "HTTPS_PROXY" not in environment
    assert "OPENAI_BASE_URL" not in environment
    assert "OPENAI_API_KEY" not in environment
    assert pages[0].text == "Recovered text\nTable caption\n<table><tr><td>42</td></tr></table>"
    assert pages[1].text == "E = mc^2"
    assert hashlib.sha256(pdf_path.read_bytes()).hexdigest() == original_digest
    assert not Path(str(command[command.index("-o") + 1])).exists()


def test_mineru_parser_requires_an_existing_explicit_offline_model_path(tmp_path: Path) -> None:
    pdf_path = tmp_path / "synthetic.pdf"
    _save_blank_pdf(pdf_path)

    with pytest.raises(MinerUParserError, match="offline model path is required"):
        MinerUParser().extract_pages(pdf_path)

    with patch.object(mineru, "_run_cli", side_effect=AssertionError("unexpected CLI launch")):
        for blank in ("  ", Path("")):
            with pytest.raises(MinerUParserError, match="offline model path is required"):
                MinerUParser(model_path=blank).extract_pages(pdf_path)

    with pytest.raises(MinerUParserError, match="does not exist"):
        MinerUParser(model_path=tmp_path / "missing").extract_pages(pdf_path)


def test_mineru_parser_converts_timeout_to_actionable_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pdf_path = tmp_path / "synthetic.pdf"
    _save_blank_pdf(pdf_path)
    model_path = tmp_path / "pipeline-model"
    model_path.mkdir()

    def fake_run(command: list[str], *, timeout: float, **kwargs: object) -> int:
        assert timeout == 0.1
        raise subprocess.TimeoutExpired(command, timeout)

    monkeypatch.setattr(mineru, "_run_cli", fake_run)
    with pytest.raises(MinerUParserError, match="configured timeout"):
        MinerUParser(model_path=model_path, timeout_seconds=0.1).extract_pages(pdf_path)


def test_mineru_failure_does_not_expose_process_output(tmp_path: Path) -> None:
    secret = "paper body & secret-token"
    script = """
import os, stat, sys
assert sys.argv[1:3] == ["paper body & secret-token", "-o"]
for i in (1, 2):
    assert stat.S_ISCHR(os.fstat(i).st_mode)
    assert os.path.samestat(os.stat(os.devnull), os.fstat(i))
if os.name == "nt":
    import ctypes
    assert not ctypes.windll.kernel32.GetConsoleWindow()
print(sys.argv[1])
print(sys.argv[1], file=sys.stderr)
sys.exit(17)
"""
    command = [sys.executable, "-I", "-c", script, secret, "-o", str(tmp_path)]
    with pytest.raises(MinerUParserError, match="exit code 17") as error:
        mineru._run_mineru(command, mineru._offline_environment(tmp_path / "mineru.json"), 5)
    assert secret not in str(error.value)


def test_job_assignment_failure_never_runs_the_cli(tmp_path: Path) -> None:
    if sys.platform != "win32":
        pytest.skip("Windows job setup")

    import _winapi
    import ctypes

    from zotero_research_mcp import _mineru_windows

    marker = tmp_path / "started"
    script = "from pathlib import Path; Path('started').touch()"
    command = [sys.executable, "-I", "-c", script, "-o", str(tmp_path)]

    def reject(job: int, process: int) -> bool:
        ctypes.set_last_error(5)  # ERROR_ACCESS_DENIED
        return False

    with (
        patch.object(
            _mineru_windows._kernel, "AssignProcessToJobObject", side_effect=reject
        ) as join,
        patch.object(_winapi, "TerminateProcess", wraps=_winapi.TerminateProcess) as terminate,
        pytest.raises(MinerUParserError, match="Unable to execute") as caught,
    ):
        mineru._run_mineru(command, mineru._offline_environment(tmp_path / "mineru.json"), 5)
    assert isinstance(caught.value.__cause__, PermissionError)
    terminate.assert_called_once_with(join.call_args.args[1], 1)
    assert not marker.exists()


def _assert_worker_stopped(marker: Path) -> None:
    assert marker.read_bytes() == b"ready"
    if sys.platform == "win32":
        marker.unlink()  # Would raise a sharing violation while the worker holds it.
        return

    import fcntl

    # A worker can take a scheduler tick longer to exit than its parent.
    deadline = time.monotonic() + 1
    with marker.open("rb") as released:
        while True:
            try:
                fcntl.flock(released, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.01)


@pytest.mark.skipif(
    sys.platform != "win32" and not (hasattr(os, "waitid") and hasattr(os, "WNOWAIT")),
    reason="requires a Windows job or non-reaping waitid",
)
@pytest.mark.parametrize("exit_code", [0, 17])
def test_cli_exit_releases_worker_files_and_preserves_exit_code(exit_code: int) -> None:
    worker = """
import os, time
with open("worker", "wb") as marker:
    if os.name == "posix":
        import fcntl
        fcntl.flock(marker, fcntl.LOCK_EX)
    marker.write(b"ready")
    marker.flush()
    time.sleep(5)
"""
    cli = """
import pathlib, subprocess, sys, time
subprocess.Popen([sys.executable, "-I", "-c", sys.argv[1]])
marker = pathlib.Path("worker")
while not marker.exists() or not marker.stat().st_size:
    time.sleep(0.01)
sys.exit(int(sys.argv[2]))
"""
    python = getattr(sys, "_base_executable", sys.executable)
    # Windows can release file handles just after reporting zero active
    # processes. Exercise the same bounded cleanup retries as the real parser.
    with mineru._temporary_output() as output:
        result = mineru._run_cli(
            [python, "-I", "-c", cli, worker, str(exit_code)],
            cwd=output,
            env=mineru._offline_environment(output / "mineru.json"),
            timeout=5,
        )
        assert result == exit_code
        if os.name == "posix":
            _assert_worker_stopped(output / "worker")
        else:
            assert (output / "worker").read_bytes() == b"ready"
    assert not output.exists()


@pytest.mark.parametrize("observation", ["owned", "unavailable", "reaped", "unsupported", "other"])
def test_non_linux_group_cleanup_requires_a_waitable_leader(
    tmp_path: Path, observation: str
) -> None:
    child = Mock(pid=123, returncode=None)
    child.wait.return_value = 17
    posix = SimpleNamespace(P_PID=1, WEXITED=2, WNOWAIT=4, WNOHANG=8, killpg=Mock())
    if observation != "unavailable":
        pid = child.pid + 1 if observation == "other" else child.pid
        posix.waitid = Mock(return_value=SimpleNamespace(si_pid=pid))
        if observation == "reaped":
            posix.waitid.side_effect = ChildProcessError
        if observation == "unsupported":
            posix.waitid.side_effect = OSError
    with (
        patch.object(mineru, "sys", SimpleNamespace(platform="darwin")),
        patch.object(mineru, "os", posix),
        patch.object(mineru, "signal", SimpleNamespace(SIGKILL=9)),
        patch.object(subprocess, "Popen", return_value=child),
    ):
        assert mineru._run_cli(["mineru"], cwd=tmp_path, env={}, timeout=5) == 17
    if observation == "owned":
        flags = posix.WEXITED | posix.WNOWAIT | posix.WNOHANG
        posix.waitid.assert_called_once_with(posix.P_PID, child.pid, flags)
        posix.killpg.assert_called_once_with(child.pid, 9)
    else:
        posix.killpg.assert_not_called()


@pytest.mark.skipif(sys.platform != "linux", reason="Linux process group ownership")
def test_exit_signals_only_the_private_group_before_reaping_its_leader(tmp_path: Path) -> None:
    def check_group(pgid: int, sig: int) -> None:
        # A reaped leader's PID may already belong to a different group.
        status = os.waitid(os.P_PID, pgid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
        assert status is not None and status.si_pid == pgid
        assert os.getpgid(pgid) == os.getsid(pgid) == pgid

    with patch.object(os, "killpg", side_effect=check_group) as terminate:
        command = [sys.executable, "-I", "-c", "pass"]
        assert mineru._run_cli(command, cwd=tmp_path, env={}, timeout=5) == 0
        terminate.assert_called_once()


@pytest.mark.skipif(sys.platform != "linux", reason="Linux process group ownership")
def test_already_reaped_cli_never_signals_a_reusable_group_id(tmp_path: Path) -> None:
    def reap_elsewhere(idtype: int, pid: int, options: int) -> None:
        os.waitpid(pid, 0)
        raise ChildProcessError

    with (
        patch.object(os, "waitid", side_effect=reap_elsewhere) as observe,
        patch.object(os, "killpg") as terminate,
    ):
        mineru._run_cli([sys.executable, "-I", "-c", "pass"], cwd=tmp_path, env={}, timeout=5)
        observe.assert_called_once()
        terminate.assert_not_called()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows Job Object")
def test_job_is_configured_to_kill_on_close_before_cli_creation(tmp_path: Path) -> None:
    import ctypes

    from zotero_research_mcp import _mineru_windows

    kernel = _mineru_windows._kernel

    def reject(*args: object) -> bool:
        ctypes.set_last_error(5)
        return False

    with (
        patch.object(kernel, "SetInformationJobObject", side_effect=reject) as configure,
        patch.object(_mineru_windows, "_create_suspended") as launch,
    ):
        with pytest.raises(PermissionError):
            _mineru_windows.run_in_job(["mineru"], cwd=tmp_path, env={}, timeout=5)
        launch.assert_not_called()
        _, info_class, info, _ = configure.call_args.args
        assert info_class == 9  # JobObjectExtendedLimitInformation
        # LimitFlags follows the two LARGE_INTEGER time limits in the Win32 ABI.
        assert ctypes.string_at(info, 20)[16:20] == (0x2000).to_bytes(4, "little")


def test_timeout_stops_only_the_mineru_tree_before_removing_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pdf = tmp_path / "synthetic.pdf"
    _save_blank_pdf(pdf)
    marker = tmp_path / "worker"
    # Both processes self-expire even if the regression returns. A live worker
    # prevents rmtree on Windows. On POSIX use an advisory lock as well.
    worker = """
import os, sys, time
with open("busy.bin", "wb"), open(sys.argv[1], "wb") as marker:
    if os.name == "posix":
        import fcntl
        fcntl.flock(marker, fcntl.LOCK_EX)
    marker.write(b"ready")
    marker.flush()
    time.sleep(10)
"""
    cli = """
import subprocess, sys, time
subprocess.Popen([sys.executable, "-I", "-c", sys.argv[1], sys.argv[2]])
time.sleep(10)
"""
    python = getattr(sys, "_base_executable", sys.executable)
    run = mineru._run_mineru
    outputs: list[Path] = []

    def run_synthetic(command: list[str], environment: dict[str, str], timeout: float) -> None:
        outputs.append(Path(command[command.index("-o") + 1]))
        args = [python, "-I", "-c", cli, worker, str(marker), *command[1:]]
        run(args, environment, timeout)

    monkeypatch.setattr(mineru, "_run_mineru", run_synthetic)
    with subprocess.Popen(
        [python, "-I", "-c", "import time; time.sleep(15)"],
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as unrelated:
        try:
            with pytest.raises(MinerUParserError, match="configured timeout") as caught:
                MinerUParser(model_path=tmp_path, timeout_seconds=2).extract_pages(pdf)
            assert isinstance(caught.value.__cause__, subprocess.TimeoutExpired)
            assert unrelated.poll() is None
            _assert_worker_stopped(marker)
            assert not outputs[0].exists()
        finally:
            unrelated.kill()


def test_cleanup_error_does_not_replace_timeout(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pdf = tmp_path / "synthetic.pdf"
    _save_blank_pdf(pdf)
    cleanup = tempfile.TemporaryDirectory.cleanup

    def locked(directory: tempfile.TemporaryDirectory[str]) -> None:
        cleanup(directory)
        raise PermissionError("output locked")

    monkeypatch.setattr(tempfile.TemporaryDirectory, "cleanup", locked)
    timeout = subprocess.TimeoutExpired("mineru", 1)
    with (
        patch.object(mineru, "_run_cli", side_effect=timeout),
        pytest.raises(MinerUParserError, match="configured timeout") as caught,
    ):
        MinerUParser(model_path=tmp_path).extract_pages(pdf)
    assert caught.value.__cause__ is timeout
    assert any("cleanup" in note for note in caught.value.__notes__)


def test_cleanup_failure_without_a_parse_error_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    cleanup = tempfile.TemporaryDirectory.cleanup

    def failed(directory: tempfile.TemporaryDirectory[str]) -> None:
        cleanup(directory)
        raise OSError("cleanup failed")

    monkeypatch.setattr(tempfile.TemporaryDirectory, "cleanup", failed)
    with (
        pytest.raises(MinerUParserError, match="cleanup failed") as caught,
        mineru._temporary_output(),
    ):
        pass
    assert isinstance(caught.value.__cause__, OSError)


def test_temporary_output_retries_a_transient_lock(monkeypatch: pytest.MonkeyPatch) -> None:
    cleanup = tempfile.TemporaryDirectory.cleanup
    attempts = 0

    def briefly_locked(directory: tempfile.TemporaryDirectory[str]) -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise PermissionError("output still closing")
        cleanup(directory)

    monkeypatch.setattr(tempfile.TemporaryDirectory, "cleanup", briefly_locked)
    with mineru._temporary_output() as output:
        assert output.is_dir()
    assert attempts == 2
    assert not output.exists()
