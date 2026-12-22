"""Print orientation ops: lay a chosen face flat or auto-orient for printing."""

import math
from pathlib import Path
from typing import Any, Mapping, Sequence

from .geometry import bake_transforms, merged_geometry, scene_meshes
from .operations import _output_path
from .transforms import _about, _drop_to_ground, _trimesh, _world_mesh
from .types import MeshOpContext, MeshOpResult

DEFAULT_OVERHANG_ANGLE_DEG = 45.0
MAX_CANDIDATE_NORMALS = 24
# Deduplicate candidate normals closer than ~5 degrees (cos 5° ≈ 0.9962).
CANDIDATE_DEDUP_COS = 0.9962
# Tie-breaking margin so an already-optimal orientation is kept without spinning.
SCORE_TIE_EPS = 1e-6


def normalize_vector3(vec: Sequence[float]) -> tuple[float, float, float]:
    """Normalize a 3-vector, raising ValueError on non-finite or near-zero input."""
    if len(vec) != 3:
        raise ValueError("Normal vector must have exactly 3 components")
    x, y, z = float(vec[0]), float(vec[1]), float(vec[2])
    if not (math.isfinite(x) and math.isfinite(y) and math.isfinite(z)):
        raise ValueError("Normal vector must contain finite numbers")
    length = math.sqrt(x * x + y * y + z * z)
    if length <= 1e-8:
        raise ValueError("Normal vector must be non-zero")
    return (x / length, y / length, z / length)


def rotation_to_down(normal: Sequence[float]) -> list[list[float]]:
    """Minimal proper 4x4 rotation matrix mapping `normal` onto down (0, -1, 0)."""
    nx, ny, nz = normalize_vector3(normal)
    dot = -ny  # n · (0, -1, 0)
    if dot > 1.0 - 1e-7:
        return [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ]
    if dot < -1.0 + 1e-7:
        return [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, -1.0, 0.0, 0.0],
            [0.0, 0.0, -1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ]

    # axis = n × (0, -1, 0) = (nz, 0, -nx); s = ||axis|| = sin(theta), c = cos(theta) = -ny.
    s = math.sqrt(nx * nx + nz * nz)
    kx = nz / s
    kz = -nx / s
    one_minus_c = 1.0 - dot

    # Rodrigues formula R = I + s*K + (1 - c)*K^2 for k = (kx, 0, kz).
    r00 = 1.0 - one_minus_c * (kz * kz)
    r01 = -s * kz
    r02 = one_minus_c * (kx * kz)

    r10 = s * kz
    r11 = 1.0 - one_minus_c * (kx * kx + kz * kz)
    r12 = -s * kx

    r20 = one_minus_c * (kx * kz)
    r21 = s * kx
    r22 = 1.0 - one_minus_c * (kx * kx)

    return [
        [r00, r01, r02, 0.0],
        [r10, r11, r12, 0.0],
        [r20, r21, r22, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]


def score_orientation_tradeoff(
    base_area: float,
    overhang_area: float,
    total_area: float,
) -> float:
    """Score a candidate orientation by base contact area vs overhang penalty.

    Higher is better: rewards a large flat base resting on the build plate and
    penalizes unsupported overhanging surface area.
    """
    if total_area <= 0.0:
        return 0.0
    base_ratio = max(0.0, base_area) / total_area
    overhang_ratio = max(0.0, overhang_area) / total_area
    return 1.5 * base_ratio - 2.0 * overhang_ratio


def deduplicate_normals(
    candidates: Sequence[Sequence[float]],
    max_count: int = MAX_CANDIDATE_NORMALS,
    cos_threshold: float = CANDIDATE_DEDUP_COS,
) -> list[tuple[float, float, float]]:
    """Keep unique unit normals in priority order, dropping near-duplicates."""
    kept: list[tuple[float, float, float]] = []
    for raw in candidates:
        try:
            unit = normalize_vector3(raw)
        except ValueError:
            continue
        if any(
            unit[0] * prev[0] + unit[1] * prev[1] + unit[2] * prev[2] >= cos_threshold
            for prev in kept
        ):
            continue
        kept.append(unit)
        if len(kept) >= max_count:
            break
    return kept


def _apply_orient_and_ground(
    input_path: Path,
    down_normal: Sequence[float],
    output_path: Path,
    trimesh_module,
) -> tuple[list[float], dict[str, list[float]], bool]:
    """Rotate `down_normal` to -Y around centroid, drop onto Y=0, bake and export."""
    import numpy as np

    loaded = trimesh_module.load(str(input_path))
    world = _world_mesh(loaded, trimesh_module)
    unit = normalize_vector3(down_normal)
    rotated = (-unit[1]) <= (1.0 - 1e-7)

    if rotated:
        rot = np.asarray(rotation_to_down(unit), dtype=float)
        loaded.apply_transform(_about(world.centroid, rot, trimesh_module))
        world = _world_mesh(loaded, trimesh_module)

    loaded.apply_transform(_drop_to_ground(world, {}, trimesh_module))
    output_path.parent.mkdir(parents=True, exist_ok=True)
    baked = bake_transforms(loaded, trimesh_module)
    baked.export(str(output_path))

    result = _world_mesh(baked, trimesh_module)
    dimensions = [float(v) for v in result.extents]
    bounds = {
        "min": [float(v) for v in result.bounds[0]],
        "max": [float(v) for v in result.bounds[1]],
    }
    return dimensions, bounds, rotated


def lay_flat_on_face(
    input_path: Path,
    params: Mapping[str, Any],
    context: MeshOpContext,
) -> MeshOpResult:
    """Rotate the mesh so the selected face normal rests flat on the plate (Y=0)."""
    trimesh = _trimesh()
    normal = normalize_vector3((
        float(params.get("normal_x", 0.0)),
        float(params.get("normal_y", -1.0)),
        float(params.get("normal_z", 0.0)),
    ))

    context.progress(15, "Loading mesh…")
    output_path = _output_path(context, "lay-flat")
    context.progress(50, "Laying face flat on plate…")
    dimensions, bounds, rotated = _apply_orient_and_ground(
        input_path, normal, output_path, trimesh
    )
    context.log(f"Laid face normal ({normal[0]:.3f}, {normal[1]:.3f}, {normal[2]:.3f}) flat → {output_path}")
    context.progress(100, "Done")
    return MeshOpResult(
        file_path=output_path,
        details={
            "normal": list(normal),
            "rotated": rotated,
            "dimensions": dimensions,
            "bounds": bounds,
        },
    )


def _candidate_down_normals(merged, trimesh_module) -> list[tuple[float, float, float]]:
    """Collect promising resting orientations from convex hull facets and cardinal axes."""
    import numpy as np

    raw: list[Sequence[float]] = [
        # Current orientation first so ties preserve the user's pose.
        (0.0, -1.0, 0.0),
    ]

    try:
        hull = merged.convex_hull
    except Exception:
        hull = None

    if hull is not None and len(hull.faces) > 0:
        facets_area = getattr(hull, "facets_area", None)
        facets_normal = getattr(hull, "facets_normal", None)
        if facets_area is not None and facets_normal is not None and len(facets_area) > 0:
            order = np.argsort(facets_area)[::-1]
            for idx in order[:MAX_CANDIDATE_NORMALS]:
                raw.append(facets_normal[int(idx)].tolist())
        # Also include the largest individual hull faces (for smooth hulls without facets).
        face_order = np.argsort(hull.area_faces)[::-1]
        for idx in face_order[:12]:
            raw.append(hull.face_normals[int(idx)].tolist())

    # Include largest mesh face normals (catches wide flat bases inside concave footprints).
    if len(merged.faces) > 0:
        mesh_order = np.argsort(merged.area_faces)[::-1]
        for idx in mesh_order[:12]:
            raw.append(merged.face_normals[int(idx)].tolist())

    # Always include the remaining 5 cardinal directions as reliable fallbacks.
    raw.extend([
        (0.0, 1.0, 0.0),
        (1.0, 0.0, 0.0),
        (-1.0, 0.0, 0.0),
        (0.0, 0.0, 1.0),
        (0.0, 0.0, -1.0),
    ])
    return deduplicate_normals(raw, max_count=MAX_CANDIDATE_NORMALS)


def auto_orient_print(
    input_path: Path,
    params: Mapping[str, Any],
    context: MeshOpContext,
) -> MeshOpResult:
    """Pick the orientation with the best base-area / overhang trade-off and drop onto the plate."""
    import numpy as np

    trimesh = _trimesh()
    overhang_angle_deg = float(params.get("overhang_angle_deg", DEFAULT_OVERHANG_ANGLE_DEG))
    overhang_sin = math.sin(math.radians(overhang_angle_deg))

    context.progress(10, "Loading mesh…")
    loaded = trimesh.load(str(input_path), process=False)
    parts = scene_meshes(loaded, trimesh)
    if not parts:
        raise ValueError(f"auto_orient_print: {input_path.name} contains no triangle mesh")
    merged = merged_geometry(parts, trimesh, process=False)

    total_area = float(merged.area)
    vertices = merged.vertices
    faces = merged.faces
    face_normals = merged.face_normals
    area_faces = merged.area_faces

    context.progress(30, "Evaluating orientations…")
    candidates = _candidate_down_normals(merged, trimesh)

    best_down = (0.0, -1.0, 0.0)
    best_score = -math.inf
    best_base_ratio = 0.0
    best_overhang_ratio = 0.0

    for down in candidates:
        d = np.asarray(down, dtype=float)
        up = -d
        proj_v = vertices @ up
        min_h = float(proj_v.min())
        height = float(proj_v.max()) - min_h
        plate_tol = max(height * 0.005, 1e-4)

        tri_max_h = proj_v[faces].max(axis=1)
        on_plate = tri_max_h <= (min_h + plate_tol)

        # Faces resting flat on the build plate contribute to base contact area.
        dots_down = face_normals @ d
        base_mask = on_plate & (dots_down > 0.95)
        base_area = float(area_faces[base_mask].sum())

        # Unsupported downward faces steeper than overhang_angle_deg from vertical.
        overhang_mask = (~on_plate) & (dots_down > overhang_sin)
        overhang_area = float(area_faces[overhang_mask].sum())

        score = score_orientation_tradeoff(base_area, overhang_area, total_area)
        if score > best_score + SCORE_TIE_EPS:
            best_score = score
            best_down = down
            best_base_ratio = base_area / total_area if total_area > 0 else 0.0
            best_overhang_ratio = overhang_area / total_area if total_area > 0 else 0.0

    context.progress(70, "Applying best orientation…")
    output_path = _output_path(context, "auto-orient-print")
    dimensions, bounds, rotated = _apply_orient_and_ground(
        input_path, best_down, output_path, trimesh
    )
    context.log(
        f"Auto-oriented for printing (base {best_base_ratio * 100:.1f}%, "
        f"overhang {best_overhang_ratio * 100:.1f}%) → {output_path}"
    )
    context.progress(100, "Done")
    return MeshOpResult(
        file_path=output_path,
        details={
            "down_normal": list(best_down),
            "rotated": rotated,
            "base_area_percent": round(best_base_ratio * 100.0, 2),
            "overhang_percent": round(best_overhang_ratio * 100.0, 2),
            "candidates_evaluated": len(candidates),
            "dimensions": dimensions,
            "bounds": bounds,
        },
    )
