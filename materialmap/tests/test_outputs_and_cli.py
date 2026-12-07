"""End-to-end tests: outputs, assignments and the bundled sample fixture."""

import csv
import json
import os
import subprocess
import sys
import tempfile
import unittest

from materialmap.outputs import (
    load_assignments,
    render_mask,
    render_proof,
    write_outputs,
    write_report,
)
from materialmap.palette import PENDING_ID, load_palette
from materialmap.png import read_png
from materialmap.pipeline import MANUAL, PENDING, repair, RepairConfig
from materialmap.sample import generate as generate_sample


class OutputRenderingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="mmtest_")
        self.assets = generate_sample(os.path.join(self.tmp, "sample"))
        self.rgba, self.w, self.h, _ = read_png(self.assets["scaled"])
        self.palette = load_palette(self.assets["palette"])
        self.result = repair(self.rgba, self.w, self.h, self.palette, RepairConfig())

    def test_proof_marks_only_pending_pixels(self) -> None:
        proof = render_proof(self.result)
        for i, mat_id in enumerate(self.result.ids):
            alpha = proof[i * 4 + 3]
            if mat_id == PENDING_ID:
                self.assertEqual(tuple(proof[i * 4:i * 4 + 3]), (255, 0, 255))
            else:
                self.assertIn(alpha, (0, 255))

    def test_mask_is_white_only_on_pending(self) -> None:
        mask = render_mask(self.result)
        for i, status in enumerate(self.result.status):
            self.assertEqual(mask[i], 255 if status == PENDING else 0)

    def test_outputs_written_and_roundtrip(self) -> None:
        out_dir = os.path.join(self.tmp, "out")
        paths = write_outputs(self.result, out_dir, "case")
        write_report(self.result, paths)
        # Every declared artifact, including the report written separately.
        for label, path in paths.items():
            self.assertTrue(os.path.exists(path), f"missing {label}")
        ids_decoded, w, h, _ = read_png(paths["ids_gray"])
        self.assertEqual((w, h), (self.w, self.h))
        for i, mat_id in enumerate(self.result.ids):
            self.assertEqual(ids_decoded[i * 4], mat_id)
        mask_decoded, _, _, _ = read_png(paths["pending_mask"])
        white = sum(1 for i in range(w * h) if mask_decoded[i * 4] == 255)
        self.assertEqual(white, len(self.result.pending))

    def test_report_counts_are_consistent(self) -> None:
        out_dir = os.path.join(self.tmp, "report")
        paths = write_outputs(self.result, out_dir, "case")
        write_report(self.result, paths)
        with open(paths["report"], encoding="utf-8") as handle:
            report = json.load(handle)
        self.assertEqual(
            sum(row["pixels"] for row in report["counts_by_id"]),
            self.w * self.h - len(self.result.pending),
        )
        self.assertEqual(sum(report["counts_by_status"].values()), self.w * self.h)
        self.assertEqual(len(report["pending"]), len(self.result.pending))

    def test_pending_csv_then_assignment_roundtrip(self) -> None:
        out_dir = os.path.join(self.tmp, "csv")
        paths = write_outputs(self.result, out_dir, "case")
        # Fill assigned_id for the first pending row.
        with open(paths["pending_csv"], newline="", encoding="utf-8") as handle:
            rows = list(csv.DictReader(handle))
        self.assertTrue(rows)
        target = rows[0]
        target["assigned_id"] = "3"
        fieldnames = list(rows[0].keys())
        with open(paths["pending_csv"], "w", newline="", encoding="utf-8") as handle:
            writer = csv.DictWriter(handle, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(rows)
        assignments = load_assignments(paths["pending_csv"])
        self.assertEqual(assignments[(int(target["x"]), int(target["y"]))], 3)

    def test_json_assignment_format(self) -> None:
        path = os.path.join(self.tmp, "assign.json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"assignments": [{"x": 1, "y": 2, "id": 4}]}, handle)
        self.assertEqual(load_assignments(path), {(1, 2): 4})


class SampleFixtureContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="mmtest_")
        self.assets = generate_sample(os.path.join(self.tmp, "sample"))
        self.rgba, self.w, self.h, _ = read_png(self.assets["scaled"])
        self.palette = load_palette(self.assets["palette"])
        self.result = repair(self.rgba, self.w, self.h, self.palette, RepairConfig())
        with open(self.assets["expectations"], encoding="utf-8") as handle:
            self.expectations = json.load(handle)

    def test_sample_contains_illegal_colors(self) -> None:
        legal = set(self.palette.exact_index)
        illegal = 0
        for i in range(self.w * self.h):
            rgb = tuple(self.rgba[i * 4:i * 4 + 3])
            if self.rgba[i * 4 + 3] != 0 and rgb not in legal:
                illegal += 1
        self.assertGreater(illegal, 0)

    def test_expectation_points(self) -> None:
        for check in self.expectations["checks"]:
            x, y = check["x"], check["y"]
            info = self.result.pixel_status(x, y)
            if "expect_status" in check:
                self.assertEqual(info["status"], check["expect_status"], check["name"])
            if "expect_id" in check:
                self.assertEqual(info["id"], check["expect_id"], check["name"])
            if "expect_status_one_of" in check:
                self.assertIn(info["status"], check["expect_status_one_of"], check["name"])
            if "expect_id_one_of" in check:
                self.assertIn(info["id"], check["expect_id_one_of"], check["name"])

    def test_trim_column_is_exact_through_full_height(self) -> None:
        col = self.expectations["trim_column_scaled"]
        for y in range(self.h):
            i = self.result.index(col, y)
            self.assertEqual(self.result.status[i], "exact")
            self.assertEqual(self.result.ids[i], 4)

    def test_junction_pixels_remain_pending(self) -> None:
        pending_coords = {(p.x, p.y) for p in self.result.pending}
        self.assertTrue(pending_coords)
        for check in self.expectations["checks"]:
            if check.get("expect_status") == "pending":
                self.assertIn((check["x"], check["y"]), pending_coords)

    def test_manual_demo_clears_all_pending_when_complete(self) -> None:
        assignments = {
            (row["x"], row["y"]): row["id"]
            for row in self.expectations["manual_assignment_demo"]
        }
        # The demo only assigns its listed points; build a complete assignment
        # for every pending pixel to verify the end state can reach zero.
        complete = dict(assignments)
        for p in self.result.pending:
            complete.setdefault((p.x, p.y), p.nearest_id)
        from materialmap.pipeline import apply_manual_assignments

        summary = apply_manual_assignments(self.result, complete)
        self.assertEqual(summary["still_pending"], 0)
        self.assertTrue(
            all(s != PENDING for s in self.result.status)
        )
        self.assertGreater(self.result.counts_by_status.get(MANUAL, 0), 0)


class CliSmokeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="mmtest_")
        self.assets = generate_sample(os.path.join(self.tmp, "sample"))
        self.out = os.path.join(self.tmp, "out")

    def _run(self, *args) -> subprocess.CompletedProcess:
        env = dict(os.environ)
        env["PYTHONPYCACHEPREFIX"] = os.path.join(self.tmp, "pycache")
        repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        return subprocess.run(
            [sys.executable, "-m", "materialmap", *args],
            cwd=repo_root,
            capture_output=True,
            text=True,
            env=env,
        )

    def test_repair_stats_probe_and_apply(self) -> None:
        proc = self._run(
            "repair",
            self.assets["scaled"],
            self.assets["palette"],
            "--out-dir",
            self.out,
            "--prefix",
            "case",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("material counts", proc.stdout)
        self.assertTrue(os.path.exists(os.path.join(self.out, "case.ids.png")))

        stats = self._run("stats", self.assets["scaled"], self.assets["palette"])
        self.assertEqual(stats.returncode, 0)

        probe = self._run(
            "probe", self.assets["scaled"], self.assets["palette"], "14,2", "15,15"
        )
        self.assertIn("status=exact", probe.stdout)
        self.assertIn("status=pending", probe.stdout)
        self.assertEqual(probe.returncode, 2)

        assign_path = os.path.join(self.tmp, "assign.json")
        with open(assign_path, "w", encoding="utf-8") as handle:
            json.dump(
                {
                    "assignments": [
                        {"x": p.x, "y": p.y, "id": p.nearest_id}
                        for p in repair(
                            *read_png(self.assets["scaled"])[:3],
                            load_palette(self.assets["palette"]),
                            RepairConfig(),
                        ).pending
                    ]
                },
                handle,
            )
        applied = self._run(
            "apply",
            self.assets["scaled"],
            self.assets["palette"],
            assign_path,
            "--out-dir",
            self.out,
            "--prefix",
            "case",
        )
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertIn("manual=", applied.stdout)

    def test_bad_palette_path_returns_error(self) -> None:
        proc = self._run("stats", self.assets["scaled"], os.path.join(self.tmp, "nope.json"))
        self.assertEqual(proc.returncode, 1)
        self.assertIn("error", proc.stderr.lower())


if __name__ == "__main__":
    unittest.main()
