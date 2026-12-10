import importlib.util
import tempfile
import unittest
from pathlib import Path

from services.mesh_ops import MeshOpContext, mesh_ops_registry
from services.mesh_ops.agent_format import format_printability
from services.mesh_ops.printability import evaluate_printability

HAS_TRIMESH = importlib.util.find_spec("trimesh") is not None and importlib.util.find_spec("numpy") is not None
HAS_PYMESHLAB = importlib.util.find_spec("pymeshlab") is not None


class EvaluatePrintabilityTests(unittest.TestCase):
    CLEAN = {
        "is_watertight": True,
        "is_manifold": True,
        "is_winding_consistent": True,
        "is_inside_out": False,
        "hole_count": 0,
        "boundary_edge_count": 0,
        "non_manifold_edge_count": 0,
        "component_count": 1,
        "mm_per_unit": 1000.0,
        "calibrated": True,
        "estimated_min_wall_mm": 4.2,
        "overhang_area_mm2": 0.0,
        "overhang_percent": 0.0,
    }

    def test_clean_mesh_passes_every_check(self) -> None:
        report = evaluate_printability(self.CLEAN)
        self.assertEqual(report["status"], "pass")
        self.assertTrue(report["printable"])
        self.assertFalse(report["has_fixable_issues"])
        self.assertEqual(
            [c["id"] for c in report["checks"]],
            ["watertight", "manifold", "normals", "loose_parts", "wall_thickness", "overhangs"],
        )
        self.assertTrue(all(c["status"] == "pass" for c in report["checks"]))

    def test_holes_fail_watertight_with_repair_fix(self) -> None:
        report = evaluate_printability({
            **self.CLEAN,
            "is_watertight": False,
            "hole_count": 2,
            "boundary_edge_count": 8,
            "estimated_min_wall_mm": None,
        })
        self.assertEqual(report["status"], "fail")
        self.assertFalse(report["printable"])
        self.assertTrue(report["has_fixable_issues"])
        by_id = {c["id"]: c for c in report["checks"]}
        self.assertEqual(by_id["watertight"]["status"], "fail")
        self.assertEqual(by_id["watertight"]["fix"], {"op": "repair_mesh", "params": {"fill_holes": True}})
        self.assertEqual(by_id["wall_thickness"]["status"], "warn")

    def test_non_manifold_and_inverted_normals_fail_with_repair_fix(self) -> None:
        report = evaluate_printability({
            **self.CLEAN,
            "is_manifold": False,
            "non_manifold_edge_count": 3,
            "is_inside_out": True,
        })
        self.assertEqual(report["status"], "fail")
        by_id = {c["id"]: c for c in report["checks"]}
        self.assertEqual(by_id["manifold"]["status"], "fail")
        self.assertEqual(by_id["manifold"]["fix"]["op"], "repair_mesh")
        self.assertEqual(by_id["normals"]["status"], "fail")
        self.assertEqual(by_id["normals"]["fix"]["op"], "repair_mesh")

    def test_loose_parts_and_overhangs_warn_without_failing_printability(self) -> None:
        report = evaluate_printability({
            **self.CLEAN,
            "component_count": 3,
            "overhang_area_mm2": 140.0,
            "overhang_percent": 15.0,
        })
        self.assertEqual(report["status"], "warn")
        self.assertTrue(report["printable"])
        by_id = {c["id"]: c for c in report["checks"]}
        self.assertEqual(by_id["loose_parts"]["status"], "warn")
        self.assertIsNone(by_id["loose_parts"]["fix"])
        self.assertEqual(by_id["overhangs"]["status"], "warn")

    def test_thin_wall_fails_below_threshold_and_warns_near_threshold(self) -> None:
        thin = evaluate_printability({**self.CLEAN, "estimated_min_wall_mm": 0.4}, min_wall_mm=0.8)
        self.assertEqual(thin["status"], "fail")
        self.assertFalse(thin["printable"])
        self.assertEqual({c["id"]: c["status"] for c in thin["checks"]}["wall_thickness"], "fail")

        marginal = evaluate_printability({**self.CLEAN, "estimated_min_wall_mm": 1.0}, min_wall_mm=0.8)
        self.assertEqual(marginal["status"], "warn")
        self.assertEqual({c["id"]: c["status"] for c in marginal["checks"]}["wall_thickness"], "warn")

    def test_agent_formatter_lists_status_and_fixes(self) -> None:
        report = evaluate_printability({**self.CLEAN, "is_watertight": False, "hole_count": 1, "boundary_edge_count": 3})
        text = format_printability(report)
        self.assertIn("Printability: FAIL", text)
        self.assertIn("[FAIL] Watertight", text)
        self.assertIn("repair_mesh", text)

    def test_registry_exposes_check_printability_as_analysis_op(self) -> None:
        op = mesh_ops_registry.get("check_printability")
        self.assertEqual(op.category, "analysis")
        self.assertFalse(op.destructive)
        self.assertIsNotNone(op.agent)


@unittest.skipUnless(HAS_TRIMESH, "trimesh and numpy are required")
class CheckPrintabilityMeshTests(unittest.TestCase):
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

    def test_closed_box_passes_all_printability_checks(self) -> None:
        import trimesh

        path = self._save(trimesh.creation.box(extents=[0.05, 0.05, 0.05]))
        result = mesh_ops_registry.run("check_printability", path, {}, self.context)
        self.assertIsNone(result.file_path)
        self.assertEqual(result.details["status"], "pass")
        self.assertTrue(result.details["printable"])
        # Bottom face rests on the plate and must not count as an overhang.
        self.assertAlmostEqual(result.details["overhang_area_mm2"], 0.0, places=3)
        self.assertGreaterEqual(result.details["estimated_min_wall_mm"], 40.0)

    def test_open_box_fails_and_passes_after_repair_mesh(self) -> None:
        import numpy as np
        import trimesh

        mesh = trimesh.creation.box()
        mesh.update_faces(np.arange(1, len(mesh.faces)))
        path = self._save(mesh, "open.glb")

        before = mesh_ops_registry.run("check_printability", path, {}, self.context).details
        self.assertEqual(before["status"], "fail")
        self.assertFalse(before["printable"])
        self.assertTrue(before["has_fixable_issues"])

        if HAS_PYMESHLAB:
            repaired = mesh_ops_registry.run("repair_mesh", path, {"fill_holes": True}, self.context)
            self.assertIsNotNone(repaired.file_path)
            after = mesh_ops_registry.run("check_printability", repaired.file_path, {}, self.context).details
            self.assertEqual(after["status"], "pass")
            self.assertTrue(after["printable"])

    def test_elevated_overhang_is_flagged(self) -> None:
        import trimesh

        # An inverted L / T overhang: narrow pillar on the plate supporting a wide top cap.
        pillar = trimesh.creation.box(extents=[0.2, 0.6, 0.2])
        pillar.apply_translation([0.0, 0.3, 0.0])
        cap = trimesh.creation.box(extents=[1.0, 0.2, 1.0])
        cap.apply_translation([0.0, 0.7, 0.0])
        combined = trimesh.util.concatenate([pillar, cap])
        path = self._save(combined, "overhang.glb")

        report = mesh_ops_registry.run("check_printability", path, {}, self.context).details
        self.assertGreater(report["overhang_area_mm2"], 0.0)
        by_id = {c["id"]: c for c in report["checks"]}
        self.assertEqual(by_id["overhangs"]["status"], "warn")

    def test_thin_plate_fails_wall_thickness(self) -> None:
        import trimesh
        from services.mesh_ops.real_scale import write_real_scale

        # 50 mm × 0.4 mm × 50 mm calibrated thin plate.
        plate = trimesh.creation.box(extents=[0.05, 0.0004, 0.05])
        path = self._save(plate, "thin.glb")
        write_real_scale(path)

        report = mesh_ops_registry.run("check_printability", path, {"min_wall_mm": 0.8}, self.context).details
        by_id = {c["id"]: c for c in report["checks"]}
        self.assertEqual(by_id["wall_thickness"]["status"], "fail")
        self.assertLess(report["estimated_min_wall_mm"], 0.8)


if __name__ == "__main__":
    unittest.main()
