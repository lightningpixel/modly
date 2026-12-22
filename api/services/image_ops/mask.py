"""Apply an edited grayscale mask back onto an image's original pixels."""

import base64
import binascii
import io
from pathlib import Path
from typing import Any, Mapping

from PIL import Image, ImageOps, UnidentifiedImageError

from .outputs import png_bytes, sanitize_stem, write_new_files
from .types import ImageOpContext, ImageOpInputError, ImageOpResult

# Matches electron/main/workspace-images.ts (40 MB ceiling for decoded image data).
MAX_MASK_BYTES = 40 * 1024 * 1024


def load_upright_image(path: Path) -> Image.Image:
    """Open an image upright (EXIF orientation applied), fully decoded."""
    try:
        with Image.open(path) as opened:
            image = ImageOps.exif_transpose(opened)
            image.load()
            return image
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ImageOpInputError(f"Cannot read image {path.name}: {exc}") from exc


def decode_mask_png(mask_base64: Any) -> Image.Image:
    """Decode a base64-encoded PNG (raw or data URL) into an 8-bit grayscale ('L') mask."""
    if not isinstance(mask_base64, str) or not mask_base64.strip():
        raise ImageOpInputError("mask_base64 is required.")

    payload = mask_base64.strip()
    if payload.startswith("data:"):
        header, sep, data = payload.partition(",")
        if not sep or ";base64" not in header.lower():
            raise ImageOpInputError("mask_base64 data URL must be base64-encoded.")
        payload = data

    # Quick upper-bound check before allocating decoded bytes.
    if len(payload) > (MAX_MASK_BYTES * 4) // 3 + 16:
        raise ImageOpInputError("Mask image is too large (maximum 40 MB).")

    try:
        raw = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ImageOpInputError(f"Invalid base64 mask data: {exc}") from exc

    if not raw:
        raise ImageOpInputError("Mask data is empty.")
    if len(raw) > MAX_MASK_BYTES:
        raise ImageOpInputError("Mask image is too large (maximum 40 MB).")

    try:
        with Image.open(io.BytesIO(raw)) as opened:
            opened.load()
            return opened.convert("L")
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ImageOpInputError(f"Cannot decode mask image: {exc}") from exc


def apply_mask_to_image(image: Image.Image, mask: Image.Image) -> tuple[Image.Image, Image.Image]:
    """Apply a grayscale mask to an image's RGB pixels, returning (RGBA cutout, 'L' mask)."""
    mask_l = mask.convert("L")
    if mask_l.size != image.size:
        raise ImageOpInputError(
            f"Mask size {mask_l.width}x{mask_l.height} does not match image size "
            f"{image.width}x{image.height}."
        )
    rgb = image.convert("RGB")
    cutout = rgb.copy()
    cutout.putalpha(mask_l)
    return cutout, mask_l


def edit_mask(
    input_path: Path,
    params: Mapping[str, Any],
    context: ImageOpContext,
) -> ImageOpResult:
    """Re-apply an edited mask onto the original image's pixels and write cutout + mask."""
    image = load_upright_image(input_path)
    mask = decode_mask_png(params.get("mask_base64"))
    cutout, mask_l = apply_mask_to_image(image, mask)

    out_path, mask_path = write_new_files(
        context.images_dir,
        sanitize_stem(input_path.name),
        [("nobg", png_bytes(cutout)), ("mask", png_bytes(mask_l))],
    )
    return ImageOpResult(
        path=out_path,
        mask_path=mask_path,
        details={"width": cutout.width, "height": cutout.height},
    )
