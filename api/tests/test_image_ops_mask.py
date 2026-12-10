import base64
import hashlib
import io
import tempfile
import unittest
from pathlib import Path

from PIL import Image

from services.image_ops import ImageOpContext, ImageOpInputError, image_ops_registry
from services.image_ops.mask import apply_mask_to_image, decode_mask_png


def _png_b64(image: Image.Image) -> str:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


class EditMaskTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.workspace = Path(self._tmp.name)
        self.context = ImageOpContext(workspace_dir=self.workspace)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_decode_mask_accepts_plain_base64_and_data_url(self) -> None:
        src = Image.new("L", (4, 3), 180)
        b64 = _png_b64(src)
        for payload in (b64, f"data:image/png;base64,{b64}"):
            with self.subTest(prefix=payload[:16]):
                decoded = decode_mask_png(payload)
                self.assertEqual(decoded.mode, "L")
                self.assertEqual(decoded.size, (4, 3))
                self.assertEqual(decoded.getpixel((0, 0)), 180)

    def test_decode_mask_converts_rgba_to_grayscale(self) -> None:
        rgba = Image.new("RGBA", (2, 2), (64, 64, 64, 255))
        decoded = decode_mask_png(_png_b64(rgba))
        self.assertEqual(decoded.mode, "L")
        self.assertEqual(decoded.getpixel((1, 1)), 64)

    def test_decode_mask_rejects_empty_invalid_and_corrupt_inputs(self) -> None:
        for bad in ("", "   ", 123, None, "!!!not-base64!!!", "data:image/png,plain", base64.b64encode(b"not a png").decode()):
            with self.subTest(bad=bad), self.assertRaises(ImageOpInputError):
                decode_mask_png(bad)

    def test_apply_mask_restores_original_pixels_and_erases_background(self) -> None:
        original = Image.new("RGB", (4, 2), (10, 20, 30))
        original.putpixel((0, 0), (200, 100, 50))   # subject part to keep
        original.putpixel((1, 0), (80, 160, 240))   # soft edge pixel
        original.putpixel((2, 0), (255, 0, 255))    # background to erase

        mask = Image.new("L", (4, 2), 0)
        mask.putpixel((0, 0), 255)
        mask.putpixel((1, 0), 128)
        mask.putpixel((2, 0), 0)

        cutout, mask_l = apply_mask_to_image(original, mask)
        self.assertEqual(cutout.mode, "RGBA")
        self.assertEqual(mask_l.mode, "L")
        self.assertEqual(cutout.getpixel((0, 0)), (200, 100, 50, 255))
        self.assertEqual(cutout.getpixel((1, 0)), (80, 160, 240, 128))
        self.assertEqual(cutout.getpixel((2, 0)), (255, 0, 255, 0))

    def test_apply_mask_rejects_dimension_mismatch(self) -> None:
        with self.assertRaises(ImageOpInputError):
            apply_mask_to_image(Image.new("RGB", (4, 4)), Image.new("L", (2, 4)))

    def test_registry_run_writes_cutout_and_mask_without_modifying_input(self) -> None:
        src_path = self.workspace / "subject.png"
        original = Image.new("RGB", (6, 4), (40, 80, 120))
        original.putpixel((0, 0), (220, 30, 40))
        original.save(src_path)
        before_hash = hashlib.sha256(src_path.read_bytes()).hexdigest()

        mask = Image.new("L", (6, 4), 0)
        mask.putpixel((0, 0), 255)
        mask.putpixel((1, 0), 100)

        result = image_ops_registry.run(
            "edit_mask",
            src_path,
            {"mask_base64": f"data:image/png;base64,{_png_b64(mask)}"},
            self.context,
        )

        self.assertTrue(result.path.is_file())
        self.assertIsNotNone(result.mask_path)
        self.assertTrue(result.mask_path.is_file())
        self.assertEqual(result.path.parent, self.workspace / "Images")
        self.assertEqual(result.details, {"width": 6, "height": 4})
        self.assertEqual(hashlib.sha256(src_path.read_bytes()).hexdigest(), before_hash)

        with Image.open(result.path) as cutout:
            self.assertEqual(cutout.mode, "RGBA")
            self.assertEqual(cutout.getpixel((0, 0)), (220, 30, 40, 255))
            self.assertEqual(cutout.getpixel((1, 0))[3], 100)
            self.assertEqual(cutout.getpixel((2, 0))[3], 0)

        with Image.open(result.mask_path) as saved_mask:
            self.assertEqual(saved_mask.mode, "L")
            self.assertEqual(saved_mask.getpixel((0, 0)), 255)
            self.assertEqual(saved_mask.getpixel((1, 0)), 100)
            self.assertEqual(saved_mask.getpixel((2, 0)), 0)

    def test_registry_rejects_non_string_mask_param(self) -> None:
        src_path = self.workspace / "subject.png"
        Image.new("RGB", (2, 2)).save(src_path)
        with self.assertRaises(TypeError):
            image_ops_registry.run("edit_mask", src_path, {"mask_base64": 42}, self.context)


if __name__ == "__main__":
    unittest.main()
