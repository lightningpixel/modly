import importlib.util
import math
import tempfile
import unittest
from pathlib import Path

from services.mesh_ops import MeshOpContext, mesh_ops_registry
from services.mesh_ops.print_orient import (
    deduplicate_normals,
    normalize_vector3,
    rotation_to_down,
    score_orientation_tradeoff,
)

HAS_TRIMESH = importlib.util.find_spec("trimesh") is not None and importlib.util.find_spec("numpy") is not None


def _mat4_mul_vec3(m: list[list[float]], v: tuple[float, float, float]) -> tuple[float, float, float]:
    return (
        m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
        m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
        m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
    )


def _det3(m: list[list[float]]) -> float:
    return (
        m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
    )


class PrintOrientMathTests(unittest.TestCase):
    def test_rotation_to_down_maps_arbitrary_normals_to_negative_y_with_unit_det(self) -> None:
        samples = [
            (0.0, -1.0, 0.0),
            (0.0, 1.0, 0.0),
            (1.0, 0.0, 0.0),
            (-1.0, 0.0, 0.0),
            (0.0, 0.0, 1.0),
            (0.3, 0.7, -0.6),
            (-0.5, -0.5, 0.70710678),
        ]
        for raw in samples:
            with self.subTest(normal=raw):
                unit = normalize_vector3(raw)
                rot = rotation_to_down(unit)
                mapped = _mat4_mul_vec3(rot, unit)
                self.assertAlmostEqual(mapped[0], 0.0, places=6)
                self.assertAlmostEqual(mapped[1], -1.0, places=6)
                self.assertAlmostEqual(mapped[2], 0.0, places=6)
                # Proper rotation: determinant is +1 (never mirrors winding).
                self.assertAlmostEqual(_det3(rot), 1.0, places=6)

    def test_normalize_vector3_rejects_zero_and_non_finite(self) -> None:
        for bad in ((0.0, 0.0, 0.0), (math.nan, 0.0, 1.0), (math.inf, 0.0, 0.0), (1.0, 2.0)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                normalize_vector3(bad)

    def test_score_prefers_large_base_and_penalizes_overhangs(self) -> None:
        flat_wide = score_orientation_tradeoff(base_area=2.0, overhang_area=0.0, total_area=6.0)
        narrow_with_overhang = score_orientation_tradeoff(base_area=0.2, overhang_area=1.5, total_area=6.0)
        self.assertGreater(flat_wide, narrow_with_overhang)
        self.assertEqual(score_orientation_tradeoff(0.0, 0.0, 0.0), 0.0)

    def test_deduplicate_normals_removes_near_duplicates_and_preserves_order(self) -> None:
        result = deduplicate_normals([
            (0.0, -1.0, 0.0),
            (0.01, -0.9999, 0.0),  # < 1 deg away -> dropped
            (1.0, 0.0, 0.0),
            (0.0, 0.0, 0.0),       # invalid -> skipped
        ])
        self.assertEqual(len(result), 2)
        self.assertAlmostEqual(result[0][1], -1.0, places=6)
        self.assertAlmostEqual(result[1][0], 1.0, places=6)

    def test_ops_are_registered_in_transform_category(self) -> None:
        for op_id in ("lay_flat_on_face", "auto_orient_print"):
            op = mesh_ops_registry.get(op_id)
            self.assertEqual(op.category, "transform")
            self.assertFalse(op.destructive)
            self.assertTrue(op.undoable)


@unittest.skipUnless(HAS_TRIMESH, "trimesh and numpy are required")
class PrintOrientMeshTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.workspace = Path(self._tmp.name)
        self.context = MeshOpContext(workspace_dir=self.workspace, temp_dir=self.workspace)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _save(self, mesh, name="mesh.glb") -> Path:
        path = self.workspace / name
        mesh.export(str(path))
        return path

    def test_lay_flat_on_face_rotates_tilted_face_onto_plate_and_drops_to_y_zero(self) -> None:
        import numpy as np
        import trimesh

        box = trimesh.creation.box(extents=[2.0, 0.4, 1.0])
        rot = trimesh.transformations.rotation_matrix(np.radians(35), [0, 0, 1])
        box.apply_transform(rot)
        box.apply_translation([1.0, 3.0, -2.0])
        path = self._save(box, "tilted.glb")

        # Bottom face normal after rotating 35 deg about Z.
        tilted_normal = (rot[:3, :3] @ np.array([0.0, -1.0, 0.0])).tolist()
        result = mesh_ops_registry.run(
            "lay_flat_on_face",
            path,
            {"normal_x": tilted_normal[0], "normal_y": tilted_normal[1], "normal_z": tilted_normal[2]},
            self.context,
        )
        self.assertIsNotNone(result.file_path)
        out = trimesh.load(str(result.file_path), force="mesh")
        np.testing.assert_allclose(out.extents, [2.0, 0.4, 1.0], atol=1e-4)
        self.assertAlmostEqual(float(out.bounds[0][1]), 0.0, places=5)

    def test_auto_orient_print_flips_top_heavy_overhang_onto_wide_cap(self) -> None:
        import numpy as np
        import trimesh

        # Mushroom / T shape: tiny narrow stem on bottom, huge flat cap on top.
        stem = trimesh.creation.box(extents=[0.2, 0.6, 0.2])
        stem.apply_translation([0.0, 0.3, 0.0])
        cap = trimesh.creation.box(extents=[1.4, 0.2, 1.4])
        cap.apply_translation([0.0, 0.7, 0.0])
        combined = trimesh.util.concatenate([stem, cap])
        path = self._save(combined, "mushroom.glb")

        result = mesh_ops_registry.run("auto_orient_print", path, {}, self.context)
        self.assertIsNotNone(result.file_path)
        self.assertTrue(result.details["rotated"])
        self.assertLess(result.details["overhang_percent"], 5.0)
        out = trimesh.load(str(result.file_path), force="mesh")
        self.assertAlmostEqual(float(out.bounds[0][1]), 0.0, places=5)


if __name__ == "__main__":
    unittest.main()
