"""What an extension page may ask of a model.

A page is untrusted: it runs in an isolated iframe, while the model it starts is
Python code with the user's rights. So a page sends one image or one prompt, and the
numbers and choices the model's own schema declares: nothing the model takes for a path.
"""
import io
import unicodedata
from typing import Any, Optional

from PIL import Image, UnidentifiedImageError

MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_IMAGE_SIDE = 8192
MAX_PROMPT_CHARS = 2000
# For a number the model declares no limit for: a huge one could exhaust the memory.
DEFAULT_MIN = -1
DEFAULT_MAX = 4096

SETTABLE_TYPES = ("select", "int", "float")


def page_input(manifest: dict) -> Optional[str]:
    """What a page sends this model: "image" or "text"; None when it cannot run it."""
    inputs = manifest.get("inputs") or [manifest.get("input", "image")]
    kinds = [slot.get("type") if isinstance(slot, dict) else slot for slot in inputs]
    if kinds not in (["image"], ["text"]) or manifest.get("output", "mesh") != "mesh":
        return None
    return kinds[0]


def _choices(param: dict) -> list:
    return [o.get("value") if isinstance(o, dict) else o for o in param.get("options") or []]


def _bounds(param: dict) -> tuple[float, float]:
    default = param.get("default")
    default = default if isinstance(default, (int, float)) else 0
    low, high = param.get("min"), param.get("max")
    return (
        low if low is not None else min(DEFAULT_MIN, default),
        high if high is not None else max(DEFAULT_MAX, default),
    )


def describe_params(schema: list) -> list[dict]:
    """The settings a page may change, as it sees them."""
    described = []
    for param in schema:
        if param.get("type") not in SETTABLE_TYPES:
            continue
        entry = {
            "id": param["id"],
            "label": param.get("label", param["id"]),
            "type": param["type"],
            "default": param.get("default"),
        }
        if param["type"] == "select":
            entry["options"] = [
                {"value": o.get("value"), "label": str(o.get("label", o.get("value")))}
                if isinstance(o, dict) else {"value": o, "label": str(o)}
                for o in param.get("options") or []
            ]
        else:
            entry["min"], entry["max"] = _bounds(param)
        described.append(entry)
    return described


def check_params(schema: list, asked: Any) -> dict:
    """The full parameters of a run: the model's defaults, with what the page set."""
    if not isinstance(asked, dict):
        raise ValueError("params must be an object")
    by_id = {param["id"]: param for param in schema}
    for name, value in asked.items():
        param = by_id.get(name)
        if param is None or param.get("type") not in SETTABLE_TYPES:
            raise ValueError(f'This model has no setting named "{name[:60]}" that a page can change')
        if param["type"] == "select":
            # By type too: in Python, True == 1 and 1 == 1.0.
            if not any(type(value) is type(choice) and value == choice for choice in _choices(param)):
                raise ValueError(f'"{name}" must be one of {_choices(param)}')
            continue
        number = (int,) if param["type"] == "int" else (int, float)
        low, high = _bounds(param)
        if type(value) not in number or not low <= value <= high:
            kind = "a whole number" if param["type"] == "int" else "a number"
            raise ValueError(f'"{name}" must be {kind} from {low} to {high}')
    return {param["id"]: param.get("default") for param in schema} | asked


def check_prompt(prompt: str) -> str:
    """The prompt on one line, without invisible characters."""
    # Split first: line breaks are control characters too.
    words = ("".join(c for c in word if unicodedata.category(c)[0] != "C") for word in prompt.split())
    text = " ".join(filter(None, words))
    if not text:
        raise ValueError("The prompt is empty")
    if len(text) > MAX_PROMPT_CHARS:
        raise ValueError(f"The prompt is longer than {MAX_PROMPT_CHARS} characters")
    return text


def check_image(data: bytes) -> None:
    """Refuse anything but a complete PNG, JPEG or WebP image of a reasonable size."""
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError("The image is larger than 20 MB")
    try:
        with Image.open(io.BytesIO(data), formats=("PNG", "JPEG", "WEBP")) as image:
            # Known from the header: checked before the pixels take any memory.
            if max(image.size) > MAX_IMAGE_SIDE:
                raise ValueError(f"The image is larger than {MAX_IMAGE_SIDE} pixels")
            image.load()
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, SyntaxError) as exc:
        raise ValueError("The image must be a valid PNG, JPEG or WebP file") from exc
