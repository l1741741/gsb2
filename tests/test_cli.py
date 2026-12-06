"""CLI-level tests: argument handling, written artefacts and multi-patch order."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from fixtures import (  # noqa: E402
    diagonal_weave, paper, rect_mask, solid, write_inputs,
)
from mural_composite.cli import build_parser, main  # noqa: E402
from mural_composite.pngio import read_rgb  # noqa: E402


def run_quiet(argv):
    """Call ``main`` without letting its console report pollute test output."""
    stdout = io.StringIO()
    stderr = io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        code = main(argv)
    return code


class ArgumentTests(unittest.TestCase):
    def test_offset_parser_rejects_malformed_values(self):
        parser = build_parser()
        for bad in ("1", "1,2,3", "a,b"):
            with self.assertRaises(SystemExit):
                parser.parse_args(["--base", "b.png", "--out-dir", "o",
                                   "--patch", "p.png", "--mask", "m.png",
                                   "--offset", bad])

    def test_layer_parser_accepts_four_fields(self):
        parser = build_parser()
        args = parser.parse_args([
            "--base", "b.png", "--out-dir", "o",
            "--layer", "p.png:m.png:-3,7:edge"])
        self.assertEqual(args.layer[0].offset, (-3, 7))
        self.assertEqual(args.layer[0].mode, "edge")

    def test_layer_parser_rejects_bad_mode(self):
        parser = build_parser()
        with self.assertRaises(SystemExit):
            parser.parse_args(["--base", "b.png", "--out-dir", "o",
                               "--layer", "p.png:m.png:0,0:magic"])

    @classmethod
    def setUpClass(cls):
        cls.directory = Path(tempfile.mkdtemp(prefix="mural-cli-"))


class RunTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp(prefix="mural-run-"))
        self.base = paper(48, 32, level=208, grain=5)
        self.patch = diagonal_weave(24, 20, level=170, drop=36)
        self.first_mask = rect_mask(24, 20, 1, 1, 12, 12)
        self.second_mask = rect_mask(24, 20, 14, 2, 24, 18)
        self.base_path, self.patch_path, self.mask_path = write_inputs(
            self.directory, self.base, self.patch, self.first_mask)
        # Save the second mask next to the first one.
        from mural_composite.pngio import write_gray
        self.second_mask_path = self.directory / "mask2.png"
        write_gray(self.second_mask_path, self.second_mask)

    def test_writes_result_preview_and_report(self):
        out_dir = self.directory / "out"
        code = run_quiet([
            "--base", str(self.base_path), "--out-dir", str(out_dir),
            "--patch", str(self.patch_path), "--mask", str(self.mask_path),
            "--offset", "-4,6", "--mode", "illumination",
        ])
        self.assertEqual(code, 0)
        for name in ("report_result.png", "report_preview.png", "report.json"):
            self.assertTrue((out_dir / name).exists(), name)
        result = read_rgb(out_dir / "report_result.png")
        self.assertEqual((result.width, result.height), (48, 32))
        report = json.loads((out_dir / "report.json").read_text())
        self.assertEqual(report["canvas"], {"width": 48, "height": 32})
        self.assertEqual(len(report["layers"]), 1)
        layer = report["layers"][0]
        self.assertEqual(layer["mode"], "illumination")
        self.assertEqual(layer["offset"], [-4, 6])
        self.assertEqual(layer["coverage"]["patch_pixels"], 480)
        # Offset x=-4 clips four patch columns, so 20x20 = 400 pixels touch
        # the canvas even though the patch is 24x20.
        self.assertEqual(layer["coverage"]["patch_pixels_inside_canvas"], 400)
        self.assertEqual(layer["coverage"]["patch_pixels_outside_canvas"], 80)
        self.assertGreater(layer["coverage"]["selected_pixels_inside_canvas"], 0)
        self.assertEqual(layer["outside_mask_pixels_modified"], 0)
        self.assertIn("seam_error", layer)
        self.assertIn("alpha_bands", layer)

    def test_preview_marks_selection_and_keeps_untouched_area(self):
        out_dir = self.directory / "out"
        run_quiet(["--base", str(self.base_path), "--out-dir", str(out_dir),
                   "--patch", str(self.patch_path), "--mask", str(self.mask_path),
                   "--offset", "4,4", "--mode", "overlay"])
        preview = read_rgb(out_dir / "report_preview.png")
        # The canvas border is drawn for orientation; a pixel just inside the
        # border, outside the mask, keeps the base colour.
        self.assertEqual(preview.pixel(30, 30), self.base.pixel(30, 30))
        # A pixel inside the selection is tinted and/or outlined.
        self.assertNotEqual(preview.pixel(10, 10), self.base.pixel(10, 10))

    def test_layer_order_is_respected_and_reported(self):
        out_dir = self.directory / "out"
        code = run_quiet([
            "--base", str(self.base_path), "--out-dir", str(out_dir),
            "--layer", f"{self.patch_path}:{self.mask_path}:0,0:overlay",
            "--layer", f"{self.patch_path}:{self.second_mask_path}:12,4:overlay",
        ])
        self.assertEqual(code, 0)
        report = json.loads((out_dir / "report.json").read_text())
        self.assertEqual(len(report["layers"]), 2)
        self.assertEqual(report["layers"][0]["name"], "patch_01")
        self.assertEqual(report["layers"][1]["name"], "patch_02")
        # Per-layer mask artefacts are written for inspection.
        self.assertTrue((out_dir / "report_patch_01_mask.png").exists())
        self.assertTrue((out_dir / "report_patch_02_mask.png").exists())

    def test_second_layer_uses_the_first_result(self):
        base = solid(60, 30, (210, 210, 210))
        first_patch = solid(20, 20, (80, 80, 80))
        first_mask = rect_mask(20, 20, 2, 2, 18, 18)
        second_patch = solid(20, 20, (160, 160, 160))
        second_mask = rect_mask(20, 20, 4, 4, 16, 16)
        from mural_composite.pngio import write_gray, write_rgb
        base_path = self.directory / "b.png"
        patch_path = self.directory / "p.png"
        second_patch_path = self.directory / "p2.png"
        first_mask_path = self.directory / "m1.png"
        second_mask_path = self.directory / "m2.png"
        write_rgb(base_path, base)
        write_rgb(patch_path, first_patch)
        write_rgb(second_patch_path, second_patch)
        write_gray(first_mask_path, first_mask)
        write_gray(second_mask_path, second_mask)
        out_dir = self.directory / "out2"
        code = run_quiet([
            "--base", str(base_path), "--out-dir", str(out_dir),
            "--layer", f"{patch_path}:{first_mask_path}:4,4:overlay",
            "--layer", f"{second_patch_path}:{second_mask_path}:6,6:overlay",
        ])
        self.assertEqual(code, 0)
        result = read_rgb(out_dir / "report_result.png")
        # Second patch covers canvas x10..22,y10..22; first covers x6..24,
        # y6..24.  Outside the second but inside the first, the first shows.
        self.assertEqual(result.pixel(7, 7), (80, 80, 80))
        self.assertEqual(result.pixel(20, 20), (160, 160, 160))

    def test_invalid_inputs_exit_with_status_two(self):
        out_dir = self.directory / "out"
        code = run_quiet(["--base", str(self.base_path), "--out-dir", str(out_dir),
                     "--patch", str(self.patch_path)])
        self.assertEqual(code, 2)

    def test_grayscale_base_is_refused(self):
        from mural_composite.pngio import GrayImage, write_gray
        gray_path = self.directory / "gray_base.png"
        write_gray(gray_path, GrayImage(8, 8, bytes(64)))
        code = run_quiet(["--base", str(gray_path), "--out-dir",
                     str(self.directory / "out"),
                     "--patch", str(self.patch_path),
                     "--mask", str(self.mask_path), "--offset", "0,0"])
        self.assertEqual(code, 2)

    def test_mismatched_patch_and_mask_are_refused(self):
        from mural_composite.pngio import write_gray
        small_mask = rect_mask(10, 10, 0, 0, 10, 10)
        small_mask_path = self.directory / "small_mask.png"
        write_gray(small_mask_path, small_mask)
        code = run_quiet(["--base", str(self.base_path),
                     "--out-dir", str(self.directory / "out"),
                     "--patch", str(self.patch_path),
                     "--mask", str(small_mask_path), "--offset", "0,0"])
        self.assertEqual(code, 2)


class SampleTests(unittest.TestCase):
    def test_sample_rebuilds_and_compares(self):
        out_dir = Path(tempfile.mkdtemp(prefix="mural-sample-"))
        from mural_composite.sample import compare_modes, build_sample
        sample = build_sample(out_dir)
        for key in ("base", "patch", "mask"):
            self.assertTrue(Path(sample[key]).exists())
        report = compare_modes(out_dir)
        for mode in ("overlay", "illumination", "edge"):
            self.assertIn(mode, report)
            entry = report[mode]
            self.assertEqual(entry["outside_selection"]["pixels_changed"], 0)
            self.assertGreater(entry["coverage"]["selected_pixels_inside_canvas"], 0)
        # The report's premise: mask zero never changes, and the two fused
        # modes sit closer to the base tone than the raw overlay.
        self.assertLess(
            report["illumination"]["inside_selection"]["mean_abs_delta_from_base"],
            report["overlay"]["inside_selection"]["mean_abs_delta_from_base"])
        self.assertLess(
            report["edge"]["inside_selection"]["mean_abs_delta_from_base"],
            report["overlay"]["inside_selection"]["mean_abs_delta_from_base"])
        # The crossed base line survives in edge mode but fades under plain
        # illumination.
        self.assertGreater(
            report["edge"]["inside_selection"]["crossing_line_contrast"],
            report["illumination"]["inside_selection"]["crossing_line_contrast"])


if __name__ == "__main__":
    unittest.main()
