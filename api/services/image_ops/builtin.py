"""Built-in image operations."""

from pathlib import Path
from typing import Any, Mapping

import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

from . import adjustments, birefnet, framing
from .outputs import png_bytes, sanitize_stem, write_new_files
from .requirements import BIREFNET_LITE, ONNXRUNTIME
from .types import ImageOp, ImageOpContext, ImageOpExecutionError, ImageOpInputError, ImageOpResult


def load_image(path: Path) -> Image.Image:
    """Open an image upright (EXIF orientation applied), fully decoded."""
    try:
        with Image.open(path) as opened:
            image = ImageOps.exif_transpose(opened)
            image.load()
            return image
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ImageOpInputError(f"Cannot read image {path.name}: {exc}") from exc


def _has_alpha(image: Image.Image) -> bool:
    """Whether the image can hold transparency: an alpha channel, or a palette /
    colour-key entry (PNG tRNS on P, RGB or L images). Reads no pixels."""
    return image.mode in ("RGBA", "LA", "PA", "RGBa", "La") or "transparency" in image.info


def _alpha_u8(image: Image.Image) -> np.ndarray | None:
    """The input's own alpha channel (uint8), None when it has no transparency."""
    if not _has_alpha(image):
        return None
    return np.asarray(image.convert("RGBA").getchannel("A"))


def _source_alpha(image: Image.Image) -> np.ndarray | None:
    """The input's own transparency in [0, 1], if it has any."""
    alpha = _alpha_u8(image)
    return None if alpha is None else alpha.astype(np.float32) / 255.0


def remove_background(input_path: Path, params: Mapping[str, Any], context: ImageOpContext) -> ImageOpResult:
    image = load_image(input_path)
    rgb = image.convert("RGB")

    try:
        session = birefnet.session_cache.get(BIREFNET_LITE.path)
        alpha = birefnet.predict_alpha(session, rgb)
    except Exception as exc:
        raise ImageOpExecutionError(f"Background removal failed: {exc}") from exc

    alpha = birefnet.apply_edge_threshold(alpha, float(params.get("edge_threshold", 0.0)))
    source_alpha = _source_alpha(image)
    if source_alpha is not None:
        # Already-transparent pixels stay transparent.
        alpha = alpha * source_alpha
    mask = Image.fromarray(birefnet.to_uint8(alpha))  # 2D uint8 -> mode "L"

    cutout = rgb.copy()
    cutout.putalpha(mask)

    out_path, mask_path = write_new_files(
        context.images_dir,
        sanitize_stem(input_path.name),
        [("nobg", png_bytes(cutout)), ("mask", png_bytes(mask))],
    )
    return ImageOpResult(
        path=out_path,
        mask_path=mask_path,
        details={"width": rgb.width, "height": rgb.height},
    )


REMOVE_BACKGROUND = ImageOp(
    id="remove_background",
    label="Remove background",
    params_schema=(
        {
            "id": "edge_threshold",
            "label": "Edge hardness",
            "type": "float",
            "default": 0.0,
            "min": 0.0,
            "max": 0.95,
            "step": 0.05,
            "tooltip": (
                "0 keeps soft, natural edges (hair, fur, blur). "
                "Raise it to get crisper edges and drop faint leftovers of the background; "
                "too high can eat into thin details of the subject."
            ),
        },
    ),
    fn=remove_background,
    requirements=(ONNXRUNTIME, BIREFNET_LITE),
)


def _edge_param(param_id: str, label: str) -> dict[str, Any]:
    return {
        "id": param_id,
        "label": label,
        "type": "float",
        "default": 0.0,
        "min": 0.0,
        "max": 100.0,
        "step": 0.1,
        "tooltip": f"Percentage of the image cut off the {param_id} edge.",
    }


def crop(input_path: Path, params: Mapping[str, Any], context: ImageOpContext) -> ImageOpResult:
    image = load_image(input_path)
    image = image.convert("RGBA" if _has_alpha(image) else "RGB")
    left, top = params.get("left", 0), params.get("top", 0)
    right, bottom = params.get("right", 0), params.get("bottom", 0)
    if left + right >= 100 or top + bottom >= 100:
        raise ImageOpInputError("Nothing left to crop: the frame is empty.")
    box = framing.crop_box(image.width, image.height, left, top, right, bottom)
    cropped = image.crop(box)
    (out_path,) = write_new_files(context.images_dir, sanitize_stem(input_path.name), [("crop", png_bytes(cropped))])
    return ImageOpResult(path=out_path, details={"width": cropped.width, "height": cropped.height, "box": list(box)})


CROP = ImageOp(
    id="crop",
    label="Crop",
    params_schema=(
        _edge_param("left", "Left %"),
        _edge_param("top", "Top %"),
        _edge_param("right", "Right %"),
        _edge_param("bottom", "Bottom %"),
    ),
    fn=crop,
)


def adjust(input_path: Path, params: Mapping[str, Any], context: ImageOpContext) -> ImageOpResult:
    image = load_image(input_path)
    adjusted = adjustments.apply_adjustments(
        image,
        rotate=int(params.get("rotate", 0)),
        flip_horizontal=bool(params.get("flip_horizontal", False)),
        flip_vertical=bool(params.get("flip_vertical", False)),
        auto_levels=bool(params.get("auto_levels", False)),
        brightness=float(params.get("brightness", 1.0)),
        contrast=float(params.get("contrast", 1.0)),
        has_alpha=_has_alpha(image),
    )
    (out_path,) = write_new_files(
        context.images_dir,
        sanitize_stem(input_path.name),
        [("adjusted", png_bytes(adjusted))],
    )
    return ImageOpResult(
        path=out_path,
        details={"width": adjusted.width, "height": adjusted.height},
    )


ADJUST = ImageOp(
    id="adjust",
    label="Adjust",
    params_schema=(
        {
            "id": "rotate",
            "label": "Rotate",
            "type": "select",
            "default": 0,
            "options": [
                {"value": 0, "label": "0°"},
                {"value": 90, "label": "90° CW"},
                {"value": 180, "label": "180°"},
                {"value": 270, "label": "90° CCW"},
            ],
            "tooltip": "Clockwise rotation in 90° steps.",
        },
        {
            "id": "flip_horizontal",
            "label": "Flip horizontal",
            "type": "boolean",
            "default": False,
            "tooltip": "Mirror the image left to right.",
        },
        {
            "id": "flip_vertical",
            "label": "Flip vertical",
            "type": "boolean",
            "default": False,
            "tooltip": "Mirror the image top to bottom.",
        },
        {
            "id": "auto_levels",
            "label": "Auto levels",
            "type": "boolean",
            "default": False,
            "tooltip": "Stretch the tonal range to fix dark or flat photos while keeping colour balance.",
        },
        {
            "id": "brightness",
            "label": "Brightness",
            "type": "float",
            "default": 1.0,
            "min": adjustments.MIN_ENHANCE,
            "max": adjustments.MAX_ENHANCE,
            "step": 0.05,
            "tooltip": "1.0 keeps the original brightness; higher values brighten underexposed photos.",
        },
        {
            "id": "contrast",
            "label": "Contrast",
            "type": "float",
            "default": 1.0,
            "min": adjustments.MIN_ENHANCE,
            "max": adjustments.MAX_ENHANCE,
            "step": 0.05,
            "tooltip": "1.0 keeps the original contrast; higher values separate highlights and shadows.",
        },
    ),
    fn=adjust,
)


def auto_frame(input_path: Path, params: Mapping[str, Any], context: ImageOpContext) -> ImageOpResult:
    image = load_image(input_path)
    alpha = _alpha_u8(image)
    # An alpha channel with no transparent pixel (clipboard pastes, screenshots)
    # is an opaque photo: framing it would only letterbox the whole picture.
    if alpha is None or not (alpha <= framing.SUBJECT_ALPHA_THRESHOLD).any():
        raise ImageOpInputError("Auto-frame needs a transparent background: remove the background first.")
    bbox = framing.subject_bbox(alpha)
    if bbox is None:
        raise ImageOpInputError("Auto-frame found no subject: the image is fully transparent.")
    size = int(params.get("size", 1024))
    framed = framing.frame_square(image, bbox, size, float(params.get("margin", 10)))
    (out_path,) = write_new_files(context.images_dir, sanitize_stem(input_path.name), [("framed", png_bytes(framed))])
    return ImageOpResult(path=out_path, details={"width": size, "height": size, "subject_box": list(bbox)})


AUTO_FRAME = ImageOp(
    id="auto_frame",
    label="Auto-frame",
    params_schema=(
        {
            "id": "margin",
            "label": "Margin %",
            "type": "int",
            "default": 10,
            "min": 0,
            "max": 40,
            "step": 1,
            "tooltip": "Empty space kept around the subject on every side, as a percentage of the square.",
        },
        {
            "id": "size",
            "label": "Resolution",
            "type": "select",
            "default": 1024,
            "options": [
                {"value": 512, "label": "512 × 512"},
                {"value": 768, "label": "768 × 768"},
                {"value": 1024, "label": "1024 × 1024"},
                {"value": 2048, "label": "2048 × 2048"},
            ],
            "tooltip": "Size of the square image written, and sent to Generate as is.",
        },
    ),
    fn=auto_frame,
)

BUILTIN_IMAGE_OPS = (CROP, ADJUST, REMOVE_BACKGROUND, AUTO_FRAME)
