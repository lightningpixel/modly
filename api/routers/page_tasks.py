"""Model runs started by extension pages.

Called by Electron's main process only (electron/main/extension-page-tasks.ts),
which knows which page asks, checks its manifest and asks the user. Status and
cancellation go through the routes of every generation, /generate/status and
/generate/cancel.
"""
import asyncio
import base64
import json
import threading
import uuid
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, File, Form, HTTPException, UploadFile

from routers import generation
from schemas.generation import JobStatus
from services.generator_registry import generator_registry, is_safe_extension_id
from services.page_tasks import (
    MAX_IMAGE_BYTES, check_image, check_params, check_prompt, describe_params, page_input,
)

router = APIRouter(tags=["page-tasks"])

MAX_WAITING = 10
# A text model ignores the image, which every generation has: one transparent pixel.
NO_IMAGE = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)

# One page run at a time. The others wait here and not in the generation worker's
# queue, so that the user's own generations come right after the current run.
_turn = asyncio.Lock()
# One image decoded at a time: a large one takes hundreds of MB.
_decoding = asyncio.Lock()
_started: set[str] = set()


def _unfinished() -> int:
    jobs = (generation._jobs.get(job_id) for job_id in _started)
    return sum(job is not None and job.status in ("pending", "running") for job in jobs)


def _is_pending(job_id: str) -> bool:
    job = generation._jobs.get(job_id)
    return job is not None and job.status == "pending"


@router.get("/models")
async def page_models(extensions: str):
    """The models of ``extensions`` (comma separated ids) a page can run."""
    wanted = set(extensions.split(","))

    def describe() -> list[dict]:
        models = []
        # Snapshot: a concurrent reload() may clear the dicts.
        for model_id, manifest in list(generator_registry._manifests.items()):
            if model_id.split("/", 1)[0] not in wanted or page_input(manifest) is None:
                continue
            try:
                ready = generator_registry.model_status(model_id)["downloaded"]
            except (KeyError, ValueError):
                ready = False
            models.append({
                "id": model_id,
                "name": manifest.get("name", model_id),
                "input": page_input(manifest),
                "ready": ready,
                "params": describe_params(manifest.get("params_schema") or []),
            })
        return models

    return await asyncio.to_thread(describe)


@router.post("")
async def start_page_task(
    background_tasks: BackgroundTasks,
    model_id: str = Form(...),
    requested_by: str = Form(...),
    params: str = Form("{}"),
    image: Optional[UploadFile] = File(None),
    prompt: Optional[str] = Form(None),
):
    if not is_safe_extension_id(requested_by):
        raise HTTPException(400, "Invalid extension id")
    try:
        manifest = generator_registry.get_manifest(model_id)
        generator_registry.get_generator(model_id)
    except (KeyError, ValueError) as exc:
        raise HTTPException(400, "This model is not available") from exc
    kind = page_input(manifest)
    if kind is None:
        raise HTTPException(400, "Pages can only run models that turn one image or a text into a mesh")
    if (image is None) != (kind == "text") or (prompt is None) != (kind == "image"):
        raise HTTPException(400, "This model takes " + ("an image only" if kind == "image" else "a prompt only"))
    try:
        full_params = check_params(manifest.get("params_schema") or [], json.loads(params))
        if kind == "text":
            data, inputs = NO_IMAGE, {"text": check_prompt(prompt)}
            # Both names exist among the models, as in the workflows.
            full_params |= {"prompt": inputs["text"], "text": inputs["text"]}
        else:
            data, inputs = await image.read(MAX_IMAGE_BYTES + 1), {"image": "image"}
            async with _decoding:
                await asyncio.to_thread(check_image, data)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    status = await asyncio.to_thread(generator_registry.model_status, model_id)
    if not status["downloaded"]:
        raise HTTPException(409, f'The weights of {status["name"]} are not installed')
    try:
        generator_registry.assert_weight_variant_installed(full_params, model_id)
    except RuntimeError as exc:
        raise HTTPException(409, str(exc)) from exc

    # No await from here on: two requests cannot both take the last place.
    if _unfinished() > MAX_WAITING:
        raise HTTPException(429, f"{MAX_WAITING} page tasks are already waiting: try again later")
    job_id = str(uuid.uuid4())
    _started.add(job_id)
    generation._purge_old_jobs()
    generation._jobs[job_id] = JobStatus(job_id=job_id, status="pending", step="Waiting for its turn")
    generation._cancel_events[job_id] = threading.Event()
    # Where the page's own files go, so it can read the result and its size counts as the page's.
    collection = f"Exports/{requested_by}"
    generation.record_job_filed(
        job_id, model_id, inputs, full_params, collection, requested_by=requested_by
    )
    background_tasks.add_task(
        _run, job_id, data,
        {"remesh": "none", "enable_texture": False, "texture_resolution": 1024, **full_params},
        collection, model_id,
    )
    return {"job_id": job_id}


async def _run(job_id: str, image: bytes, params: dict, collection: str, model_id: str) -> None:
    try:
        async with _turn:
            # Cancelled while it waited, and maybe purged since.
            if _is_pending(job_id):
                await generation._run_generation(job_id, image, params, collection, "mesh", model_id)
    finally:
        _started.discard(job_id)
