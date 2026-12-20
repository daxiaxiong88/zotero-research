"""Launch a MinerU CLI in a private Windows job before it can spawn workers."""

from __future__ import annotations

import ctypes
import math
import os
import subprocess
import sys
import time
from contextlib import ExitStack
from ctypes import wintypes
from pathlib import Path

if sys.platform == "win32":
    import _winapi
    import msvcrt

assert sys.platform == "win32"

_CREATE_SUSPENDED = 0x00000004
_JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1
_JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000


class _JobBasicLimits(ctypes.Structure):
    _fields_ = [
        ("process_time", ctypes.c_longlong),
        ("job_time", ctypes.c_longlong),
        ("limit_flags", wintypes.DWORD),
        ("minimum_working_set", ctypes.c_size_t),
        ("maximum_working_set", ctypes.c_size_t),
        ("active_process_limit", wintypes.DWORD),
        ("affinity", ctypes.c_size_t),
        ("priority_class", wintypes.DWORD),
        ("scheduling_class", wintypes.DWORD),
    ]


class _JobExtendedLimits(ctypes.Structure):
    _fields_ = [
        ("basic", _JobBasicLimits),
        ("io_counters", ctypes.c_ulonglong * 6),
        ("process_memory_limit", ctypes.c_size_t),
        ("job_memory_limit", ctypes.c_size_t),
        ("peak_process_memory", ctypes.c_size_t),
        ("peak_job_memory", ctypes.c_size_t),
    ]


class _JobAccounting(ctypes.Structure):
    _fields_ = [
        ("times", ctypes.c_longlong * 4),
        ("total_page_faults", wintypes.DWORD),
        ("total_processes", wintypes.DWORD),
        ("active_processes", wintypes.DWORD),
        ("total_terminated_processes", wintypes.DWORD),
    ]


_kernel = ctypes.WinDLL("kernel32", use_last_error=True)
_kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
_kernel.CreateJobObjectW.restype = wintypes.HANDLE
_kernel.SetInformationJobObject.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    ctypes.c_void_p,
    wintypes.DWORD,
]
_kernel.SetInformationJobObject.restype = wintypes.BOOL
_kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
_kernel.AssignProcessToJobObject.restype = wintypes.BOOL
_kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
_kernel.TerminateJobObject.restype = wintypes.BOOL
_kernel.QueryInformationJobObject.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.c_void_p,
]
_kernel.QueryInformationJobObject.restype = wintypes.BOOL
_kernel.ResumeThread.argtypes = [wintypes.HANDLE]
_kernel.ResumeThread.restype = wintypes.DWORD
_kernel.GetProcessId.argtypes = [wintypes.HANDLE]
_kernel.GetProcessId.restype = wintypes.DWORD


def _application_name(executable: str, env: dict[str, str]) -> str | None:
    if os.path.dirname(executable):
        # Paths are already absolute. Let CreateProcess handle optional .exe.
        return None
    # Both CreateProcess and Python 3.11's shutil.which implicitly search the
    # host's working directory before PATH. Only use configured PATH entries.
    name = executable if Path(executable).suffix else f"{executable}.exe"
    search_path = next((value for key, value in env.items() if key.upper() == "PATH"), "")
    for directory in search_path.split(os.pathsep):
        candidate = Path(directory.strip('"')) / name
        if candidate.is_absolute() and candidate.is_file():
            return str(candidate)
    raise FileNotFoundError(executable)


def _create_suspended(command: list[str], cwd: Path, env: dict[str, str]) -> tuple[int, int]:
    application = _application_name(command[0], env)
    # Popen closes the primary thread handle, which we need for ResumeThread.
    # Use its underlying CreateProcess binding and inherit only the NUL handle.
    with open(os.devnull, "r+b", buffering=0) as stream:
        null = msvcrt.get_osfhandle(stream.fileno())
        os.set_handle_inheritable(null, True)
        startup = subprocess.STARTUPINFO(
            dwFlags=subprocess.STARTF_USESTDHANDLES,
            hStdInput=null,
            hStdOutput=null,
            hStdError=null,
            lpAttributeList={"handle_list": [null]},
        )
        process, thread, _, _ = _winapi.CreateProcess(
            application,
            subprocess.list2cmdline(command),
            None,
            None,
            True,
            subprocess.CREATE_NO_WINDOW | _CREATE_SUSPENDED,
            env,
            str(cwd),
            startup,
        )
    return process, thread


def _terminate_job(job: int) -> None:
    if not _kernel.TerminateJobObject(job, 1):
        raise ctypes.WinError(ctypes.get_last_error())
    # Waiting for only the CLI would race workers still closing output files.
    deadline = time.monotonic() + 5
    info = _JobAccounting()
    while True:
        if not _kernel.QueryInformationJobObject(
            job,
            _JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
            ctypes.byref(info),
            ctypes.sizeof(info),
            None,
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        if not info.active_processes:
            return
        if time.monotonic() >= deadline:
            raise TimeoutError("MinerU job did not finish terminating.")
        time.sleep(0.01)


def run_in_job(command: list[str], *, cwd: Path, env: dict[str, str], timeout: float) -> int:
    # The DWORD value 0xFFFFFFFF means INFINITE and larger values can wrap to zero.
    if not 0 < timeout <= (_winapi.INFINITE - 1) / 1000:
        raise ValueError("MinerU timeout must fit a finite Windows wait interval")
    with ExitStack() as handles:
        job = _kernel.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        handles.callback(_winapi.CloseHandle, job)
        # Also cover abrupt host termination, when Python cleanup cannot run.
        limits = _JobExtendedLimits()
        limits.basic.limit_flags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not _kernel.SetInformationJobObject(
            job,
            _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            ctypes.byref(limits),
            ctypes.sizeof(limits),
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        process, thread = _create_suspended(command, cwd, env)
        handles.callback(_winapi.CloseHandle, process)
        handles.callback(_winapi.CloseHandle, thread)
        assigned = False
        try:
            if not _kernel.AssignProcessToJobObject(job, process):
                raise ctypes.WinError(ctypes.get_last_error())
            assigned = True
            if _kernel.ResumeThread(thread) == 0xFFFFFFFF:
                raise ctypes.WinError(ctypes.get_last_error())
            result = _winapi.WaitForSingleObject(process, math.ceil(timeout * 1000))
            if result == _winapi.WAIT_TIMEOUT:
                raise subprocess.TimeoutExpired(command, timeout)
            exit_code = _winapi.GetExitCodeProcess(process)
        except BaseException as exc:
            try:
                if assigned:
                    _terminate_job(job)
                else:
                    # Assignment failed. Only the suspended child belongs to us.
                    _winapi.TerminateProcess(process, 1)
                    _winapi.WaitForSingleObject(process, 5000)
            except OSError as error:
                exc.add_note(f"MinerU process termination failed: {error}")
            raise
        # A successful CLI can still leave workers holding files. Drain the job
        # before the caller reads the output or removes its temporary directory.
        _terminate_job(job)
        return exit_code
