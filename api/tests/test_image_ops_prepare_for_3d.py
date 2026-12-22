import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

import services.generator_registry as registry
from services.image_ops import ImageOpContext, ImageOpInputError, ImageOpNotReadyError, image_ops_registry
from services.image_ops import birefnet, framing
from services.image_ops.requirements import BIREFNET_LITE

_real_find_spec = importlib.util.find_spec


def _open(path: Path) -> Image.Image:
    with Image.open(path) as image:
        image.load()
        return image


def _visible_box(image: Image.Image) -> tuple[int, int, int, int]:
    return framing.subject_bbox(np.asarray(image.getchannel("A")))


class _Input:
    def __init__(self, name: str) -> None:
        self.name = name


class _OffCenterSubjectSession:
    """Fake BiRefNet session marking an off-center subject in the top-left quadrant."""

    def get_inputs(self):
        return [_Input("input_image")]

    def run(self, output_names, feeds):
        logits = np.full((1, 1, birefnet.INPUT_SIZE, birefnet.INPUT_SIZE), -8.0, dtype=np.float32)
        # Subject occupies [64:320, 128:384] in 1024x1024 model space (off-center).
        logits[..., 64:320, 128:384] = 8.0
        return [logits]


class FramingHelpersTests(unittest.TestCase):
    def test_native_square_size_keeps_subject_unscaled_with_margin(self) -> None:
        self.assertEqual(framing.native_square_size((20, 10, 100, 50), 10), 100)
        self.assertEqual(framing.native_square_size((0, 0, 80, 40), 0), 80)

    def test_resize_long_edge_preserves_aspect_ratio_and_alpha(self) -> None:
        rgb = Image.new("RGB", (400, 200), (10, 20, 30))
        resized = framing.resize_long_edge(rgb, 1024)
        self.assertEqual((resized.mode, resized.size), ("RGB", (1024, 512)))

        rgba = Image.new("RGBA", (200, 400), (0, 0, 0, 0))
        rgba.paste((255, 255, 255, 255), (40, 80, 160, 320))
        resized_rgba = framing.resize_long_edge(rgba, 512)
        self.assertEqual((resized_rgba.mode, resized_rgba.size), ("RGBA", (256, 512)))
        self.assertEqual(resized_rgba.getpixel((0, 0))[3], 0)


class PrepareFor3DTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.workspace = root / "workspace"
        self.workspace.mkdir()
        self.models = root / "models"
        self._patches = [
            patch.object(registry, "WORKSPACE_DIR", self.workspace),
            patch.object(registry, "MODELS_DIR", self.models),
            patch.object(birefnet, "session_cache", birefnet.SessionCache(lambda _path: _OffCenterSubjectSession())),
        ]
        for p in self._patches:
            p.start()
        self.context = ImageOpContext(workspace_dir=self.workspace)

    def tearDown(self) -> None:
        for p in reversed(self._patches):
            p.stop()
        self._tmp.cleanup()

    def _mark_birefnet_ready(self) -> None:
        BIREFNET_LITE.path.parent.mkdir(parents=True, exist_ok=True)
        with open(BIREFNET_LITE.path, "wb") as handle:
            handle.truncate(BIREFNET_LITE.size)
        p = patch(
            "importlib.util.find_spec",
            side_effect=lambda name, *a: object() if name == "onnxruntime" else _real_find_spec(name, *a),
        )
        p.start()
        self._patches.append(p)

    def _save(self, image: Image.Image, name: str) -> Path:
        path = self.workspace / name
        image.save(path)
        return path

    def test_one_click_default_produces_centered_square_cutout_and_mask(self) -> None:
        self._mark_birefnet_ready()
        photo = self._save(Image.new("RGB", (320, 240), (180, 90, 40)), "cluttered.jpg")

        result = image_ops_registry.run("prepare_for_3d", photo, {}, self.context)

        self.assertRegex(result.path.name, r"^cluttered-prepared-\d{8}-\d{6}-[0-9a-f]{6}\.png$")
        self.assertIsNotNone(result.mask_path)
        self.assertRegex(result.mask_path.name, r"^cluttered-mask-\d{8}-\d{6}-[0-9a-f]{6}\.png$")
        self.assertEqual(result.details["steps"], ["remove_background", "auto_frame", "resize"])

        out = _open(result.path)
        mask = _open(result.mask_path)
        self.assertEqual((out.mode, out.size), ("RGBA", (1024, 1024)))
        self.assertEqual((mask.mode, mask.size), ("L", (1024, 1024)))
        np.testing.assert_array_equal(np.asarray(mask), np.asarray(out.getchannel("A")))

        # Subject is centered with ~10% margin on the longer side.
        left, top, right, bottom = _visible_box(out)
        margin = round(1024 * 0.10)
        self.assertLessEqual(abs(left - margin), 2)
        self.assertLessEqual(abs((1024 - right) - margin), 2)
        self.assertLessEqual(abs(top - (1024 - bottom)), 2)

        # Only the single prepared image + its mask are written (no intermediate files).
        self.assertEqual(len(list((self.workspace / "Images").iterdir())), 2)

    def test_turning_off_remove_background_skips_model_requirements(self) -> None:
        # Neither onnxruntime nor BiRefNet-lite is ready, yet remove_background=False works.
        op = image_ops_registry.get("prepare_for_3d")
        self.assertEqual(op.missing({"remove_background": False}), [])
        self.assertIn("model", op.missing({"remove_background": True}))

        cutout = Image.new("RGBA", (300, 200), (0, 0, 0, 0))
        cutout.paste((200, 40, 40, 255), (20, 10, 100, 50))
        path = self._save(cutout, "cutout.png")

        result = image_ops_registry.run(
            "prepare_for_3d",
            path,
            {"remove_background": False, "auto_frame": True, "resize": True, "size": 512, "margin": 10},
            self.context,
        )
        self.assertIsNone(result.mask_path)
        self.assertEqual(result.details["steps"], ["auto_frame", "resize"])
        out = _open(result.path)
        self.assertEqual((out.mode, out.size), ("RGBA", (512, 512)))

        # With remove_background=True (default), missing requirements still raise ImageOpNotReadyError.
        with self.assertRaises(ImageOpNotReadyError):
            image_ops_registry.run("prepare_for_3d", path, {}, self.context)

    def test_auto_frame_without_resize_keeps_subject_at_native_scale(self) -> None:
        cutout = Image.new("RGBA", (300, 200), (0, 0, 0, 0))
        cutout.paste((20, 180, 60, 255), (10, 20, 90, 60))  # 80x40 subject
        path = self._save(cutout, "native.png")

        result = image_ops_registry.run(
            "prepare_for_3d",
            path,
            {"remove_background": False, "auto_frame": True, "resize": False, "margin": 10},
            self.context,
        )
        self.assertEqual(result.details["steps"], ["auto_frame"])
        out = _open(result.path)
        # 80 px subject with 10% margin on each side -> 100x100 square.
        self.assertEqual(out.size, (100, 100))
        self.assertEqual(_visible_box(out), (10, 30, 90, 70))

    def test_resize_only_scales_proportionally_without_requiring_transparency(self) -> None:
        photo = self._save(Image.new("RGB", (400, 200), (80, 90, 100)), "wide.jpg")
        result = image_ops_registry.run(
            "prepare_for_3d",
            photo,
            {"remove_background": False, "auto_frame": False, "resize": True, "size": 512},
            self.context,
        )
        self.assertEqual(result.details["steps"], ["resize"])
        out = _open(result.path)
        self.assertEqual((out.mode, out.size), ("RGB", (512, 256)))

    def test_remove_background_only_leaves_original_dimensions(self) -> None:
        self._mark_birefnet_ready()
        photo = self._save(Image.new("RGB", (120, 80), (50, 100, 150)), "raw.png")
        result = image_ops_registry.run(
            "prepare_for_3d",
            photo,
            {"remove_background": True, "auto_frame": False, "resize": False},
            self.context,
        )
        self.assertEqual(result.details["steps"], ["remove_background"])
        self.assertEqual(_open(result.path).size, (120, 80))
        self.assertIsNotNone(result.mask_path)

    def test_validation_errors_when_no_steps_or_opaque_auto_frame(self) -> None:
        photo = self._save(Image.new("RGB", (64, 64), (10, 10, 10)), "opaque.jpg")
        with self.assertRaisesRegex(ImageOpInputError, "at least one step"):
            image_ops_registry.run(
                "prepare_for_3d",
                photo,
                {"remove_background": False, "auto_frame": False, "resize": False},
                self.context,
            )
        with self.assertRaisesRegex(ImageOpInputError, "transparent background"):
            image_ops_registry.run(
                "prepare_for_3d",
                photo,
                {"remove_background": False, "auto_frame": True, "resize": True},
                self.context,
            )


if __name__ == "__main__":
    unittest.main()
