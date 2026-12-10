import tempfile
import unittest
from pathlib import Path

from PIL import Image

from services.image_ops import ImageOpContext, ImageOpInputError, image_ops_registry
from services.image_ops import adjustments


def _open(path: Path) -> Image.Image:
    with Image.open(path) as image:
        image.load()
        return image


def _marker_image(mode: str = "RGB") -> Image.Image:
    """4x2 asymmetric test image with distinct corners so every orientation is unique."""
    bg = (0, 0, 0, 255) if mode == "RGBA" else (0, 0, 0)
    image = Image.new(mode, (4, 2), bg)
    image.putpixel((0, 0), (255, 0, 0, 255) if mode == "RGBA" else (255, 0, 0))  # top-left: red
    image.putpixel((3, 0), (0, 255, 0, 255) if mode == "RGBA" else (0, 255, 0))  # top-right: green
    image.putpixel((0, 1), (0, 0, 255, 128) if mode == "RGBA" else (0, 0, 255))  # bottom-left: blue
    return image


class GeometryAdjustmentsTests(unittest.TestCase):
    def test_rotate_90_cw_swaps_dimensions_and_moves_top_left_to_top_right(self) -> None:
        rotated = adjustments.apply_geometry(_marker_image(), rotate=90)
        self.assertEqual(rotated.size, (2, 4))
        self.assertEqual(rotated.getpixel((1, 0)), (255, 0, 0))
        self.assertEqual(rotated.getpixel((1, 3)), (0, 255, 0))
        self.assertEqual(rotated.getpixel((0, 0)), (0, 0, 255))

    def test_rotate_180_and_270_cw(self) -> None:
        r180 = adjustments.apply_geometry(_marker_image(), rotate=180)
        self.assertEqual(r180.size, (4, 2))
        self.assertEqual(r180.getpixel((3, 1)), (255, 0, 0))
        self.assertEqual(r180.getpixel((0, 1)), (0, 255, 0))

        r270 = adjustments.apply_geometry(_marker_image(), rotate=270)
        self.assertEqual(r270.size, (2, 4))
        self.assertEqual(r270.getpixel((0, 3)), (255, 0, 0))
        self.assertEqual(r270.getpixel((0, 0)), (0, 255, 0))

    def test_flip_horizontal_and_vertical(self) -> None:
        fh = adjustments.apply_geometry(_marker_image(), flip_horizontal=True)
        self.assertEqual(fh.getpixel((3, 0)), (255, 0, 0))
        self.assertEqual(fh.getpixel((0, 0)), (0, 255, 0))

        fv = adjustments.apply_geometry(_marker_image(), flip_vertical=True)
        self.assertEqual(fv.getpixel((0, 1)), (255, 0, 0))
        self.assertEqual(fv.getpixel((0, 0)), (0, 0, 255))

    def test_invalid_rotation_is_rejected(self) -> None:
        for bad in (45, -90, 360, True):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                adjustments.apply_geometry(_marker_image(), rotate=bad)


class ToneAdjustmentsTests(unittest.TestCase):
    def test_brightness_scales_rgb_and_preserves_alpha(self) -> None:
        image = Image.new("RGBA", (4, 4), (100, 60, 40, 128))
        bright = adjustments.apply_tone(image, brightness=1.5)
        self.assertEqual(bright.mode, "RGBA")
        self.assertEqual(bright.getpixel((0, 0)), (150, 90, 60, 128))

        dark = adjustments.apply_tone(image, brightness=0.5)
        self.assertEqual(dark.getpixel((0, 0)), (50, 30, 20, 128))

    def test_contrast_separates_highlights_and_shadows(self) -> None:
        image = Image.new("RGB", (4, 2), (100, 100, 100))
        image.paste((140, 140, 140), (2, 0, 4, 2))
        boosted = adjustments.apply_tone(image, contrast=1.5)
        self.assertLess(boosted.getpixel((0, 0))[0], 100)
        self.assertGreater(boosted.getpixel((3, 0))[0], 140)

    def test_auto_levels_stretches_underexposed_photo_and_ignores_transparent_bg(self) -> None:
        # 10x10 cutout: transparent black background, dim foreground in [40..90].
        image = Image.new("RGBA", (10, 10), (0, 0, 0, 0))
        for x in range(2, 8):
            for y in range(2, 8):
                val = 40 + (x - 2) * 10
                image.putpixel((x, y), (val, val, val, 255))

        leveled = adjustments.apply_tone(image, auto_levels=True)
        self.assertEqual(leveled.mode, "RGBA")
        # Transparent corners keep alpha == 0.
        self.assertEqual(leveled.getpixel((0, 0))[3], 0)
        # Foreground dynamic range expands well beyond its original [40..90].
        self.assertLess(leveled.getpixel((2, 2))[0], 20)
        self.assertGreater(leveled.getpixel((7, 7))[0], 235)
        self.assertEqual(leveled.getpixel((7, 7))[3], 255)

    def test_auto_levels_on_fully_transparent_image_is_safe(self) -> None:
        clear = Image.new("RGBA", (4, 4), (10, 20, 30, 0))
        leveled = adjustments.apply_tone(clear, auto_levels=True)
        self.assertEqual(leveled.tobytes(), clear.tobytes())


class AdjustOpTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.workspace = Path(self._tmp.name) / "workspace"
        self.workspace.mkdir()
        self.context = ImageOpContext(workspace_dir=self.workspace)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _save(self, image: Image.Image, name: str) -> Path:
        path = self.workspace / name
        image.save(path)
        return path

    def test_adjust_needs_no_download(self) -> None:
        self.assertEqual(image_ops_registry.get("adjust").missing(), [])

    def test_straighten_and_brighten_underexposed_sideways_photo(self) -> None:
        # Simulate a sideways (40x20), underexposed photo.
        photo = Image.new("RGB", (40, 20), (30, 30, 30))
        photo.paste((80, 60, 40), (0, 0, 20, 20))
        path = self._save(photo, "sideways.jpg")

        result = image_ops_registry.run(
            "adjust",
            path,
            {"rotate": 90, "auto_levels": True, "brightness": 1.2, "contrast": 1.1},
            self.context,
        )
        self.assertRegex(result.path.name, r"^sideways-adjusted-\d{8}-\d{6}-[0-9a-f]{6}\.png$")
        self.assertIsNone(result.mask_path)
        out = _open(result.path)
        self.assertEqual((out.mode, out.size), ("RGB", (20, 40)))
        self.assertEqual(result.details, {"width": 20, "height": 40})
        # Original file stays untouched.
        self.assertEqual(_open(path).size, (40, 20))
        # The brighter half (now rotated to top-right) is brighter than its raw RGB (80, 60, 40).
        self.assertGreater(out.getpixel((15, 5))[0], 150)

    def test_adjust_preserves_alpha_and_colour_key_transparency(self) -> None:
        rgba = self._save(_marker_image("RGBA"), "cutout.png")
        result = image_ops_registry.run("adjust", rgba, {"rotate": 90, "flip_horizontal": True}, self.context)
        out = _open(result.path)
        self.assertEqual((out.mode, out.size), ("RGBA", (2, 4)))
        # Top-left red -> 90 CW puts it at (1, 0) -> flip horizontal moves it to (0, 0).
        self.assertEqual(out.getpixel((0, 0)), (255, 0, 0, 255))
        # Bottom-left semi-transparent blue -> 90 CW puts it at (0, 0) -> flip horizontal moves it to (1, 0).
        self.assertEqual(out.getpixel((1, 0)), (0, 0, 255, 128))

        keyed = Image.new("RGB", (10, 6), (0, 0, 0))
        keyed.paste((120, 80, 60), (2, 1, 8, 5))
        keyed_path = self.workspace / "keyed.png"
        keyed.save(keyed_path, transparency=(0, 0, 0))
        keyed_out = _open(image_ops_registry.run("adjust", keyed_path, {"brightness": 1.25}, self.context).path)
        self.assertEqual(keyed_out.mode, "RGBA")
        self.assertEqual(keyed_out.getpixel((0, 0))[3], 0)

    def test_invalid_params_are_validated_and_clamped(self) -> None:
        resolved = image_ops_registry.resolve_params("adjust", {"brightness": 5.0, "contrast": 0.01})
        self.assertEqual(resolved["brightness"], adjustments.MAX_ENHANCE)
        self.assertEqual(resolved["contrast"], adjustments.MIN_ENHANCE)
        with self.assertRaises(ValueError):
            image_ops_registry.resolve_params("adjust", {"rotate": 45})

    def test_unreadable_file_raises_input_error(self) -> None:
        bogus = self.workspace / "bad.png"
        bogus.write_bytes(b"not-a-png")
        with self.assertRaises(ImageOpInputError):
            image_ops_registry.run("adjust", bogus, {"rotate": 90}, self.context)


if __name__ == "__main__":
    unittest.main()
