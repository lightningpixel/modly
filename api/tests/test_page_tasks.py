import asyncio
import io
import json
import tempfile
import unittest
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

import routers.generation as generation
import routers.page_tasks as page_tasks
import services.generator_registry as registry
from services.page_tasks import check_image, check_params, check_prompt, describe_params, page_input

SCHEMA = [
    {"id": "steps", "type": "int", "default": 25, "min": 1, "max": 50},
    {"id": "ratio", "type": "float", "default": 0.85, "min": 0.5, "max": 1.0},
    {"id": "size", "type": "select", "default": 512, "options": [{"value": 512, "label": "Low"}, {"value": 1, "label": "One"}]},
    {"id": "free", "type": "int", "default": 9000},
    {"id": "out_dir", "type": "string", "default": ""},
]


def png(width=4, height=4, kind="PNG") -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (width, height)).save(out, kind)
    return out.getvalue()


class PageTaskRulesTests(unittest.TestCase):
    def test_a_page_sets_declared_numbers_and_choices_only(self) -> None:
        self.assertEqual(
            check_params(SCHEMA, {"steps": 50, "ratio": 1, "size": 512}),
            {"steps": 50, "ratio": 1, "size": 512, "free": 9000, "out_dir": ""},
        )
        for bad in (
            {"out_dir": "C:/Windows"}, {"mesh_path": "a.glb"}, {"extra_image_paths": ["a"]},
            {"steps": 51}, {"steps": 2.0}, {"steps": True}, {"steps": "5"}, {"ratio": float("nan")},
            {"ratio": float("inf")}, {"size": True}, {"size": 512.0}, {"size": 2048}, {"size": [512]},
            {"free": 9001}, {"free": 10**400},
        ):
            with self.subTest(bad=str(bad)[:40]), self.assertRaises(ValueError):
                check_params(SCHEMA, bad)
        with self.assertRaises(ValueError):
            check_params(SCHEMA, [])

    def test_a_page_does_not_see_the_settings_it_cannot_change(self) -> None:
        self.assertEqual([p["id"] for p in describe_params(SCHEMA)], ["steps", "ratio", "size", "free"])

    def test_only_complete_images_of_a_reasonable_size_pass(self) -> None:
        for kind in ("PNG", "JPEG", "WEBP"):
            check_image(png(kind=kind))
        noise = Image.effect_noise((64, 64), 50)
        out = io.BytesIO()
        noise.save(out, "PNG")
        for bad in (b"", b"<svg/>", png(kind="GIF"), png(8193, 1), out.getvalue()[:600], b"\0" * (20 * 1024 * 1024 + 1)):
            with self.subTest(size=len(bad)), self.assertRaises(ValueError):
                check_image(bad)

    def test_only_models_that_take_one_image_or_one_text_are_offered(self) -> None:
        self.assertEqual(page_input({"input": "image", "inputs": None}), "image")
        self.assertEqual(page_input({"inputs": [{"type": "image"}]}), "image")
        self.assertEqual(page_input({"input": "text"}), "text")
        for manifest in ({"input": "mesh"}, {"inputs": ["text", "text"]}, {"inputs": ["image", "mesh"]}, {"output": "scene"}):
            self.assertIsNone(page_input(manifest))

    def test_a_prompt_is_one_visible_line(self) -> None:
        self.assertEqual(check_prompt(" a\r\nred\x00\x1b\u202e\u200b house "), "a red house")
        for bad in ("", " \n\u200b", "a" * 2001):
            with self.assertRaises(ValueError):
                check_prompt(bad)


class _Generator:
    def __init__(self) -> None:
        self.outputs_dir = None
        self.calls = []

    def generate(self, image_bytes, params, progress_cb, cancel_event=None):
        self.calls.append(params)
        out = Path(self.outputs_dir) / "model.glb"
        out.write_bytes(b"glb")
        return out


class _Registry:
    def __init__(self) -> None:
        self.gen = _Generator()
        self.downloaded = True
        self._manifests = {
            "gen3d/generate": {"name": "Gen 3D", "input": "image", "params_schema": SCHEMA},
            "gen3d/refine": {"name": "Refine", "inputs": ["image", "mesh"]},
            "gen3d/text": {"name": "Text", "input": "text", "params_schema": SCHEMA},
            "other/generate": {"name": "Other", "input": "image"},
        }

    def get_manifest(self, model_id):
        return self._manifests[model_id]

    def get_generator(self, model_id):
        return self.gen

    activate_ready_generator = get_generator

    def model_status(self, model_id):
        return {"name": "Gen 3D", "downloaded": self.downloaded, "loaded": True}

    def assert_weight_variant_installed(self, params, model_id=None):
        pass


class PageTaskRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        self._prev = (generation.generator_registry, page_tasks.generator_registry, registry.WORKSPACE_DIR, page_tasks._turn)
        self._tmp = tempfile.TemporaryDirectory()
        self.registry = _Registry()
        generation.generator_registry = page_tasks.generator_registry = self.registry
        registry.WORKSPACE_DIR = Path(self._tmp.name)
        page_tasks._turn = asyncio.Lock()
        page_tasks._decoding = asyncio.Lock()
        app = FastAPI()
        app.include_router(page_tasks.router, prefix="/page-tasks")
        app.include_router(generation.router, prefix="/generate")
        self.client = TestClient(app)

    def tearDown(self) -> None:
        generation.generator_registry, page_tasks.generator_registry, registry.WORKSPACE_DIR, page_tasks._turn = self._prev
        for store in (generation._jobs, generation._cancel_events, generation._cancelled, generation._completed_at, page_tasks._started):
            store.clear()
        self._tmp.cleanup()

    def _start(self, model="gen3d/generate", params=None, image=None, by="voxel"):
        return self.client.post(
            "/page-tasks", files={"image": ("image", image or png())},
            data={"model_id": model, "requested_by": by, "params": json.dumps(params or {})},
        )

    def test_a_result_lands_in_the_pages_own_folder(self) -> None:
        job_id = self._start(params={"steps": 3}).json()["job_id"]
        job = self.client.get(f"/generate/status/{job_id}").json()
        self.assertEqual((job["status"], job["output_url"]), ("done", "/workspace/Exports/voxel/model.glb"))
        self.assertEqual(self.registry.gen.calls[0]["steps"], 3)
        self.assertEqual(page_tasks._started, set())

    def test_a_prompt_reaches_a_text_model_and_no_other_setting(self) -> None:
        def start(model, **data):
            return self.client.post("/page-tasks", data={"model_id": model, "requested_by": "voxel", **data})
        self.assertEqual(start("gen3d/text", prompt="a house").status_code, 200)
        params = self.registry.gen.calls[0]
        self.assertEqual((params["prompt"], params["text"], params["out_dir"]), ("a house", "a house", ""))
        self.assertEqual(start("gen3d/text").status_code, 400)
        self.assertEqual(start("gen3d/generate", prompt="a house").status_code, 400)
        self.assertEqual(start("gen3d/text", prompt="a", params='{"prompt": "b"}').status_code, 400)
        self.assertEqual(self._start(model="gen3d/text").status_code, 400)
        self.assertEqual(len(self.registry.gen.calls), 1)

    def test_refusals(self) -> None:
        self.assertEqual(self._start(by="../up").status_code, 400)
        self.assertEqual(self._start(model="gone").status_code, 400)
        self.assertEqual(self._start(model="gen3d/refine").status_code, 400)
        self.assertEqual(self._start(params={"mesh_path": "C:/a"}).status_code, 400)
        self.assertEqual(self._start(image=b"text").status_code, 400)
        self.registry.downloaded = False
        self.assertEqual(self._start().status_code, 409)
        self.assertEqual(self.registry.gen.calls, [])

    def test_ten_tasks_wait_at_most_and_a_cancelled_one_frees_its_place(self) -> None:
        for n in range(11):
            generation._jobs[str(n)] = generation.JobStatus(job_id=str(n), status="pending")
            page_tasks._started.add(str(n))
        self.assertEqual(self._start().status_code, 429)
        self.client.post("/generate/cancel/5")
        self.assertEqual(self._start().status_code, 200)

    def test_a_task_cancelled_while_it_waits_never_runs(self) -> None:
        generation._jobs["a"] = generation.JobStatus(job_id="a", status="cancelled")
        asyncio.run(page_tasks._run("a", b"", {}, "Exports/voxel", "gen3d/generate"))
        asyncio.run(page_tasks._run("purged", b"", {}, "Exports/voxel", "gen3d/generate"))
        self.assertEqual(self.registry.gen.calls, [])

    def test_a_page_is_offered_the_models_of_its_own_list(self) -> None:
        models = self.client.get("/page-tasks/models", params={"extensions": "gen3d"}).json()
        self.assertEqual([(m["id"], m["ready"]) for m in models], [("gen3d/generate", True), ("gen3d/text", True)])


if __name__ == "__main__":
    unittest.main()
