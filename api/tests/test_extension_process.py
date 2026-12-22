import io
import json
import platform
import queue
import unittest
import json
import tempfile
from unittest.mock import patch
from pathlib import Path

from services.extension_process import ExtensionProcess, _venv_python


def _make_proc() -> ExtensionProcess:
    return ExtensionProcess(ext_dir=None, manifest={"id": "demo"})  # type: ignore[arg-type]


class ExtensionProcessTests(unittest.TestCase):
    def test_generation_envelope_pins_worker_model_id(self) -> None:
        proc = _make_proc()
        sent = []
        proc._send = sent.append
        proc._receive_generation = lambda *args: Path("result.glb")
        proc._generate_request({"image_b64": ""}, {}, None, None)
        self.assertEqual(sent[0]["model_id"], "demo")

    def test_generate_artifact_sends_typed_scene_without_image_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            workspace = Path(tmp) / "workspace"
            scene = workspace / "Workflows" / "room"
            scene.mkdir(parents=True)
            manifest = scene / "scene-manifest.json"
            manifest.write_text(json.dumps({
                "schema": "modly.scene-manifest.v1", "sceneRoot": ".", "assets": [],
            }))
            proc = _make_proc()
            calls = []
            proc._generate_request = lambda payload, params, progress, cancel: calls.append((payload, params)) or manifest
            with patch("services.generator_registry.WORKSPACE_DIR", workspace):
                result = proc.generate_artifact("scene", manifest, {"quality": "high"})
            self.assertEqual(result, manifest)
            self.assertEqual(calls, [({"input": {"kind": "scene", "path": str(manifest.resolve())}}, {"quality": "high"})])

    def test_read_loop_writes_sentinel_to_own_queue_only(self) -> None:
        proc = _make_proc()

        old_queue: queue.Queue = queue.Queue()
        new_queue: queue.Queue = queue.Queue()
        proc._queue = new_queue

        fake_proc = type("FakeProc", (), {"stdout": io.StringIO("")})()

        proc._read_loop(fake_proc, old_queue)

        self.assertFalse(old_queue.empty())
        self.assertTrue(new_queue.empty())

    def test_stop_kills_and_verifies_subprocess_exit(self) -> None:
        proc = _make_proc()

        class FakeProcess:
            def __init__(self) -> None:
                self.alive = True
                self.kill_called = False
                self.wait_called = False

            def poll(self):
                return None if self.alive else -9

            def kill(self) -> None:
                self.kill_called = True
                self.alive = False

            def wait(self, timeout: float):
                self.wait_called = True
                return -9

        child = FakeProcess()
        proc._proc = child  # type: ignore[assignment]
        proc._loaded = True

        proc.stop()

        self.assertTrue(child.kill_called)
        self.assertTrue(child.wait_called)
        self.assertIsNone(proc._proc)
        self.assertFalse(proc._loaded)

    def test_stop_failure_keeps_live_process_reference_and_raises(self) -> None:
        proc = _make_proc()

        class StuckProcess:
            def poll(self):
                return None

            def kill(self) -> None:
                raise PermissionError("cannot kill")

            def wait(self, timeout: float):
                raise AssertionError("wait must not run after kill failure")

        child = StuckProcess()
        proc._proc = child  # type: ignore[assignment]
        proc._loaded = True

        with self.assertRaisesRegex(RuntimeError, "Could not stop"):
            proc.stop()

        self.assertIs(proc._proc, child)
        self.assertFalse(proc._loaded)


class VenvPythonTests(unittest.TestCase):
    def test_resolves_interpreter_path_for_current_platform(self) -> None:
        result = _venv_python(Path("/tmp/ext"))
        if platform.system() == "Windows":
            self.assertEqual(result, Path("/tmp/ext") / "venv" / "Scripts" / "python.exe")
        else:
            self.assertEqual(result, Path("/tmp/ext") / "venv" / "bin" / "python")


class BuildEnvTests(unittest.TestCase):
    def test_forces_utf8_stdio_on_worker(self) -> None:
        proc = _make_proc()
        env = proc._build_env()
        self.assertEqual(env.get("PYTHONUTF8"), "1")

    def test_sets_worker_model_dir_when_known(self) -> None:
        proc = _make_proc()
        proc.model_dir = Path("/tmp/models/ext/node")
        env = proc._build_env()
        self.assertEqual(env.get("MODEL_DIR"), str(Path("/tmp/models/ext/node")))

    def test_sets_explicit_node_identity_and_shared_weight_dirs(self) -> None:
        proc = ExtensionProcess(
            ext_dir=Path("/tmp/extensions/ext"),
            manifest={"id": "ext/quality", "node_id": "quality"},
        )
        proc.model_dir = Path("/tmp/models/ext/quality")
        proc.shared_model_dirs = {"base": Path("/tmp/models/ext/_shared/base")}

        env = proc._build_env()

        self.assertEqual(env["MODEL_ID"], "ext/quality")
        self.assertEqual(env["MODEL_NODE_ID"], "quality")
        self.assertEqual(
            json.loads(env["SHARED_MODEL_DIRS"]),
            {"base": str(Path("/tmp/models/ext/_shared/base"))},
        )

    def test_strips_hf_tokens_from_worker_env(self) -> None:
        import os
        from unittest import mock

        proc = _make_proc()
        with mock.patch.dict(
            os.environ,
            {
                "HF_TOKEN": "hf_secret_token",
                "HUGGING_FACE_HUB_TOKEN": "hf_hub_secret_token",
                "HUGGINGFACE_HUB_TOKEN": "hf_legacy_secret_token",
            },
            clear=False,
        ):
            env = proc._build_env()
        self.assertNotIn("HF_TOKEN", env)
        self.assertNotIn("HUGGING_FACE_HUB_TOKEN", env)
        self.assertNotIn("HUGGINGFACE_HUB_TOKEN", env)


class GatedExtensionDownloadTests(unittest.TestCase):
    def test_registry_downloads_gated_hf_repo_host_side_before_worker_load(self) -> None:
        import os
        import sys
        import types
        from unittest import mock
        from services.generator_registry import GeneratorRegistry

        with tempfile.TemporaryDirectory() as tmp:
            model_dir = Path(tmp) / "models" / "gated" / "generate"
            manifest = {
                "id": "gated/generate",
                "name": "Gated Model",
                "hf_repo": "org/gated-model",
                "hf_skip_prefixes": ["unused/"],
                "download_check": "weights.safetensors",
            }
            proc = ExtensionProcess(ext_dir=Path(tmp) / "ext", manifest=manifest)
            proc.model_dir = model_dir

            events: list[str] = []
            seen_download_kwargs: dict = {}

            def fake_snapshot_download(**kwargs):
                seen_download_kwargs.update(kwargs)
                if kwargs.get("token") != "hf_gated_secret":
                    raise RuntimeError("401 Client Error: Unauthorized for gated repo")
                events.append("download")
                local_dir = Path(kwargs["local_dir"])
                local_dir.mkdir(parents=True, exist_ok=True)
                (local_dir / "weights.safetensors").write_bytes(b"ok")

            fake_hub = types.ModuleType("huggingface_hub")
            fake_hub.snapshot_download = fake_snapshot_download  # type: ignore[attr-defined]

            worker_env_at_load: dict = {}

            def fake_load() -> None:
                events.append("load")
                self.assertTrue(proc.is_downloaded())
                worker_env_at_load.update(proc._build_env())
                proc._loaded = True

            proc.load = fake_load  # type: ignore[method-assign]

            registry = GeneratorRegistry()
            registry._generators = {"gated/generate": proc}
            registry._manifests = {"gated/generate": manifest}

            with (
                mock.patch.dict(
                    os.environ,
                    {
                        "HF_TOKEN": "hf_gated_secret",
                        "HUGGING_FACE_HUB_TOKEN": "hf_gated_secret",
                    },
                    clear=False,
                ),
                mock.patch.dict(sys.modules, {"huggingface_hub": fake_hub}),
            ):
                loaded = registry.get_ready_generator("gated/generate")

            self.assertIs(loaded, proc)
            self.assertEqual(events, ["download", "load"])
            self.assertEqual(seen_download_kwargs["repo_id"], "org/gated-model")
            self.assertEqual(seen_download_kwargs["local_dir"], str(model_dir))
            self.assertEqual(seen_download_kwargs["token"], "hf_gated_secret")
            self.assertIn("unused/", seen_download_kwargs["ignore_patterns"])
            self.assertNotIn("HF_TOKEN", worker_env_at_load)
            self.assertNotIn("HUGGING_FACE_HUB_TOKEN", worker_env_at_load)
            self.assertNotIn("HUGGINGFACE_HUB_TOKEN", worker_env_at_load)

    def test_registry_skips_host_download_when_extension_has_no_hf_repo(self) -> None:
        from services.generator_registry import GeneratorRegistry

        with tempfile.TemporaryDirectory() as tmp:
            manifest = {"id": "custom/generate", "name": "Custom Loader"}
            proc = ExtensionProcess(ext_dir=Path(tmp) / "ext", manifest=manifest)
            proc.model_dir = Path(tmp) / "models" / "custom" / "generate"

            downloaded_called = False
            load_called = False

            def fail_download() -> None:
                nonlocal downloaded_called
                downloaded_called = True
                raise AssertionError("_auto_download should not run without hf_repo")

            def fake_load() -> None:
                nonlocal load_called
                load_called = True
                proc._loaded = True

            proc._auto_download = fail_download  # type: ignore[method-assign]
            proc.load = fake_load  # type: ignore[method-assign]

            registry = GeneratorRegistry()
            registry._generators = {"custom/generate": proc}
            registry._manifests = {"custom/generate": manifest}

            registry.get_ready_generator("custom/generate")
            self.assertFalse(downloaded_called)
            self.assertTrue(load_called)


class MissingModuleExtractionTests(unittest.TestCase):
    def test_extracts_module_name_from_message(self) -> None:
        proc = _make_proc()
        name = proc._extract_missing_module({"message": "No module named 'PIL'"})
        self.assertEqual(name, "PIL")

    def test_extracts_module_name_from_traceback(self) -> None:
        proc = _make_proc()
        name = proc._extract_missing_module(
            {"message": "boom", "traceback": "...\nModuleNotFoundError: No module named \"numpy\"\n"}
        )
        self.assertEqual(name, "numpy")

    def test_returns_none_when_no_missing_module(self) -> None:
        proc = _make_proc()
        self.assertIsNone(proc._extract_missing_module({"message": "some other error"}))


class AutoRepairPackageTests(unittest.TestCase):
    """Safety: only known modules map to a package; never guess arbitrary names."""

    def test_maps_known_module_to_package(self) -> None:
        proc = _make_proc()
        self.assertEqual(proc._resolve_auto_repair_package("PIL"), "Pillow")

    def test_maps_known_module_via_root_package(self) -> None:
        proc = _make_proc()
        self.assertEqual(proc._resolve_auto_repair_package("PIL.Image"), "Pillow")

    def test_returns_none_for_unknown_module(self) -> None:
        proc = _make_proc()
        self.assertIsNone(proc._resolve_auto_repair_package("totally_unknown_pkg"))


class StderrDecodingTests(unittest.TestCase):
    """tqdm draws partial blocks with U+258D/U+258F, whose UTF-8 bytes are
    undefined in cp1252. Decoding the child's pipes with the locale codec killed
    _stderr_loop mid-run; nothing then drained stderr and the child blocked
    forever on write once the pipe filled (a 3D generation froze at 80%)."""

    def test_tqdm_partial_blocks_survive_the_loop(self) -> None:
        proc = _make_proc()
        bar = "Volume Decoding:   1%|█▍▏| 123/13827\r"
        fake_proc = type("FakeProc", (), {"stderr": io.StringIO(bar)})()

        proc._stderr_loop(fake_proc)  # must not raise

    def test_child_is_told_to_write_utf8(self) -> None:
        proc = _make_proc()
        self.assertEqual(proc._build_env().get("PYTHONIOENCODING"), "utf-8")


class RecvTests(unittest.TestCase):
    def test_returns_message_from_queue(self) -> None:
        proc = _make_proc()
        proc._queue.put({"type": "ready"})
        self.assertEqual(proc._recv(timeout=1.0), {"type": "ready"})

    def test_none_sentinel_raises_runtime_error(self) -> None:
        proc = _make_proc()
        proc._queue.put(None)
        with self.assertRaises(RuntimeError):
            proc._recv(timeout=1.0)

    def test_empty_queue_raises_timeout_error(self) -> None:
        proc = _make_proc()
        with self.assertRaises(TimeoutError):
            proc._recv(timeout=0.05)


class GenerateErrorLoadedFlagTests(unittest.TestCase):
    """
    Issue #239: a generation that fails during lazy texture setup leaves the
    worker without a model. If _loaded stays True, GeneratorRegistry.get_active()
    skips load() forever and every later run reuses the broken worker.
    """

    def _failing_generate(self, error_msg: dict) -> ExtensionProcess:
        proc = _make_proc()
        proc._loaded = True
        proc._send = lambda msg: None  # type: ignore[assignment]
        proc._queue.put(error_msg)
        with self.assertRaises(RuntimeError):
            proc.generate(b"", {})
        return proc

    def test_clears_loaded_when_worker_reports_model_lost(self) -> None:
        proc = self._failing_generate(
            {"type": "error", "message": "No module named 'xatlas'", "loaded": False}
        )
        self.assertFalse(proc._loaded)

    def test_keeps_loaded_when_worker_still_has_its_model(self) -> None:
        proc = self._failing_generate(
            {"type": "error", "message": "bad input image", "loaded": True}
        )
        self.assertTrue(proc._loaded)

    def test_keeps_loaded_when_worker_reports_no_state(self) -> None:
        proc = self._failing_generate({"type": "error", "message": "boom"})
        self.assertTrue(proc._loaded)

    def test_error_still_propagates_the_original_cause(self) -> None:
        proc = _make_proc()
        proc._loaded = True
        proc._send = lambda msg: None  # type: ignore[assignment]
        proc._queue.put(
            {"type": "error", "message": "short", "traceback": "full traceback here",
             "loaded": False}
        )
        with self.assertRaises(RuntimeError) as ctx:
            proc.generate(b"", {})
        self.assertIn("full traceback here", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
