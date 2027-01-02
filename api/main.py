"""
Modly FastAPI backend.
Runs locally within the Electron app to provide AI inference endpoints.
"""
import logging
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi import HTTPException

from services.stdio_utf8 import ensure_utf8_stdio
ensure_utf8_stdio()  # must run before any print/logging hits the pipe

from services import api_guard

from routers import generation, model, optimize, status, settings, extensions, export, workflow_runs, agent, llm, image, page_tasks


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup: initialize the registry (instantiates all adapters)
    from services.generator_registry import generator_registry
    generator_registry.initialize()
    # Persisted run history at the workspace root; read per call so a relocated
    # workspace is followed. Loading marks runs a previous backend left running as
    # interrupted.
    import services.generator_registry as registry
    from services.run_history import RUN_HISTORY_FILENAME, run_history
    run_history.start(lambda: registry.WORKSPACE_DIR / RUN_HISTORY_FILENAME)
    yield
    # Shutdown: runs still in flight will never finish
    run_history.stop()
    # Unload all models and stop the local LLM server
    generator_registry.unload_all()
    from services.llm_server import llama_pool
    llama_pool.unload_all(force=True)


class _StatusFilter(logging.Filter):
    def filter(self, record):
        return "/generate/status/" not in record.getMessage()

logging.getLogger("uvicorn.access").addFilter(_StatusFilter())


app = FastAPI(
    title="Modly API",
    version="0.5.2",
    lifespan=lifespan,
)

# Web pages off the API (MODLY_ORIGINS / MODLY_HOSTS), and CORS.
api_guard.configure(app)

app.include_router(status.router)
app.include_router(settings.router)
app.include_router(model.router,      prefix="/model")
app.include_router(generation.router, prefix="/generate")
app.include_router(page_tasks.router, prefix="/page-tasks")
app.include_router(optimize.router,    prefix="/optimize")
app.include_router(extensions.router, prefix="/extensions")
app.include_router(export.router,          prefix="/export")
app.include_router(workflow_runs.router,   prefix="/workflow-runs")
app.include_router(agent.router)
app.include_router(llm.router,             prefix="/llm")
app.include_router(image.router,           prefix="/image")

# Serve generated files from workspace — dynamic so path changes take effect immediately
@app.get("/workspace/{full_path:path}")
async def serve_workspace_file(full_path: str):
    import services.generator_registry as reg
    # Resolve, then check ancestry: an absolute full_path makes pathlib drop
    # WORKSPACE_DIR, and `..` segments (uvicorn decodes %2F) walk out of it.
    file_path = (reg.WORKSPACE_DIR.resolve() / full_path).resolve()
    if not reg.is_within_workspace(file_path) or not file_path.is_file():
        raise HTTPException(status_code=404, detail="File not found")
    return FileResponse(str(file_path))
