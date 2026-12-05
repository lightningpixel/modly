"""Routes that take a path or an id from the request must stay inside their root.

Regression tests for GHSA-g855-c29g-5f74, GHSA-484j-84vg-4hq4 and the Python
findings of GHSA-qxfr-hj5v-p352: an absolute path (pathlib then drops the base),
a `..` segment or a backslash segment on Windows must never leave the folder
the route serves from or writes to.
"""
import asyncio
import tempfile
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from fastapi import HTTPException
from fastapi.responses import FileResponse, StreamingResponse

import main
import routers.extensions as extensions_router
import routers.model as model_router
import routers.optimize as optimize_router
import services.generator_registry as registry
from services import imported_sources


class _TempLayout(unittest.TestCase):
    """A workspace, a models folder and an extensions folder, plus a file outside them."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="modly-containment-")
        self.root = Path(self._tmp.name).resolve()
        self.workspace = self.root / "workspace"
        self.models = self.root / "models"
        self.extensions = self.root / "extensions"
        for folder in (self.workspace, self.models, self.extensions):
            folder.mkdir()
        self.outside = self.root / "outside"
        self.outside.mkdir()
        self.secret = self.outside / "secret.glb"
        self.secret.write_bytes(b"secret")
        self.inside = self.workspace / "Default" / "mesh.glb"
        self.inside.parent.mkdir()
        self.inside.write_bytes(b"mesh")

        self._saved = (registry.WORKSPACE_DIR, registry.MODELS_DIR, registry.EXTENSIONS_DIR)
        registry.WORKSPACE_DIR = self.workspace
        registry.MODELS_DIR = self.models
        registry.EXTENSIONS_DIR = self.extensions
        imported_sources.clear()

    def tearDown(self) -> None:
        registry.WORKSPACE_DIR, registry.MODELS_DIR, registry.EXTENSIONS_DIR = self._saved
        imported_sources.clear()
        model_router._download_controls.clear()
        self._tmp.cleanup()

    def assertHttpError(self, status: int, call) -> None:
        with self.assertRaises(HTTPException) as ctx:
            result = call()
            if asyncio.iscoroutine(result):
                asyncio.run(result)
        self.assertEqual(ctx.exception.status_code, status)


class WorkspaceRouteTests(_TempLayout):
    def serve(self, full_path: str):
        return asyncio.run(main.serve_workspace_file(full_path))

    def test_serves_a_file_inside_the_workspace(self) -> None:
        response = self.serve("Default/mesh.glb")
        self.assertIsInstance(response, FileResponse)
        self.assertEqual(Path(response.path).resolve(), self.inside)

    def test_refuses_an_absolute_path(self) -> None:
        self.assertHttpError(404, lambda: self.serve(str(self.secret)))

    def test_refuses_dot_dot_traversal(self) -> None:
        self.assertHttpError(404, lambda: self.serve("../outside/secret.glb"))

    def test_refuses_backslash_traversal(self) -> None:
        self.assertHttpError(404, lambda: self.serve("..\\outside\\secret.glb"))

    def test_refuses_a_sibling_folder_sharing_the_prefix(self) -> None:
        sibling = self.root / "workspace-other"
        sibling.mkdir()
        (sibling / "x.glb").write_bytes(b"x")
        self.assertHttpError(404, lambda: self.serve("../workspace-other/x.glb"))


class ServeFileRouteTests(_TempLayout):
    def test_serves_a_registered_import_outside_the_workspace(self) -> None:
        imported_sources.register(self.secret, self.secret)
        response = optimize_router.serve_file(str(self.secret))
        self.assertIsInstance(response, FileResponse)

    def test_serves_a_glb_inside_the_workspace(self) -> None:
        response = optimize_router.serve_file(str(self.inside))
        self.assertIsInstance(response, FileResponse)

    def test_refuses_a_glb_that_was_never_imported(self) -> None:
        self.assertHttpError(404, lambda: optimize_router.serve_file(str(self.secret)))

    def test_refuses_traversal_out_of_the_workspace(self) -> None:
        escaped = str(self.workspace / ".." / "outside" / "secret.glb")
        self.assertHttpError(404, lambda: optimize_router.serve_file(escaped))

    def test_an_imported_splat_can_be_served(self) -> None:
        splat = self.outside / "scan.splat"
        splat.write_bytes(b"\0" * 32)
        result = asyncio.run(optimize_router.import_mesh_by_path(
            optimize_router.ImportByPathRequest(path=str(splat)),
        ))
        served = parse_qs(urlsplit(result["url"]).query)["path"][0]
        response = optimize_router.serve_file(served)
        self.assertIsInstance(response, FileResponse)


class HfDownloadModelIdTests(_TempLayout):
    def download(self, model_id: str):
        return asyncio.run(model_router.hf_download(
            repo_id="org/repo",
            model_id=model_id,
            skip_prefixes="[]",
            include_prefixes="[]",
            x_hf_token=None,
        ))

    def test_accepts_an_extension_node_id(self) -> None:
        self.assertIsInstance(self.download("my-ext/generate"), StreamingResponse)

    def test_refuses_dot_dot_into_the_extensions_folder(self) -> None:
        self.assertHttpError(400, lambda: self.download("../extensions/pwn"))

    def test_refuses_an_absolute_model_id(self) -> None:
        self.assertHttpError(400, lambda: self.download(str(self.outside)))

    def test_refuses_a_backslash_model_id(self) -> None:
        self.assertHttpError(400, lambda: self.download("my-ext\\..\\..\\outside"))


class ExtensionSetupIdTests(_TempLayout):
    def setup_ext(self, ext_id: str):
        return extensions_router.setup_extension(ext_id)

    def test_refuses_the_parent_folder(self) -> None:
        self.assertHttpError(400, lambda: self.setup_ext(".."))

    def test_refuses_a_backslash_traversal(self) -> None:
        self.assertHttpError(400, lambda: self.setup_ext("..\\outside"))

    def test_refuses_an_absolute_path(self) -> None:
        self.assertHttpError(400, lambda: self.setup_ext(str(self.outside)))

    def test_refuses_an_internal_staging_folder(self) -> None:
        (self.extensions / ".modly-staging-x-1").mkdir()
        self.assertHttpError(400, lambda: self.setup_ext(".modly-staging-x-1"))

    def test_unknown_extension_is_still_404(self) -> None:
        self.assertHttpError(404, lambda: self.setup_ext("not-installed"))


if __name__ == "__main__":
    unittest.main()
