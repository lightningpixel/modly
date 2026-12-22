"""
BaseGenerator — contract that each model adapter must implement.
"""
from abc import ABC, abstractmethod
import threading
from pathlib import Path
from typing import Callable, Optional


class GenerationCancelled(Exception):
    """Raised by generators when a cancel_event is set mid-generation."""


def select_device() -> str:
    """
    Picks the best torch device available on this machine: CUDA (NVIDIA) ->
    MPS (Apple Silicon) -> CPU. Extensions should call this instead of
    hardcoding `.cuda()` / `torch.cuda.is_available()` so device logic lives
    in one place and Windows/CUDA behavior is unaffected.

    PyTorch only falls back to CPU for MPS ops with no Metal kernel (e.g. 3D
    pooling) — instead of raising NotImplementedError — if
    PYTORCH_ENABLE_MPS_FALLBACK=1 is set *before the process's first `import
    torch`*. That's set for every extension subprocess in
    ExtensionProcess._build_env(); the setdefault() below is just a
    best-effort backstop for callers that reach select_device() before
    importing torch themselves.
    """
    import os
    import torch

    if torch.cuda.is_available():
        return "cuda"
    if torch.backends.mps.is_available():
        os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
        return "mps"
    return "cpu"


def select_dtype(device: str):
    """
    Picks a safe default dtype for `device`. MPS has incomplete fp16 kernel
    coverage (attention, layer norm, some interpolation ops), so extensions
    get fp32 there and on CPU; CUDA keeps fp16 for speed/memory.
    """
    import torch

    return torch.float16 if device == "cuda" else torch.float32


def smooth_progress(
    progress_cb: Callable[[int, str], None],
    start: int,
    end: int,
    label: str,
    stop: threading.Event,
    interval: float = 3.0,
) -> None:
    """
    Smoothly increments progress between start and end while a
    long-running operation runs without being able to emit callbacks.
    Stops as soon as stop is set.
    """
    current   = start
    max_reach = end - 2
    increment = max(1, (end - start) // 10)

    while current < max_reach and not stop.is_set():
        stop.wait(interval)
        if stop.is_set():
            break
        current = min(current + increment, max_reach)
        progress_cb(current, label)


class BaseGenerator(ABC):
    # ------------------------------------------------------------------ #
    # Metadata — override in each subclass
    # ------------------------------------------------------------------ #
    MODEL_ID:     str = ""
    MODEL_NODE_ID: str = ""
    DISPLAY_NAME: str = ""
    VRAM_GB:      int = 0   # Minimum recommended VRAM (in GB)

    def __init__(self, model_dir: Path, outputs_dir: Path) -> None:
        self.model_dir         = model_dir
        self.outputs_dir       = outputs_dir
        self._model            = None
        # Injected by the registry from the manifest
        self.hf_repo:             str  = ""
        self.hf_skip_prefixes:    list = []
        self.hf_include_prefixes: list = []
        self.download_check:      str  = ""   # relative path to check in model_dir
        self._params_schema:   list = []   # params declared in the manifest
        # Host-resolved extension-scoped shared weight roots, keyed by group id.
        # Model identity and the private model_dir remain unchanged.
        self.shared_model_dirs: dict[str, Path] = {}

    # ------------------------------------------------------------------ #
    # Model lifecycle
    # ------------------------------------------------------------------ #

    def is_downloaded(self) -> bool:
        """
        Checks that model files are present on disk.
        Uses download_check from the manifest if available,
        otherwise checks that model_dir exists and is non-empty.
        Can be overridden in generator.py for custom logic.
        """
        if self.download_check:
            return (self.model_dir / self.download_check).exists()
        return self.model_dir.exists() and any(self.model_dir.iterdir())

    @abstractmethod
    def load(self) -> None:
        """Load the model into memory (GPU/CPU)."""
        ...

    def unload(self) -> None:
        """Release memory. Can be overridden if needed."""
        self._model = None
        import gc
        gc.collect()
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            elif torch.backends.mps.is_available():
                torch.mps.empty_cache()
        except ImportError:
            pass
        # Force the OS to reclaim unused memory from this process
        try:
            import ctypes
            import sys
            if sys.platform == "win32":
                kernel32 = ctypes.windll.kernel32
                kernel32.SetProcessWorkingSetSizeEx(
                    kernel32.GetCurrentProcess(), -1, -1, 0
                )
        except Exception:
            pass

    def is_loaded(self) -> bool:
        return self._model is not None

    # ------------------------------------------------------------------ #
    # Inference
    # ------------------------------------------------------------------ #

    def generate(
        self,
        image_bytes: bytes,
        params: dict,
        progress_cb: Optional[Callable[[int, str], None]] = None,
        cancel_event: Optional[threading.Event] = None,
    ) -> Path:
        """
        Starts 3D generation from an image.
        Returns the path to the generated .glb file.
        progress_cb(percent: int, step_label: str)
        cancel_event: set this to interrupt generation between steps.
        """
        raise NotImplementedError(
            f"{type(self).__name__} does not implement legacy image generation"
        )

    def generate_artifact(
        self,
        input_kind: str,
        artifact_path: Path,
        params: dict,
        progress_cb: Optional[Callable[[int, str], None]] = None,
        cancel_event: Optional[threading.Event] = None,
    ) -> Path:
        """Generate from a validated typed artifact.

        Typed-artifact extensions must implement this explicitly. Falling back
        to ``generate`` would pass a filesystem ``Path`` to the legacy
        image-bytes ABI and fail far from the actual contract violation.
        """
        raise NotImplementedError(
            f"{type(self).__name__} does not implement {input_kind} artifact generation"
        )

    def _check_cancelled(self, cancel_event: Optional[threading.Event]) -> None:
        """Raises GenerationCancelled if cancel_event is set."""
        if cancel_event and cancel_event.is_set():
            raise GenerationCancelled()

    # ------------------------------------------------------------------ #
    # Parameter schema (for the UI)
    # ------------------------------------------------------------------ #

    def params_schema(self) -> list:
        """
        Returns the parameter schema for the UI.
        Reads _params_schema injected from the manifest.
        Can be overridden in generator.py for custom logic.
        """
        return self._params_schema

    # ------------------------------------------------------------------ #
    # Standard download
    # ------------------------------------------------------------------ #

    def _auto_download(self) -> None:
        """
        Downloads weights from self.hf_repo (injected by the registry).
        Used as a fallback when is_downloaded() returns False.
        Extensions can override this method for custom logic.
        """
        download_hf_repo(
            model_id=self.MODEL_ID,
            label=self.__class__.__name__,
            hf_repo=self.hf_repo,
            model_dir=self.model_dir,
            hf_skip_prefixes=self.hf_skip_prefixes,
            hf_include_prefixes=self.hf_include_prefixes,
        )

    # ------------------------------------------------------------------ #
    # Helpers
    # ------------------------------------------------------------------ #

    def _report(
        self,
        progress_cb: Optional[Callable[[int, str], None]],
        pct: int,
        step: str,
    ) -> None:
        if progress_cb:
            progress_cb(pct, step)


def download_hf_repo(
    *,
    model_id: str,
    label: str,
    hf_repo: str,
    model_dir: Path,
    hf_skip_prefixes: Optional[list] = None,
    hf_include_prefixes: Optional[list] = None,
) -> None:
    """Download weights from a HuggingFace repo into ``model_dir``."""
    if not hf_repo:
        raise RuntimeError(
            f"[{model_id}] Cannot download: hf_repo not configured. "
            "Check the extension's manifest.json."
        )

    import os
    from huggingface_hub import snapshot_download

    print(f"[{label}] Downloading {hf_repo} -> {model_dir} ...")
    model_dir.mkdir(parents=True, exist_ok=True)

    ignore = list(hf_skip_prefixes or []) + [
        "*.md", "LICENSE", "NOTICE", "Notice.txt", ".gitattributes",
    ]
    kwargs: dict = {
        "repo_id": hf_repo,
        "local_dir": str(model_dir),
        "ignore_patterns": ignore,
    }
    if hf_include_prefixes:
        kwargs["allow_patterns"] = [
            p if any(ch in p for ch in "*?[") else f"{p}*"
            for p in hf_include_prefixes
        ]
    hf_token = (
        os.environ.get("HUGGING_FACE_HUB_TOKEN")
        or os.environ.get("HF_TOKEN")
        or os.environ.get("HUGGINGFACE_HUB_TOKEN")
        or None
    )
    if hf_token:
        kwargs["token"] = hf_token

    snapshot_download(**kwargs)
    print(f"[{label}] Download complete.")
