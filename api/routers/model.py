import asyncio
import json
import time
import os
import socket
import threading
from pathlib import Path
from typing import Optional
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from fastapi import APIRouter, Header, HTTPException, Request as FastAPIRequest
from fastapi.responses import StreamingResponse
from services.generator_registry import generator_registry
import services.generator_registry as registry_module
from services.extension_process import ExtensionProcess
from services.model_sources import (
    normalize_model_sources,
    resolve_download_path,
    resolve_model_root,
    resolve_source_destination_at_root,
    resolve_weight_storage_root,
    validate_source_file_plan,
)

router = APIRouter(tags=["model"])


class DownloadPaused(Exception):
    pass


class DownloadCancelled(Exception):
    pass


_download_controls: dict[str, dict[str, threading.Event]] = {}


def _download_control(model_id: str) -> dict[str, threading.Event]:
    """Return the current control for pause/cancel endpoints."""
    control = _download_controls.get(model_id)
    if control is None:
        control = {"pause": threading.Event(), "cancel": threading.Event()}
        _download_controls[model_id] = control
    return control


def _new_download_control(model_id: str) -> dict[str, threading.Event]:
    """Create a fresh control for a new download session."""
    control: dict[str, threading.Event] = {"pause": threading.Event(), "cancel": threading.Event()}
    _download_controls[model_id] = control
    return control


def _check_download_control(control: dict[str, threading.Event]) -> None:
    if control["cancel"].is_set():
        raise DownloadCancelled()
    if control["pause"].is_set():
        raise DownloadPaused()


@router.get("/status")
async def model_status():
    """Status of the active model."""
    return await asyncio.to_thread(generator_registry.active_status)


@router.get("/all")
async def all_models_status():
    """Status of all known models (downloaded, loaded, required VRAM)."""
    return await asyncio.to_thread(generator_registry.all_status)


@router.get("/params")
async def model_params(model_id: Optional[str] = None):
    """Parameter schema of the active model (or a specified model)."""
    try:
        return await asyncio.to_thread(generator_registry.params_schema, model_id)
    except KeyError:
        raise HTTPException(404, f"Unknown model ID: {model_id}")


@router.post("/switch")
async def switch_model(model_id: str):
    """Switch the active model."""
    try:
        await asyncio.to_thread(generator_registry.switch_model, model_id)
        return {"active": model_id}
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/unload-all")
async def unload_all_models():
    """Unloads all models from memory to free VRAM/RAM."""
    # Off the event loop: unloading waits for any in-progress model load.
    await asyncio.to_thread(generator_registry.unload_all)
    # The local LLMs hold VRAM too; "Free memory" left them resident.
    from services.llm_server import llama_pool
    await asyncio.to_thread(llama_pool.unload_all)
    # Force Python to release memory back to the OS
    import gc
    gc.collect()
    try:
        import ctypes, sys
        if sys.platform == "win32":
            k32 = ctypes.windll.kernel32
            k32.SetProcessWorkingSetSizeEx(k32.GetCurrentProcess(), -1, -1, 0)
    except Exception:
        pass
    return {"unloaded": True}


@router.post("/unload/{model_id:path}")
async def unload_model(model_id: str):
    """Unloads a model from memory so its files can be safely deleted."""
    try:
        gen = generator_registry.get_generator(model_id)
    except ValueError as exc:
        if model_id in generator_registry._generators:
            raise HTTPException(409, str(exc)) from exc
        return {"unloaded": True}  # No runtime registered for these files.
    # unload() on ExtensionProcess deliberately swallows IPC errors; deletion
    # needs a confirmed process exit so no worker can retain file handles.
    if isinstance(gen, ExtensionProcess):
        gen.stop()
    else:
        gen.unload()
        if gen.is_loaded():
            raise HTTPException(409, "Model is still loaded; weights were preserved")
    return {"unloaded": True}


@router.post("/hf-download/pause")
async def pause_hf_download(model_id: str):
    control = _download_control(model_id)
    control["pause"].set()
    return {"paused": True}


@router.post("/hf-download/cancel")
async def cancel_hf_download(model_id: str):
    control = _download_control(model_id)
    control["cancel"].set()
    return {"cancelled": True}


@router.post("/hf-download-sources")
async def hf_download_sources(request: FastAPIRequest, model_id: str):
    """Download sources into one validated node or extension-shared target."""
    try:
        body = await request.json()
        if not isinstance(body, dict):
            raise ValueError("Request body must be an object")
        raw_sources = body.get("sources")
        if raw_sources is None:
            raise ValueError("sources are required")
        sources = normalize_model_sources({"model_sources": raw_sources})
        model_root = resolve_weight_storage_root(registry_module.MODELS_DIR, model_id)
        destinations = {
            source["id"]: resolve_source_destination_at_root(
                model_root, source["destination"]
            )
            for source in sources
        }
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc

    authorization = request.headers.get("authorization", "")
    hf_token = (
        authorization[7:].strip()
        if authorization.lower().startswith("bearer ")
        else os.environ.get("HUGGING_FACE_HUB_TOKEN")
        or os.environ.get("HF_TOKEN")
        or None
    )
    control = _new_download_control(model_id)

    async def stream():
        loop = asyncio.get_running_loop()

        def _fmt(data: dict) -> str:
            return f"data: {json.dumps(data)}\n\n"

        try:
            yield _fmt({"percent": 0, "status": "Listing repository files..."})
            files_by_source: dict[str, list[str]] = {}
            sizes_by_source: dict[str, dict[str, Optional[int]]] = {}

            for source in sources:
                _check_download_control(control)

                def _list_files(current=source):
                    listed = _list_repo_file_sizes(
                        current["repo_id"], current.get("revision"), hf_token
                    )
                    include = current.get("include_prefixes", [])
                    skip = current.get("skip_prefixes", [])
                    return {
                        filename: size for filename, size in listed.items()
                        if (not include or any(filename.startswith(prefix) for prefix in include))
                        if not any(filename.startswith(prefix) for prefix in skip)
                    }

                listed_sizes = await loop.run_in_executor(None, _list_files)
                files = list(listed_sizes)
                if not files:
                    raise RuntimeError(
                        f'No files found in Hugging Face repo: {source["repo_id"]}'
                    )
                destination = destinations[source["id"]]
                for filename in files:
                    resolve_download_path(destination, filename)
                files_by_source[source["id"]] = files
                sizes_by_source[source["id"]] = listed_sizes

            validate_source_file_plan(sources, files_by_source)
            planned_files = [
                (source, filename)
                for source in sources
                for filename in files_by_source[source["id"]]
            ]
            total = len(planned_files)
            yield _fmt({"percent": 1, "status": f"Downloading {total} files..."})

            from huggingface_hub import hf_hub_url

            for index, (source, filename) in enumerate(planned_files):
                _check_download_control(control)
                display_file = f'{source["id"]}/{filename}'
                base_percent = 1 + round(index / total * 94)
                yield _fmt({
                    "percent": base_percent,
                    "file": display_file,
                    "fileIndex": index + 1,
                    "totalFiles": total,
                    "status": f"Starting {display_file}",
                    "bytesDownloaded": 0,
                    "stalledSeconds": 0,
                })

                queue: asyncio.Queue[dict] = asyncio.Queue()

                def _progress(message: dict) -> None:
                    message["file"] = display_file
                    loop.call_soon_threadsafe(queue.put_nowait, message)

                url = hf_hub_url(
                    repo_id=source["repo_id"],
                    filename=filename,
                    revision=source.get("revision"),
                )
                future = loop.run_in_executor(
                    None,
                    lambda: _download_file_streamed(
                        url=url,
                        filename=filename,
                        dest_dir=str(destinations[source["id"]]),
                        file_index=index + 1,
                        total_files=total,
                        base_percent=base_percent,
                        progress_cb=_progress,
                        control=control,
                        token=hf_token,
                        expected_size=sizes_by_source[source["id"]].get(filename),
                    ),
                )
                while not future.done():
                    try:
                        message = await asyncio.wait_for(queue.get(), timeout=2.0)
                    except asyncio.TimeoutError:
                        continue
                    yield _fmt(message)

                final_size = await future
                _check_download_control(control)
                yield _fmt({
                    "percent": 1 + round((index + 1) / total * 94),
                    "file": display_file,
                    "fileIndex": index + 1,
                    "totalFiles": total,
                    "status": "Downloaded",
                    "bytesDownloaded": final_size,
                    "stalledSeconds": 0,
                })

            yield _fmt({"percent": 100, "status": "done"})
        except DownloadPaused:
            yield _fmt({"paused": True, "status": "paused"})
        except DownloadCancelled:
            for part in model_root.rglob("*.part"):
                part.unlink(missing_ok=True)
            yield _fmt({"cancelled": True, "status": "cancelled"})
        except Exception as exc:
            yield _fmt({"error": str(exc)})
        finally:
            if _download_controls.get(model_id) is control:
                _download_controls.pop(model_id, None)

    return StreamingResponse(stream(), media_type="text/event-stream")


@router.get("/hf-download")
async def hf_download(
    repo_id: str,
    model_id: str,
    skip_prefixes: Optional[str] = None,
    include_prefixes: Optional[str] = None,
    x_hf_token: Optional[str] = Header(default=None),
):
    """
    Streams a HuggingFace Hub model download via SSE.
    Downloads into MODELS_DIR / model_id applying the filtering
    declared in the extension manifest (hf_skip_prefixes / hf_include_prefixes).

    skip_prefixes:    JSON-encoded list of path prefixes to exclude.
    include_prefixes: JSON-encoded list of path prefixes to include (whitelist).
    X-HF-Token:       HuggingFace access token for gated repos (from Electron settings).
                      A HEADER, not a query param: uvicorn logs the full request
                      line to stdout, python-bridge.ts pipes that into runtime.log,
                      and `log:readAll` hands that file to the user for bug
                      reports — the token used to travel all the way there.
    All fall back to the extension's manifest / environment when not supplied.

    SSE format: data: {"percent": 0-100, "file": "...", "status": "..."}
    """
    token = x_hf_token
    import json as _json
    import os
    # Same validation as /hf-download-sources: model_id names one extension node,
    # never `..` or an absolute path (pathlib would drop MODELS_DIR).
    try:
        dest_dir = str(resolve_model_root(registry_module.MODELS_DIR, model_id))
    except (TypeError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc
    # Prefer skip_prefixes passed directly from the client (authoritative, no registry dep)
    if skip_prefixes:
        try:
            skip_list = _json.loads(skip_prefixes)
        except Exception:
            skip_list = []
    else:
        try:
            skip_list = generator_registry.get_manifest(model_id).get("hf_skip_prefixes", [])
        except KeyError:
            skip_list = []

    if include_prefixes:
        try:
            include_list = _json.loads(include_prefixes)
        except Exception:
            include_list = []
    else:
        try:
            include_list = generator_registry.get_manifest(model_id).get("hf_include_prefixes", [])
        except KeyError:
            include_list = []

    # Token: explicit query param > env var > None
    hf_token = token or os.environ.get("HUGGING_FACE_HUB_TOKEN") or os.environ.get("HF_TOKEN") or None
    control = _new_download_control(model_id)

    async def stream():
        loop = asyncio.get_running_loop()

        def _fmt(data: dict) -> str:
            return f"data: {json.dumps(data)}\n\n"

        try:
            yield _fmt({"percent": 0, "status": "Listing repository files..."})
            _check_download_control(control)

            def _list_files():
                return {
                    f: size for f, size in _list_repo_file_sizes(repo_id, None, hf_token).items()
                    if (not include_list or any(f.startswith(p) for p in include_list))
                    if not any(f.startswith(p) for p in skip_list)
                }

            file_sizes = await loop.run_in_executor(None, _list_files)
            files = list(file_sizes)
            total = len(files)

            if total == 0:
                yield _fmt({"error": f"No files found in HuggingFace repo: {repo_id}"})
                return

            yield _fmt({"percent": 1, "status": f"Downloading {total} files..."})

            from huggingface_hub import hf_hub_url

            for i, filename in enumerate(files):
                _check_download_control(control)
                yield _fmt({
                    "percent": 1 + round(i / total * 94),
                    "file": filename,
                    "fileIndex": i + 1,
                    "totalFiles": total,
                    "status": f"Starting {filename}",
                    "bytesDownloaded": 0,
                    "stalledSeconds": 0,
                })

                base_pct = 1 + round(i / total * 94)
                queue: asyncio.Queue[dict] = asyncio.Queue()

                def _progress(msg: dict) -> None:
                    loop.call_soon_threadsafe(queue.put_nowait, msg)

                url = hf_hub_url(repo_id=repo_id, filename=filename)
                dl_future = loop.run_in_executor(
                    None,
                    lambda: _download_file_streamed(
                        url=url,
                        filename=filename,
                        dest_dir=dest_dir,
                        file_index=i + 1,
                        total_files=total,
                        base_percent=base_pct,
                        progress_cb=_progress,
                        control=control,
                        token=hf_token,
                        expected_size=file_sizes.get(filename),
                    ),
                )

                while not dl_future.done():
                    try:
                        msg = await asyncio.wait_for(queue.get(), timeout=2.0)
                    except asyncio.TimeoutError:
                        continue
                    else:
                        yield _fmt(msg)

                final_size = await dl_future
                _check_download_control(control)

                # Reserve 1-95 for file downloads, leave 95-100 for finalisation
                pct = 1 + round((i + 1) / total * 94)
                yield _fmt({
                    "percent": pct,
                    "file": filename,
                    "fileIndex": i + 1,
                    "totalFiles": total,
                    "status": "Downloaded",
                    "bytesDownloaded": final_size,
                    "stalledSeconds": 0,
                })

            yield _fmt({"percent": 100, "status": "done"})

        except DownloadPaused:
            yield _fmt({"paused": True, "status": "paused"})
        except DownloadCancelled:
            # Remove only partial files; completed files are preserved so the
            # next download can resume from where it left off.
            for part in Path(dest_dir).rglob("*.part"):
                part.unlink(missing_ok=True)
            yield _fmt({"cancelled": True, "status": "cancelled"})
        except Exception as exc:
            yield _fmt({"error": str(exc)})
        finally:
            # Only remove the control if it still belongs to this session.
            if _download_controls.get(model_id) is control:
                _download_controls.pop(model_id, None)

    return StreamingResponse(stream(), media_type="text/event-stream")


class IncompleteDownload(OSError):
    """The server closed the stream before the whole file arrived.

    An OSError so the retry loop resumes from the .part file. http.client does
    not raise on a short body (read() returns b"" at EOF), so without this check
    a truncated download was renamed into place and later treated as complete.
    """


def _list_repo_file_sizes(
    repo_id: str, revision: Optional[str], token: Optional[str]
) -> dict[str, Optional[int]]:
    """Every file of a Hugging Face repo with its size in bytes, in one API call."""
    from huggingface_hub import HfApi
    return {
        entry.path: entry.size
        for entry in HfApi().list_repo_tree(
            repo_id, revision=revision, token=token, recursive=True
        )
        # RepoFolder entries have no size; RepoFile entries always do.
        if hasattr(entry, "size")
    }


def _download_file_streamed(
    *,
    url: str,
    filename: str,
    dest_dir: str,
    file_index: int,
    total_files: int,
    base_percent: int,
    progress_cb,
    control: dict[str, threading.Event],
    token: Optional[str] = None,
    expected_size: Optional[int] = None,
) -> int:
    final_path = Path(dest_dir) / filename
    temp_path = final_path.with_suffix(final_path.suffix + ".part")
    final_path.parent.mkdir(parents=True, exist_ok=True)

    if final_path.exists():
        if not final_path.is_file():
            raise RuntimeError(f"Download target is not a regular file: {filename}")
        existing_size = final_path.stat().st_size
        if existing_size > 0 and (expected_size is None or existing_size == expected_size):
            return existing_size
        # Empty, or truncated by an older build: fetch it again.
        final_path.unlink()

    # Explicit token (from caller) > env vars > none
    hf_token = (
        token
        or os.environ.get("HF_TOKEN")
        or os.environ.get("HUGGINGFACE_HUB_TOKEN")
        or os.environ.get("HUGGING_FACE_HUB_TOKEN")
    )
    headers = {"User-Agent": "modly/0.3.1"}
    if hf_token:
        headers["Authorization"] = f"Bearer {hf_token}"

    retries = 3
    backoff = 2.0
    last_error: Exception | None = None

    for attempt in range(1, retries + 1):
        try:
            _check_download_control(control)
            existing_bytes = temp_path.stat().st_size if temp_path.exists() else 0
            if expected_size is not None and existing_bytes > expected_size:
                temp_path.unlink()
                existing_bytes = 0
            if expected_size is not None and existing_bytes == expected_size and existing_bytes > 0:
                temp_path.replace(final_path)
                return existing_bytes
            request_headers = dict(headers)
            request_url = url
            if existing_bytes > 0:
                request_url = _resolve_direct_download_url(url, headers)
                request_headers["Range"] = f"bytes={existing_bytes}-"

            request = Request(request_url, headers=request_headers)
            with urlopen(request, timeout=30) as response:
                resumed = existing_bytes > 0 and getattr(response, "status", None) == 206
                if existing_bytes > 0 and not resumed:
                    temp_path.unlink(missing_ok=True)
                    existing_bytes = 0

                total_bytes = _response_total_bytes(response.headers, existing_bytes if resumed else 0)
                bytes_downloaded = existing_bytes
                last_emit = 0.0
                chunk_size = 1024 * 1024
                mode = "ab" if resumed else "wb"

                progress_cb({
                    "percent": base_percent,
                    "file": filename,
                    "fileIndex": file_index,
                    "totalFiles": total_files,
                    "status": _download_status(bytes_downloaded, total_bytes, attempt, retries, resumed=resumed),
                    "bytesDownloaded": bytes_downloaded,
                    "totalBytes": total_bytes,
                    "stalledSeconds": 0,
                })

                with open(temp_path, mode) as out:
                    while True:
                        _check_download_control(control)
                        try:
                            chunk = response.read(chunk_size)
                        except socket.timeout as exc:
                            raise TimeoutError(f"Timed out while downloading {filename}") from exc

                        if not chunk:
                            break

                        out.write(chunk)
                        bytes_downloaded += len(chunk)

                        now = time.monotonic()
                        if now - last_emit >= 0.5:
                            progress_cb({
                                "percent": base_percent,
                                "file": filename,
                                "fileIndex": file_index,
                                "totalFiles": total_files,
                                "status": _download_status(bytes_downloaded, total_bytes, attempt, retries, resumed=resumed),
                                "bytesDownloaded": bytes_downloaded,
                                "totalBytes": total_bytes,
                                "stalledSeconds": 0,
                            })
                            last_emit = now

            expected_bytes = expected_size if expected_size is not None else total_bytes
            if expected_bytes is not None and bytes_downloaded != expected_bytes:
                if bytes_downloaded > expected_bytes:
                    temp_path.unlink(missing_ok=True)
                raise IncompleteDownload(
                    f"{filename}: received {bytes_downloaded} of {expected_bytes} bytes"
                )
            temp_path.replace(final_path)
            return bytes_downloaded

        except (HTTPError, URLError, TimeoutError, OSError) as exc:
            last_error = exc
            preserved_bytes = temp_path.stat().st_size if temp_path.exists() else 0
            progress_cb({
                "percent": base_percent,
                "file": filename,
                "fileIndex": file_index,
                "totalFiles": total_files,
                "status": f"Retrying after error ({attempt}/{retries})…",
                "bytesDownloaded": preserved_bytes,
                "stalledSeconds": 0,
            })
            if attempt >= retries:
                break
            time.sleep(backoff)
            backoff *= 2

    raise RuntimeError(f"Failed to download {filename}: {last_error}")


def _resolve_direct_download_url(url: str, headers: dict[str, str]) -> str:
    # HEAD request: follows redirects to get the final CDN URL without downloading the body.
    request = Request(url, headers=headers, method="HEAD")
    with urlopen(request, timeout=30) as response:
        return response.geturl()


def _parse_content_length(raw: Optional[str]) -> Optional[int]:
    if not raw:
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


def _download_status(downloaded: int, total: Optional[int], attempt: int, retries: int, resumed: bool = False) -> str:
    prefix = "Resuming…" if resumed and downloaded > 0 else "Downloading…"
    if total and total > 0:
        pct = min(100, round(downloaded / total * 100))
        return f"{prefix} {pct}%"
    if retries > 1 and attempt > 1:
        return f"{prefix} retry {attempt}/{retries}"
    return prefix


def _response_total_bytes(headers, already_downloaded: int) -> Optional[int]:
    content_range = headers.get("Content-Range")
    if content_range and "/" in content_range:
        total_raw = content_range.split("/")[-1].strip()
        try:
            return int(total_raw)
        except (TypeError, ValueError):
            pass

    content_length = _parse_content_length(headers.get("Content-Length"))
    if content_length is None:
        return None
    return already_downloaded + content_length
