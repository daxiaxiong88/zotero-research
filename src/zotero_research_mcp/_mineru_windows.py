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


def _create_suspended(command: list[str], cwd: Path, env: dict[str, str]) -> tuple[int, int]:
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
            None,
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
    with ExitStack() as handles:
        job = _kernel.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        handles.callback(_winapi.CloseHandle, job)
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
            return _winapi.GetExitCodeProcess(process)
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
