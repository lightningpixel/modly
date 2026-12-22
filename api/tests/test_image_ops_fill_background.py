import tempfile
import unittest
from pathlib import Path

from PIL import Image

from services.image_ops import ImageOpContext, ImageOpInputError, image_ops_registry


def _make_cutout(path: Path) -> Path:
    """Create a 4x4 RGBA cut-out: opaque red center, semi-transparent pixel, transparent corners."""
    img = Image.new("RGBA", (4, 4), (0, 0, 0, 0))
    img.putpixel((1, 1), (200, 40, 20, 255))
    img.putpixel((2, 2), (200, 0, 0, 128))
    img.save(path, format="PNG")
    return path


class FillBackgroundOpTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.images_dir = Path(self._tmp.name)
        self.context = ImageOpContext(self.images_dir)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_white_preset_flattens_transparency_onto_white(self) -> None:
        cutout = _make_cutout(self.images_dir / "subject_nobg.png")
        result = image_ops_registry.run("fill_background", cutout, {"preset": "white"}, self.context)

        self.assertEqual(result.details["preset"], "white")
        self.assertEqual(result.details["color"], "#ffffff")
        with Image.open(result.path) as out:
            self.assertEqual(out.mode, "RGB")
            self.assertEqual(out.getpixel((0, 0)), (255, 255, 255))
            self.assertEqual(out.getpixel((1, 1)), (200, 40, 20))
            # Semi-transparent red over white blends toward light pink.
            r, g, b = out.getpixel((2, 2))
            self.assertGreater(r, 200)
            self.assertGreater(g, 100)
            self.assertGreater(b, 100)

    def test_neutral_grey_preset_fills_with_mid_grey(self) -> None:
        cutout = _make_cutout(self.images_dir / "subject_nobg.png")
        result = image_ops_registry.run("fill_background", cutout, {"preset": "neutral_grey"}, self.context)

        self.assertEqual(result.details["preset"], "neutral_grey")
        self.assertEqual(result.details["color"], "#808080")
        with Image.open(result.path) as out:
            self.assertEqual(out.mode, "RGB")
            self.assertEqual(out.getpixel((0, 0)), (128, 128, 128))
            self.assertEqual(out.getpixel((1, 1)), (200, 40, 20))

    def test_custom_color_supports_six_and_three_digit_hex(self) -> None:
        cutout = _make_cutout(self.images_dir / "subject_nobg.png")

        res_hex6 = image_ops_registry.run(
            "fill_background", cutout, {"preset": "custom", "color": "#1A2B3C"}, self.context
        )
        self.assertEqual(res_hex6.details["color"], "#1a2b3c")
        with Image.open(res_hex6.path) as out:
            self.assertEqual(out.getpixel((0, 0)), (0x1A, 0x2B, 0x3C))

        res_hex3 = image_ops_registry.run(
            "fill_background", cutout, {"preset": "custom", "color": "#0f8"}, self.context
        )
        self.assertEqual(res_hex3.details["color"], "#00ff88")
        with Image.open(res_hex3.path) as out:
            self.assertEqual(out.getpixel((0, 0)), (0x00, 0xFF, 0x88))

    def test_transparent_preset_preserves_alpha(self) -> None:
        cutout = _make_cutout(self.images_dir / "subject_nobg.png")
        result = image_ops_registry.run("fill_background", cutout, {"preset": "transparent"}, self.context)

        self.assertEqual(result.details["preset"], "transparent")
        self.assertIsNone(result.details["color"])
        with Image.open(result.path) as out:
            self.assertEqual(out.mode, "RGBA")
            self.assertEqual(out.getpixel((0, 0)), (0, 0, 0, 0))
            self.assertEqual(out.getpixel((1, 1)), (200, 40, 20, 255))

    def test_rejects_opaque_images_and_invalid_hex(self) -> None:
        opaque = self.images_dir / "photo.png"
        Image.new("RGB", (4, 4), (10, 20, 30)).save(opaque, format="PNG")
        with self.assertRaises(ImageOpInputError):
            image_ops_registry.run("fill_background", opaque, {"preset": "white"}, self.context)

        opaque_rgba = self.images_dir / "screenshot.png"
        Image.new("RGBA", (4, 4), (10, 20, 30, 255)).save(opaque_rgba, format="PNG")
        with self.assertRaises(ImageOpInputError):
            image_ops_registry.run("fill_background", opaque_rgba, {"preset": "white"}, self.context)

        cutout = _make_cutout(self.images_dir / "subject_nobg.png")
        for bad in ("not-a-color", "#12345", "#gggggg", ""):
            with self.subTest(bad=bad), self.assertRaises(ImageOpInputError):
                image_ops_registry.run(
                    "fill_background", cutout, {"preset": "custom", "color": bad}, self.context
                )


if __name__ == "__main__":
    unittest.main()
