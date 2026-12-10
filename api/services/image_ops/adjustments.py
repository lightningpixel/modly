"""Basic image adjustments (rotate, flip, auto levels, brightness, contrast).

Kept apart from file I/O and numpy so it stays pure Pillow and can be tested on its own.
"""

from PIL import Image, ImageEnhance, ImageOps

VALID_ROTATIONS = (0, 90, 180, 270)
AUTO_LEVELS_CUTOFF = 1.0
MIN_ENHANCE = 0.2
MAX_ENHANCE = 2.0

# Pillow's ROTATE_90 is counter-clockwise; map clockwise degrees to Pillow transposes.
_CW_TRANSPOSE = {
    90: Image.Transpose.ROTATE_270,
    180: Image.Transpose.ROTATE_180,
    270: Image.Transpose.ROTATE_90,
}


def normalize_rotation(degrees: int) -> int:
    """Validate clockwise rotation in 90-degree increments."""
    if isinstance(degrees, bool) or not isinstance(degrees, int) or degrees not in VALID_ROTATIONS:
        raise ValueError(f"Rotation must be one of {VALID_ROTATIONS}, got {degrees!r}")
    return degrees


def apply_geometry(
    image: Image.Image,
    *,
    rotate: int = 0,
    flip_horizontal: bool = False,
    flip_vertical: bool = False,
) -> Image.Image:
    """Apply clockwise 90-degree rotation, then horizontal flip, then vertical flip."""
    angle = normalize_rotation(rotate)
    out = image.transpose(_CW_TRANSPOSE[angle]) if angle else image.copy()
    if flip_horizontal:
        out = out.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    if flip_vertical:
        out = out.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    return out


def apply_tone(
    image: Image.Image,
    *,
    auto_levels: bool = False,
    brightness: float = 1.0,
    contrast: float = 1.0,
) -> Image.Image:
    """Apply auto levels, brightness and contrast to RGB channels while keeping alpha intact."""
    has_alpha = "A" in image.getbands()
    alpha = image.getchannel("A") if has_alpha else None
    rgb = image.convert("RGB")

    if auto_levels:
        # Exclude fully transparent background pixels from the histogram so cutouts aren't skewed.
        visible_mask = alpha.point(lambda a: 255 if a > 0 else 0) if alpha is not None else None
        rgb = ImageOps.autocontrast(
            rgb,
            cutoff=AUTO_LEVELS_CUTOFF,
            mask=visible_mask,
            preserve_tone=True,
        )

    if brightness != 1.0:
        rgb = ImageEnhance.Brightness(rgb).enhance(brightness)

    if contrast != 1.0:
        rgb = ImageEnhance.Contrast(rgb).enhance(contrast)

    if alpha is not None:
        out = rgb.copy()
        out.putalpha(alpha)
        return out
    return rgb


def apply_adjustments(
    image: Image.Image,
    *,
    rotate: int = 0,
    flip_horizontal: bool = False,
    flip_vertical: bool = False,
    auto_levels: bool = False,
    brightness: float = 1.0,
    contrast: float = 1.0,
    has_alpha: bool | None = None,
) -> Image.Image:
    """Normalize mode (preserving transparency when present), then apply geometry and tone."""
    keep_alpha = (
        has_alpha
        if has_alpha is not None
        else image.mode in ("RGBA", "LA", "PA", "RGBa", "La") or "transparency" in image.info
    )
    working = image.convert("RGBA" if keep_alpha else "RGB")
    oriented = apply_geometry(
        working,
        rotate=rotate,
        flip_horizontal=flip_horizontal,
        flip_vertical=flip_vertical,
    )
    return apply_tone(
        oriented,
        auto_levels=auto_levels,
        brightness=brightness,
        contrast=contrast,
    )
