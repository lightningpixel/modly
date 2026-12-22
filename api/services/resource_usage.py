"""Peak RAM and VRAM sampling during a generation run (T-K4).

Uses only Python's standard library and OS probes so the main backend venv needs
no extra dependencies (matches ``api/requirements.txt``). Sampling failures are
swallowed: monitoring must never interfere with or fail a generation.
"""
from __future__ import annotations

import ctypes
import re
import subprocess
import sys
import threading
from pathlib import Path
from typing import Callable, Optional

from schemas.runs import RunResourceUsage

_MIB = 1024 * 1024
_KIB = 1024
_PAGE_SIZE_RE = re.compile(r"page size of (\d+) bytes")
_MEMINFO_LINE_RE = re.compile(r"^([A-Za-z0-9_()]+):\s+(\d+)\s*kB", re.M)

_nvidia_smi_missing = False


# --------------------------------------------------------------------------- #
# Pure parsers
# --------------------------------------------------------------------------- #


def parse_proc_meminfo(content: str) -> Optional[int]:
    """Computes used RAM in bytes from Linux ``/proc/meminfo``."""
    values: dict[str, int] = {}
    for match in _MEMINFO_LINE_RE.finditer(content):
        values[match.group(1)] = int(match.group(2)) * _KIB
    total = values.get("MemTotal")
    if total is None or total <= 0:
        return None
    if "MemAvailable" in values:
        avail = values["MemAvailable"]
    else:
        avail = values.get("MemFree", 0) + values.get("Buffers", 0) + values.get("Cached", 0)
    return max(0, total - avail)


def parse_vm_stat(stdout: str) -> Optional[int]:
    """Computes used RAM in bytes from macOS ``vm_stat`` output.

    Matches Activity Monitor and ``electron/main/ipc-handlers.ts``:
    ``used = (active + wired + compressed) * page_size``.
    """
    if not stdout.strip():
        return None
    page_match = _PAGE_SIZE_RE.search(stdout)
    page_size = int(page_match.group(1)) if page_match else 16384

    def pages_for(label: str) -> Optional[int]:
        match = re.search(rf"{re.escape(label)}:\s+(\d+)", stdout)
        return int(match.group(1)) if match else None

    active = pages_for("Pages active")
    wired = pages_for("Pages wired down")
    compressed = pages_for("Pages occupied by compressor")
    if active is None and wired is None and compressed is None:
        return None
    return max(0, ((active or 0) + (wired or 0) + (compressed or 0)) * page_size)


def parse_nvidia_smi_used_mib(stdout: str) -> Optional[int]:
    """Parses ``nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits``
    and returns the highest used VRAM across GPUs in bytes."""
    peak_mib: Optional[float] = None
    for raw in stdout.splitlines():
        token = raw.strip()
        if not token:
            continue
        try:
            mib = float(token)
        except ValueError:
            continue
        if mib < 0:
            continue
        if peak_mib is None or mib > peak_mib:
            peak_mib = mib
    return int(round(peak_mib * _MIB)) if peak_mib is not None else None


# --------------------------------------------------------------------------- #
# OS samplers
# --------------------------------------------------------------------------- #


def sample_ram_used_bytes() -> Optional[int]:
    """Best-effort current system RAM used in bytes."""
    if sys.platform.startswith("linux"):
        try:
            return parse_proc_meminfo(Path("/proc/meminfo").read_text(encoding="utf-8"))
        except OSError:
            return None
    if sys.platform == "darwin":
        try:
            res = subprocess.run(
                ["vm_stat"],
                capture_output=True,
                text=True,
                timeout=2.0,
            )
            return parse_vm_stat(res.stdout) if res.returncode == 0 else None
        except (OSError, subprocess.SubprocessError):
            return None
    if sys.platform == "win32":
        try:
            class _MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = _MemoryStatusEx()
            stat.dwLength = ctypes.sizeof(_MemoryStatusEx)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):  # type: ignore[attr-defined]
                return max(0, int(stat.ullTotalPhys - stat.ullAvailPhys))
        except Exception:
            return None
    return None


def _sample_linux_amd_vram_bytes() -> Optional[int]:
    drm = Path("/sys/class/drm")
    if not drm.is_dir():
        return None
    peak: Optional[int] = None
    try:
        for entry in drm.iterdir():
            vram_file = entry / "device" / "mem_info_vram_used"
            if not vram_file.is_file():
                continue
            try:
                val = int(vram_file.read_text(encoding="utf-8").strip())
            except (OSError, ValueError):
                continue
            if val >= 0 and (peak is None or val > peak):
                peak = val
    except OSError:
        return None
    return peak


def sample_vram_used_bytes() -> Optional[int]:
    """Best-effort current GPU VRAM used in bytes (NVIDIA via nvidia-smi, Linux AMD sysfs)."""
    global _nvidia_smi_missing
    if sys.platform == "darwin":
        return None
    if not _nvidia_smi_missing:
        try:
            res = subprocess.run(
                ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                capture_output=True,
                text=True,
                timeout=2.0,
            )
            if res.returncode == 0:
                parsed = parse_nvidia_smi_used_mib(res.stdout)
                if parsed is not None:
                    return parsed
        except FileNotFoundError:
            _nvidia_smi_missing = True
        except (OSError, subprocess.SubprocessError):
            pass
    if sys.platform.startswith("linux"):
        return _sample_linux_amd_vram_bytes()
    return None


# --------------------------------------------------------------------------- #
# Peak monitor
# --------------------------------------------------------------------------- #


class PeakResourceMonitor:
    """Tracks peak RAM and VRAM while a run executes.

    Samples once at entry, periodically on a daemon thread, and once on exit.
    """

    def __init__(
        self,
        *,
        interval_s: float = 1.0,
        ram_sampler: Optional[Callable[[], Optional[int]]] = None,
        vram_sampler: Optional[Callable[[], Optional[int]]] = None,
        on_peak: Optional[Callable[[RunResourceUsage], None]] = None,
    ) -> None:
        self._interval_s = max(0.05, interval_s)
        self._ram_sampler = ram_sampler if ram_sampler is not None else sample_ram_used_bytes
        self._vram_sampler = vram_sampler if vram_sampler is not None else sample_vram_used_bytes
        self._on_peak = on_peak
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._peak_ram: Optional[int] = None
        self._peak_vram: Optional[int] = None

    def sample_once(self) -> RunResourceUsage:
        ram: Optional[int] = None
        vram: Optional[int] = None
        try:
            ram = self._ram_sampler()
        except Exception:
            ram = None
        try:
            vram = self._vram_sampler()
        except Exception:
            vram = None

        changed = False
        with self._lock:
            if ram is not None and ram >= 0 and (self._peak_ram is None or ram > self._peak_ram):
                self._peak_ram = int(ram)
                changed = True
            if vram is not None and vram >= 0 and (self._peak_vram is None or vram > self._peak_vram):
                self._peak_vram = int(vram)
                changed = True
            snapshot = RunResourceUsage(
                peak_ram_bytes=self._peak_ram,
                peak_vram_bytes=self._peak_vram,
            )

        if changed and self._on_peak is not None:
            try:
                self._on_peak(snapshot)
            except Exception:
                pass
        return snapshot

    def usage(self) -> Optional[RunResourceUsage]:
        with self._lock:
            if self._peak_ram is None and self._peak_vram is None:
                return None
            return RunResourceUsage(
                peak_ram_bytes=self._peak_ram,
                peak_vram_bytes=self._peak_vram,
            )

    def _loop(self) -> None:
        while not self._stop.wait(self._interval_s):
            self.sample_once()

    def start(self) -> None:
        self.sample_once()
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._loop,
            name="modly-resource-monitor",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> Optional[RunResourceUsage]:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None
        self.sample_once()
        return self.usage()

    def __enter__(self) -> "PeakResourceMonitor":
        self.start()
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.stop()
