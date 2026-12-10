"""Tests for T-K4 backend telemetry: peak RAM/VRAM monitoring, structured errors,
extension crash reports, and GET /workflow-runs/{run_id}/record."""
from __future__ import annotations

import asyncio
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

import routers.generation as generation
import routers.workflow_runs as workflow_runs
from schemas.runs import (
    ExtensionCrashReport,
    RunErrorDetail,
    RunRecord,
    RunResourceUsage,
    RunStep,
)
from services.resource_usage import (
    PeakResourceMonitor,
    parse_nvidia_smi_used_mib,
    parse_proc_meminfo,
    parse_vm_stat,
)
from services.run_history import RUN_HISTORY_FILENAME, RunHistoryStore
from services.subprocess_death import ExtensionCrashError, build_crash_report, describe_death


class ResourceParsersTest(unittest.TestCase):
    def test_parse_proc_meminfo(self) -> None:
        sample = (
            "MemTotal:       16384000 kB\n"
            "MemFree:         2000000 kB\n"
            "MemAvailable:    6384000 kB\n"
        )
        self.assertEqual(parse_proc_meminfo(sample), 10_000_000 * 1024)

        fallback = (
            "MemTotal:       8000 kB\n"
            "MemFree:        1000 kB\n"
            "Buffers:         500 kB\n"
            "Cached:         1500 kB\n"
        )
        self.assertEqual(parse_proc_meminfo(fallback), 5000 * 1024)
        self.assertIsNone(parse_proc_meminfo("nothing useful"))

    def test_parse_vm_stat(self) -> None:
        sample = (
            "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
            "Pages free:                             1000.\n"
            "Pages active:                           2000.\n"
            "Pages wired down:                       1000.\n"
            "Pages occupied by compressor:            500.\n"
        )
        self.assertEqual(parse_vm_stat(sample), 3500 * 16384)
        self.assertIsNone(parse_vm_stat(""))

    def test_parse_nvidia_smi_used_mib(self) -> None:
        self.assertEqual(parse_nvidia_smi_used_mib("1024\n8192\n"), 8192 * 1024 * 1024)
        self.assertEqual(parse_nvidia_smi_used_mib("256\n[N/A]\n"), 256 * 1024 * 1024)
        self.assertIsNone(parse_nvidia_smi_used_mib("[N/A]\n"))

    def test_peak_resource_monitor_tracks_maximums_and_swallows_errors(self) -> None:
        ram_samples = iter([100, 500, 300, 450])
        vram_samples = iter([200, 150, 900, 400])
        observed: list[RunResourceUsage] = []

        monitor = PeakResourceMonitor(
            interval_s=0.05,
            ram_sampler=lambda: next(ram_samples, 250),
            vram_sampler=lambda: next(vram_samples, 100),
            on_peak=observed.append,
        )
        with monitor:
            time.sleep(0.18)

        usage = monitor.usage()
        self.assertIsNotNone(usage)
        assert usage is not None
        self.assertEqual(usage.peak_ram_bytes, 500)
        self.assertEqual(usage.peak_vram_bytes, 900)
        self.assertGreaterEqual(len(observed), 2)

        def boom() -> int:
            raise RuntimeError("probe failed")

        failing_monitor = PeakResourceMonitor(interval_s=0.05, ram_sampler=boom, vram_sampler=boom)
        with failing_monitor:
            pass
        self.assertIsNone(failing_monitor.usage())


class RunHistoryTelemetryTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.history_path = Path(self.tmp.name) / RUN_HISTORY_FILENAME
        self.store = RunHistoryStore()
        self.store.start(lambda: self.history_path)
        self.addCleanup(self.store.stop)

    def test_persists_structured_error_crash_report_and_peak_resources(self) -> None:
        self.store.begin("run-crash", "generation", model_id="triposg/generate", params={"steps": 30})
        self.store.mark_running("run-crash")
        self.store.step("run-crash", "Loading model")
        self.store.update_resources(
            "run-crash",
            RunResourceUsage(peak_ram_bytes=4_000_000_000, peak_vram_bytes=6_000_000_000),
        )
        self.store.step("run-crash", "Sampling 10/30")

        stderr = ["torch.cuda.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB"]
        report_dict = build_crash_report("triposg/generate", "during generation", -9, stderr)
        err = ExtensionCrashError(
            describe_death("triposg/generate", "during generation", -9, stderr),
            report_dict,
        )
        self.assertIsInstance(err, RuntimeError)

        self.store.finish(
            "run-crash",
            "error",
            error=str(err),
            error_detail=RunErrorDetail(type="ExtensionCrashError", message="Subprocess died during generation"),
            crash_report=ExtensionCrashReport(**report_dict),
            resource_usage=RunResourceUsage(peak_ram_bytes=3_500_000_000, peak_vram_bytes=8_500_000_000),
        )

        # Reload from disk into a fresh store to prove persistence.
        reloaded_store = RunHistoryStore()
        reloaded_store.start(lambda: self.history_path)
        self.addCleanup(reloaded_store.stop)
        rec = reloaded_store.get("run-crash")
        self.assertIsNotNone(rec)
        assert rec is not None
        self.assertIsNotNone(rec.error_detail)
        assert rec.error_detail is not None
        self.assertEqual(rec.error_detail.step, "Sampling 10/30")
        self.assertEqual(rec.error_detail.type, "ExtensionCrashError")
        self.assertIsNotNone(rec.crash_report)
        assert rec.crash_report is not None
        self.assertEqual(rec.crash_report.model_id, "triposg/generate")
        self.assertEqual(rec.crash_report.exit_code, "signal 9")
        self.assertIn("VRAM", rec.crash_report.likely_cause or "")
        self.assertIsNotNone(rec.resource_usage)
        assert rec.resource_usage is not None
        # Merged peak takes the maximum observed across live updates and final finish.
        self.assertEqual(rec.resource_usage.peak_ram_bytes, 4_000_000_000)
        self.assertEqual(rec.resource_usage.peak_vram_bytes, 8_500_000_000)

    def test_workflow_runs_record_endpoint_and_put_roundtrip(self) -> None:
        with patch.object(workflow_runs, "run_history", self.store):
            body = workflow_runs.WorkflowRunRecordIn(
                workflow_id="wf-1",
                workflow_name="Hero Pipeline",
                status="error",
                params={"nodes": {"n1": {"extension_id": "triposg/generate", "params": {"steps": 40}}}},
                steps=[
                    RunStep(name="Remove Background", node_id="n0", status="done", started_at=100.0, ended_at=102.0),
                    RunStep(name="TripoSG", node_id="n1", status="error", started_at=102.0, ended_at=115.0),
                ],
                error="CUDA out of memory",
                error_detail=RunErrorDetail(type="Error", message="CUDA out of memory", step="TripoSG"),
                resource_usage=RunResourceUsage(peak_ram_bytes=8_000_000_000, peak_vram_bytes=12_000_000_000),
                created_at=100.0,
                started_at=100.0,
                ended_at=115.0,
            )
            saved = asyncio.run(workflow_runs.put_workflow_run_record("wf-run-1", body))
            fetched = asyncio.run(workflow_runs.get_run_record("wf-run-1"))
            self.assertEqual(saved.id, "wf-run-1")
            self.assertEqual(fetched.error_detail.step if fetched.error_detail else None, "TripoSG")
            self.assertEqual(
                fetched.resource_usage.peak_vram_bytes if fetched.resource_usage else None,
                12_000_000_000,
            )

            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(workflow_runs.get_run_record("missing-id"))
            self.assertEqual(ctx.exception.status_code, 404)

    def test_generation_impl_records_crash_report_and_resource_usage(self) -> None:
        class CrashingGenerator:
            outputs_dir = None

            def generate(self, image_bytes, params, progress_cb, cancel_event=None):
                progress_cb(30, "Generating mesh")
                stderr = ["CUDA out of memory. Tried to allocate 1.50 GiB"]
                report = build_crash_report("fake/gen", "during generation", -9, stderr)
                raise ExtensionCrashError(
                    describe_death("fake/gen", "during generation", -9, stderr),
                    report,
                )

        job_id = "gen-crash-1"
        gen = CrashingGenerator()
        generation._jobs[job_id] = generation.JobStatus(job_id=job_id, status="pending", progress=0)
        generation._cancel_events[job_id] = generation.threading.Event()
        self.addCleanup(lambda: generation._jobs.pop(job_id, None))
        self.addCleanup(lambda: generation._cancel_events.pop(job_id, None))
        self.addCleanup(lambda: generation._completed_at.pop(job_id, None))

        with (
            patch.object(generation, "run_history", self.store),
            patch.object(generation.registry, "WORKSPACE_DIR", Path(self.tmp.name)),
            patch.object(generation.generator_registry, "assert_weight_variant_installed"),
            patch.object(generation.generator_registry, "get_generator", return_value=gen),
            patch.object(generation.generator_registry, "activate_ready_generator", return_value=gen),
            patch.object(
                generation.generator_registry,
                "model_status",
                return_value={"loaded": True, "downloaded": True, "name": "FakeGen"},
            ),
            patch(
                "services.resource_usage.sample_ram_used_bytes",
                return_value=5_000_000_000,
            ),
            patch(
                "services.resource_usage.sample_vram_used_bytes",
                return_value=7_000_000_000,
            ),
        ):
            self.store.begin(job_id, "generation", model_id="fake/gen", params={"steps": 20})
            generation._run_generation_impl(job_id, b"img", {"steps": 20}, "Default", "mesh", "fake/gen")
            generation._record_job_end(job_id)

        rec = self.store.get(job_id)
        self.assertIsNotNone(rec)
        assert rec is not None
        self.assertEqual(rec.status, "error")
        self.assertIsNotNone(rec.error_detail)
        assert rec.error_detail is not None
        self.assertEqual(rec.error_detail.step, "Generating mesh")
        self.assertEqual(rec.error_detail.type, "ExtensionCrashError")
        self.assertIsNotNone(rec.crash_report)
        assert rec.crash_report is not None
        self.assertEqual(rec.crash_report.model_id, "fake/gen")
        self.assertEqual(rec.crash_report.exit_code, "signal 9")
        self.assertIn("VRAM", rec.crash_report.likely_cause or "")
        self.assertIsNotNone(rec.resource_usage)
        assert rec.resource_usage is not None
        self.assertEqual(rec.resource_usage.peak_ram_bytes, 5_000_000_000)
        self.assertEqual(rec.resource_usage.peak_vram_bytes, 7_000_000_000)


if __name__ == "__main__":
    unittest.main()
