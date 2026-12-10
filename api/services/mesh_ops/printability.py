"""3D printability diagnostics: go / warn / fail report for the Print page."""

import math
from pathlib import Path
from typing import Any, Mapping, Optional

from .geometry import merged_geometry, scene_meshes
from .inspection import topology_summary
from .real_scale import MM_PER_M, is_calibrated
from .types import (
    MeshOpContext,
    MeshOpExecutionError,
    MeshOpResult,
    MeshOpUnavailableError,
)


# Print scale defaults, kept in sync with api/routers/export.py so printability
# wall-thickness and overhang measurements match the size sent to the slicer.
DEFAULT_PRINT_LONGEST_MM = 50.0
UNIT_SCALE_MAX = 5.0

# Default FDM printability thresholds.
DEFAULT_MIN_WALL_MM = 0.8
DEFAULT_OVERHANG_ANGLE_DEG = 45.0

# Below this overhang surface fraction (or tiny absolute area), overhangs are
# negligible and do not warrant a support warning.
OVERHANG_WARN_PERCENT = 2.0
OVERHANG_WARN_MIN_AREA_MM2 = 5.0

# Above this face count, switch wall-thickness estimation from exact ray casting
# to a cKDTree opposing-surface probe so dense AI meshes stay fast.
_RAY_FACE_LIMIT = 5_000
_RAY_SAMPLE_COUNT = 128
_KDTREE_SURFACE_SAMPLES = 8_192
_KDTREE_QUERY_COUNT = 512

REPAIR_FIX = {"op": "repair_mesh", "params": {"fill_holes": True}}


def _trimesh():
    try:
        import trimesh
    except ImportError as exc:
        raise MeshOpUnavailableError(
            "check_printability: trimesh is not available on this system"
        ) from exc
    return trimesh


def _print_mm_per_unit(extents: Any, calibrated: bool) -> float:
    """Millimetres per mesh unit, matching PrintPage and the slicer hand-off."""
    if calibrated:
        return MM_PER_M
    longest = float(max(extents)) if extents is not None and len(extents) else 0.0
    if math.isfinite(longest) and 1e-9 < longest <= UNIT_SCALE_MAX:
        return DEFAULT_PRINT_LONGEST_MM / longest
    return 1.0


def _sample_surface(mesh, count: int, trimesh_module):
    try:
        return trimesh_module.sample.sample_surface(mesh, count, seed=0)
    except TypeError:
        return trimesh_module.sample.sample_surface(mesh, count)


def _estimate_min_wall_mm(
    merged,
    mm_per_unit: float,
    is_inside_out: bool,
    min_wall_threshold_mm: float,
    trimesh_module,
) -> Optional[float]:
    """Estimate minimum wall thickness in millimetres along inward surface normals."""
    import numpy as np

    if len(merged.faces) == 0 or merged.area <= 0:
        return None
    longest_unit = float(max(merged.extents)) if len(merged.extents) else 0.0
    if not math.isfinite(longest_unit) or longest_unit <= 1e-9:
        return None

    inward_sign = 1.0 if is_inside_out else -1.0
    eps = max(longest_unit * 1e-4, 1e-6)

    if len(merged.faces) <= _RAY_FACE_LIMIT:
        points, face_indices = _sample_surface(merged, _RAY_SAMPLE_COUNT, trimesh_module)
        directions = merged.face_normals[face_indices] * inward_sign
        norms = np.linalg.norm(directions, axis=1, keepdims=True)
        valid = norms[:, 0] > 1e-8
        if not np.any(valid):
            return None
        points = points[valid]
        directions = directions[valid] / norms[valid]
        origins = points + directions * eps

        intersector = trimesh_module.ray.ray_triangle.RayMeshIntersector(merged)
        locations, index_ray, _ = intersector.intersects_location(
            ray_origins=origins,
            ray_directions=directions,
            multiple_hits=False,
        )
        if len(locations) == 0:
            return None
        distances = np.linalg.norm(locations - origins[index_ray], axis=1) + eps
        distances = distances[np.isfinite(distances) & (distances > eps * 1.5)]
        if len(distances) == 0:
            return None
        # 5th percentile avoids single-ray noise right at razor-sharp corners
        # while reliably catching thin walls, fins, and shells.
        return float(np.percentile(distances, 5) * mm_per_unit)

    # Large mesh path: cKDTree opposing-surface search within a generous band
    # around the thin-wall threshold (plus fallback to bounding extent when no
    # opposing wall lies within that band).
    try:
        from scipy.spatial import cKDTree
    except ImportError:
        return None

    pts, face_idx = _sample_surface(merged, _KDTREE_SURFACE_SAMPLES, trimesh_module)
    normals = merged.face_normals[face_idx] * (-inward_sign)
    norms = np.linalg.norm(normals, axis=1, keepdims=True)
    valid = norms[:, 0] > 1e-8
    if int(np.count_nonzero(valid)) < 8:
        return None
    pts = pts[valid]
    normals = normals[valid] / norms[valid]

    search_mm = max(min_wall_threshold_mm * 4.0, 5.0)
    search_units = search_mm / mm_per_unit
    tree = cKDTree(pts)

    step = max(1, len(pts) // _KDTREE_QUERY_COUNT)
    query_indices = np.arange(0, len(pts), step)[:_KDTREE_QUERY_COUNT]
    neighbors_list = tree.query_ball_point(pts[query_indices], r=search_units)

    hits: list[float] = []
    for q_idx, nbrs in zip(query_indices, neighbors_list):
        if len(nbrs) <= 1:
            continue
        nbr_arr = np.asarray(nbrs, dtype=np.int64)
        nbr_arr = nbr_arr[nbr_arr != q_idx]
        if len(nbr_arr) == 0:
            continue
        nq = normals[q_idx]
        nj = normals[nbr_arr]
        # Opposing faces have normals pointing roughly opposite to each other.
        opposing = (nj @ nq) < -0.5
        if not np.any(opposing):
            continue
        cand = nbr_arr[opposing]
        vecs = pts[cand] - pts[q_idx]
        dists = np.linalg.norm(vecs, axis=1)
        positive = dists > eps * 2.0
        if not np.any(positive):
            continue
        cand = cand[positive]
        vecs = vecs[positive]
        dists = dists[positive]
        dirs = vecs / dists[:, None]
        # Displacement must travel inward from both opposing surfaces (excludes
        # narrow exterior air gaps between separate protrusions).
        inward_q = (dirs @ (-nq)) > 0.7
        inward_j = np.einsum("ij,ij->i", -dirs, -normals[cand]) > 0.7
        good = inward_q & inward_j
        if np.any(good):
            hits.append(float(np.min(dists[good])))

    if hits:
        return float(np.percentile(hits, 5) * mm_per_unit)

    # No thin opposing wall was found inside search_mm: the mesh is thicker
    # than search_mm everywhere sampled (capped by its smallest dimension).
    min_extent_mm = float(min(merged.extents) * mm_per_unit)
    return min(min_extent_mm, search_mm) if min_extent_mm > 0 else search_mm


def _overhang_metrics(
    merged,
    mm_per_unit: float,
    overhang_angle_deg: float,
) -> tuple[float, float]:
    """Compute (overhang_area_mm2, overhang_percent) for the current Y-up orientation.

    Faces resting directly on the build plate (at y ≈ min_y) are supported by
    the plate and excluded from overhang area.
    """
    import numpy as np

    total_area = float(merged.area)
    if total_area <= 0 or len(merged.faces) == 0:
        return 0.0, 0.0

    # A face with outward normal n overhangs past overhang_angle_deg from vertical
    # when n · +Y < -sin(overhang_angle_deg).
    threshold_ny = -math.sin(math.radians(overhang_angle_deg))
    ny = merged.face_normals[:, 1]
    downward = ny < threshold_ny

    min_y = float(merged.bounds[0][1])
    height = float(merged.extents[1])
    plate_tol = max(height * 1e-4, 0.05 / mm_per_unit)
    tri_max_y = merged.triangles[:, :, 1].max(axis=1)
    on_plate = tri_max_y <= (min_y + plate_tol)

    overhang_mask = downward & (~on_plate)
    overhang_area_units = float(merged.area_faces[overhang_mask].sum())
    overhang_area_mm2 = overhang_area_units * (mm_per_unit ** 2)
    overhang_percent = (overhang_area_units / total_area) * 100.0
    return overhang_area_mm2, overhang_percent


def evaluate_printability(
    metrics: Mapping[str, Any],
    *,
    min_wall_mm: float = DEFAULT_MIN_WALL_MM,
    overhang_angle_deg: float = DEFAULT_OVERHANG_ANGLE_DEG,
) -> dict[str, Any]:
    """Turn measured mesh metrics into pass / warn / fail printability checks.

    Pure Python (no trimesh/numpy dependency) so thresholds and verdicts can be
    tested directly anywhere.
    """
    checks: list[dict[str, Any]] = []

    # 1. Watertight
    is_watertight = bool(metrics["is_watertight"])
    hole_count = int(metrics.get("hole_count", 0))
    boundary_edges = int(metrics.get("boundary_edge_count", 0))
    if is_watertight:
        checks.append({
            "id": "watertight",
            "label": "Watertight",
            "status": "pass",
            "summary": "Closed solid with no open holes.",
            "fix": None,
        })
    else:
        detail = (
            f"{hole_count} open hole(s) ({boundary_edges} boundary edge(s))."
            if hole_count
            else f"Mesh is not closed ({boundary_edges} boundary edge(s))."
        )
        checks.append({
            "id": "watertight",
            "label": "Watertight",
            "status": "fail",
            "summary": detail,
            "fix": dict(REPAIR_FIX),
        })

    # 2. Manifold
    is_manifold = bool(metrics["is_manifold"])
    non_manifold = int(metrics.get("non_manifold_edge_count", 0))
    if is_manifold:
        checks.append({
            "id": "manifold",
            "label": "Manifold",
            "status": "pass",
            "summary": "No non-manifold edges.",
            "fix": None,
        })
    else:
        checks.append({
            "id": "manifold",
            "label": "Manifold",
            "status": "fail",
            "summary": f"{non_manifold} non-manifold edge(s) shared by more than two faces.",
            "fix": dict(REPAIR_FIX),
        })

    # 3. Normals / winding
    winding_ok = bool(metrics["is_winding_consistent"])
    inside_out = bool(metrics.get("is_inside_out", False))
    if winding_ok and not inside_out:
        checks.append({
            "id": "normals",
            "label": "Normals",
            "status": "pass",
            "summary": "Face normals are consistent and point outwards.",
            "fix": None,
        })
    else:
        reason = (
            "All normals point inwards (inside-out mesh)."
            if inside_out
            else "Inconsistent face winding (some normals are inverted)."
        )
        checks.append({
            "id": "normals",
            "label": "Normals",
            "status": "fail",
            "summary": reason,
            "fix": dict(REPAIR_FIX),
        })

    # 4. Loose parts
    component_count = int(metrics.get("component_count", 1))
    if component_count <= 1:
        checks.append({
            "id": "loose_parts",
            "label": "Loose parts",
            "status": "pass",
            "summary": "Single connected shell.",
            "fix": None,
        })
    else:
        checks.append({
            "id": "loose_parts",
            "label": "Loose parts",
            "status": "warn",
            "summary": f"{component_count} separate shells detected — check for stray floating fragments.",
            "fix": None,
        })

    # 5. Estimated minimum wall thickness
    wall_mm = metrics.get("estimated_min_wall_mm")
    warn_band_mm = min_wall_mm * 1.5
    if wall_mm is None:
        checks.append({
            "id": "wall_thickness",
            "label": "Wall thickness",
            "status": "warn",
            "summary": "Could not estimate wall thickness reliably (repair open holes first).",
            "fix": dict(REPAIR_FIX) if not is_watertight else None,
        })
    elif wall_mm < min_wall_mm:
        checks.append({
            "id": "wall_thickness",
            "label": "Wall thickness",
            "status": "fail",
            "summary": (
                f"Estimated minimum wall is {wall_mm:.2f} mm "
                f"(below {min_wall_mm:g} mm minimum; scale up or thicken)."
            ),
            "fix": None,
        })
    elif wall_mm < warn_band_mm:
        checks.append({
            "id": "wall_thickness",
            "label": "Wall thickness",
            "status": "warn",
            "summary": (
                f"Estimated minimum wall is {wall_mm:.2f} mm "
                f"(close to {min_wall_mm:g} mm limit — fragile features may not print cleanly)."
            ),
            "fix": None,
        })
    else:
        checks.append({
            "id": "wall_thickness",
            "label": "Wall thickness",
            "status": "pass",
            "summary": f"Estimated minimum wall is {wall_mm:.2f} mm (>= {min_wall_mm:g} mm).",
            "fix": None,
        })

    # 6. Overhang area for current orientation
    overhang_area_mm2 = float(metrics.get("overhang_area_mm2", 0.0))
    overhang_percent = float(metrics.get("overhang_percent", 0.0))
    if overhang_percent <= OVERHANG_WARN_PERCENT or overhang_area_mm2 < OVERHANG_WARN_MIN_AREA_MM2:
        checks.append({
            "id": "overhangs",
            "label": "Overhangs",
            "status": "pass",
            "summary": (
                f"{overhang_percent:.1f}% ({overhang_area_mm2:.0f} mm²) past "
                f"{overhang_angle_deg:g}° — no supports needed."
            ),
            "fix": None,
        })
    else:
        checks.append({
            "id": "overhangs",
            "label": "Overhangs",
            "status": "warn",
            "summary": (
                f"{overhang_percent:.1f}% of surface ({overhang_area_mm2:.0f} mm²) overhangs "
                f"past {overhang_angle_deg:g}° — enable supports or re-orient."
            ),
            "fix": None,
        })

    statuses = {c["status"] for c in checks}
    if "fail" in statuses:
        overall = "fail"
    elif "warn" in statuses:
        overall = "warn"
    else:
        overall = "pass"

    return {
        "status": overall,
        "printable": overall != "fail",
        "mm_per_unit": float(metrics.get("mm_per_unit", 1.0)),
        "calibrated": bool(metrics.get("calibrated", False)),
        "min_wall_threshold_mm": float(min_wall_mm),
        "overhang_angle_deg": float(overhang_angle_deg),
        "estimated_min_wall_mm": round(float(wall_mm), 3) if wall_mm is not None else None,
        "overhang_area_mm2": round(overhang_area_mm2, 2),
        "overhang_percent": round(overhang_percent, 2),
        "component_count": component_count,
        "checks": checks,
        "has_fixable_issues": any(c["status"] != "pass" and c["fix"] is not None for c in checks),
    }


def check_printability(
    input_path: Path,
    params: Mapping[str, Any],
    context: MeshOpContext,
) -> MeshOpResult:
    """Evaluate a mesh for 3D printing without modifying it."""
    trimesh = _trimesh()
    min_wall_mm = float(params.get("min_wall_mm", DEFAULT_MIN_WALL_MM))
    overhang_angle_deg = float(params.get("overhang_angle_deg", DEFAULT_OVERHANG_ANGLE_DEG))

    context.progress(10, "Loading mesh…")
    loaded = trimesh.load(str(input_path), process=False)
    parts = scene_meshes(loaded, trimesh)
    if not parts:
        raise MeshOpExecutionError(
            f"check_printability: {input_path.name} contains no triangle mesh"
        )

    context.progress(30, "Checking topology…")
    merged = merged_geometry(parts, trimesh)
    topology = topology_summary(merged, trimesh)
    calibrated = is_calibrated(input_path)
    mm_per_unit = _print_mm_per_unit(merged.extents, calibrated)

    context.progress(55, "Estimating wall thickness…")
    wall_mm = _estimate_min_wall_mm(
        merged,
        mm_per_unit,
        topology["is_inside_out"],
        min_wall_mm,
        trimesh,
    )

    context.progress(80, "Measuring overhangs…")
    overhang_area_mm2, overhang_percent = _overhang_metrics(
        merged,
        mm_per_unit,
        overhang_angle_deg,
    )

    report = evaluate_printability(
        {
            **topology,
            "component_count": int(merged.body_count),
            "mm_per_unit": mm_per_unit,
            "calibrated": calibrated,
            "estimated_min_wall_mm": wall_mm,
            "overhang_area_mm2": overhang_area_mm2,
            "overhang_percent": overhang_percent,
        },
        min_wall_mm=min_wall_mm,
        overhang_angle_deg=overhang_angle_deg,
    )
    context.log(
        f"Printability check: {report['status']} "
        f"({sum(1 for c in report['checks'] if c['status'] == 'pass')}/{len(report['checks'])} passed)"
    )
    context.progress(100, "Done")
    return MeshOpResult(details=report)
