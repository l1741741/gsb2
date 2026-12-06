"""Tests for the duplex show-through cleaner.

Run from the repository root:

    python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from showthrough import clean, geometry, masks, pngio
from showthrough.pipeline import run
from showthrough.sample import build, write_sample


def _sample(tmp, width=240, height=180, bit_depth=8):
    front, back, controls, annotations, truth = build(
        width=width, height=height, bit_depth=bit_depth
    )
    base = Path(tmp)
    base.mkdir(parents=True, exist_ok=True)
    pngio.write_png(base / "front.png", front)
    pngio.write_png(base / "back.png", back)
    (base / "controls.json").write_text(json.dumps(controls), encoding="utf-8")
    (base / "annotations.json").write_text(
        json.dumps(annotations, ensure_ascii=False), encoding="utf-8"
    )
    return base, truth


def _run(base, out, strength=1.0):
    return run(
        base / "front.png", base / "back.png", "horizontal",
        base / "controls.json", base / "annotations.json", out,
        strength=strength,
    )


class PNGTests(unittest.TestCase):
    def test_roundtrip_16bit(self):
        image = pngio.PNGImage(
            5, 4, 16, [0, 1, 255, 256, 4095, 12345, 65535, 7,
                      8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]
        )
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "x.png"
            pngio.write_png(path, image)
            back = pngio.read_png(path)
        self.assertEqual((back.width, back.height, back.bit_depth), (5, 4, 16))
        self.assertEqual(back.pixels, image.pixels)

    def test_rejects_colour_png(self):
        # A real RGB PNG header must be refused rather than misread.
        path = Path(tempfile.gettempdir()) / "st-colour.png"
        pngio.write_png(
            Path(tempfile.gettempdir()) / "st-gray.png",
            pngio.PNGImage(2, 2, 8, [0, 1, 2, 3]),
        )
        data = (Path(tempfile.gettempdir()) / "st-gray.png").read_bytes()
        data = data.replace(b"\x08\x00\x00\x00\x00", b"\x08\x02\x00\x00\x00", 1)
        path.write_bytes(data)
        with self.assertRaises(pngio.PNGError):
            pngio.read_png(path)


class GeometryTests(unittest.TestCase):
    def test_flip_roundtrip_all_directions(self):
        width, height = 100, 80
        for flip in geometry.FLIPS:
            points = []
            for fx, fy in [(10, 10), (90, 10), (90, 70), (10, 70)]:
                bx, by = geometry.flip_point(fx, fy, width, height, flip)
                points.append((fx, fy, bx, by))
            matrix, residuals, method = geometry.fit_affine(
                points, flip, width, height
            )
            self.assertEqual(method, "affine")
            self.assertLess(max(residuals), 1e-6)
            self.assertAlmostEqual(matrix[0][0], 1.0, places=6)
            self.assertAlmostEqual(matrix[0][2], 0.0, places=6)

    def test_affine_recovers_small_misalignment(self):
        true = ((1.002, -0.004, 5.0), (0.004, 1.002, 3.0))
        controls = []
        for fx, fy in [(20, 20), (200, 20), (200, 160), (20, 160), (110, 90)]:
            qx, qy = geometry.apply_matrix(
                geometry.invert_matrix(true), fx, fy
            )
            bx, by = geometry.flip_point(qx, qy, 240, 180, "horizontal")
            controls.append((fx, fy, bx, by))
        matrix, residuals, _ = geometry.fit_affine(
            controls, "horizontal", 240, 180
        )
        for got, want in zip(matrix, true):
            for g, w in zip(got, want):
                self.assertAlmostEqual(g, w, places=5)
        self.assertLess(max(residuals), 1e-5)

    def test_single_control_point_is_translation_only(self):
        matrix, residuals, method = geometry.fit_affine(
            [(50, 50, 40, 45)], "none", 100, 100
        )
        self.assertEqual(method, "translation")
        self.assertEqual(matrix[0][2], 10.0)
        self.assertEqual(matrix[1][2], 5.0)
        self.assertEqual(residuals, [0.0])

    def test_two_points_determine_similarity(self):
        matrix, residuals, method = geometry.fit_affine(
            [(10, 10, 10, 10), (30, 10, 30, 10)], "none", 100, 100
        )
        self.assertEqual(method, "similarity")
        self.assertAlmostEqual(matrix[0][0], 1.0)
        self.assertAlmostEqual(matrix[1][0], 0.0)
        self.assertTrue(all(r < 1e-9 for r in residuals))


class MaskTests(unittest.TestCase):
    def test_polygon_fill(self):
        mask = masks.rasterize_polygon(
            10, 10, [(2, 2), (8, 2), (8, 8), (2, 8)]
        )
        self.assertEqual(sum(mask), 36)
        self.assertEqual(mask[0], 0)
        self.assertEqual(mask[3 * 10 + 3], 1)

    def test_rect_and_polygon_union(self):
        regions = [
            masks.parse_region([0, 0, 2, 2]),
            masks.parse_region([[2, 2], [4, 2], [4, 4], [2, 4]]),
        ]
        mask = masks.build_mask(6, 6, regions)
        self.assertEqual(sum(mask), 4 + 4)

    def test_malformed_region_rejected(self):
        with self.assertRaises(masks.MaskError):
            masks.parse_region([[0, 0], [1, 1]])


class SampleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls.base, cls.truth = _sample(cls._tmp.name)
        cls.out = Path(cls._tmp.name) / "out"
        cls.report = _run(cls.base, cls.out)
        cls.front = pngio.read_png(cls.base / "front.png")
        cls.cleaned = pngio.read_png(cls.out / "cleaned.png")
        cls.uncertain = pngio.read_png(cls.out / "uncertain.png")
        cls.changes = pngio.read_png(cls.out / "changes.png")
        cls.overlap = pngio.read_png(cls.out / "overlap.png")

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def _region_index(self, box):
        x0, y0, x1, y1 = box
        width = self.front.width
        return [
            y * width + x
            for y in range(y0, y1)
            for x in range(x0, x1)
        ]

    def _mean(self, image, box):
        values = [image.pixels[i] for i in self._region_index(box)]
        return sum(values) / len(values)

    def test_outputs_keep_front_geometry_and_depth(self):
        for image in (self.cleaned, self.uncertain, self.changes, self.overlap):
            self.assertEqual(
                (image.width, image.height, image.bit_depth),
                (self.front.width, self.front.height, self.front.bit_depth),
            )
        self.assertIn("report", self.report["outputs"])
        self.assertTrue((self.out / "report.json").is_file())

    def test_fit_matches_generator(self):
        self.assertLess(self.report["fit"]["max_residual"], 1e-6)
        self.assertAlmostEqual(
            self.report["gain"]["gain"], self.truth["gain"], places=2
        )
        self.assertGreater(self.report["overlap"]["fraction"], 0.90)

    def test_calibration_region_gets_lighter(self):
        box = self.truth["calibrate_boxes"][0]
        before = self._mean(self.front, box)
        after = self._mean(self.cleaned, box)
        self.assertGreater(after, before)
        # The whole point of the calibration patches: visible relief there.
        self.assertGreater(after - before, 10.0)

    def test_capped_region_lights_less_than_uncapped(self):
        cal_a = self._mean(self.cleaned, self.truth["calibrate_boxes"][0]) - \
            self._mean(self.front, self.truth["calibrate_boxes"][0])
        cal_c = self._mean(self.cleaned, self.truth["calibrate_boxes"][1]) - \
            self._mean(self.front, self.truth["calibrate_boxes"][1])
        self.assertLess(cal_c, cal_a)
        self.assertGreater(cal_c, 0.0)

    def test_protected_seal_is_unchanged(self):
        box = self.truth["seal_box"]
        before = [self.front.pixels[i] for i in self._region_index(box)]
        after = [self.cleaned.pixels[i] for i in self._region_index(box)]
        self.assertEqual(before, after)

    def test_dark_front_linework_is_unchanged(self):
        changed = [
            i for i, value in enumerate(self.front.pixels)
            if value < 100 and self.cleaned.pixels[i] != value
        ]
        self.assertEqual(changed, [])

    def test_light_ink_under_back_ink_is_kept_and_flagged(self):
        ink = [i for i, v in enumerate(self.truth["light_ink_mask"]) if v]
        self.assertTrue(ink)
        self.assertEqual(
            [i for i in ink if self.cleaned.pixels[i] != self.front.pixels[i]],
            [],
        )
        flagged = sum(1 for i in ink if self.uncertain.pixels[i])
        self.assertGreater(flagged, 0.9 * len(ink))
        # Paper inside the same band carries real show-through and does get
        # lightened -- the flag is about the ink, not the whole box.
        paper_in_band = [
            i for i in self._region_index(self.truth["light_title_box"])
            if not self.truth["light_ink_mask"][i]
        ]
        lighter = [
            i for i in paper_in_band
            if self.cleaned.pixels[i] > self.front.pixels[i]
        ]
        self.assertGreater(len(lighter), 100)

    def test_uncovered_edge_is_unchanged_and_reported(self):
        width = self.front.width
        edge = [
            y * width + x
            for y in range(self.front.height)
            for x in range(self.truth["edge_bar_front"][1])
        ]
        self.assertEqual(
            [i for i in edge if self.cleaned.pixels[i] != self.front.pixels[i]],
            [],
        )
        overlap_count = sum(1 for v in self.overlap.pixels if v)
        self.assertEqual(overlap_count, self.report["overlap"]["pixels"])
        self.assertGreater(self.report["counts"]["uncovered"], 0)

    def test_changes_map_matches_pixels(self):
        changed = {
            i for i in range(len(self.cleaned.pixels))
            if self.cleaned.pixels[i] != self.front.pixels[i]
        }
        mapped = {i for i, v in enumerate(self.changes.pixels) if v}
        # changes.png stores the amount added, so it is zero exactly where the
        # output is not lighter.  It cannot represent a (never-produced)
        # darkening, so its support equals the changed set.
        self.assertEqual(mapped, changed)

    def test_uncertain_only_where_not_protected(self):
        protect = masks.build_mask(
            self.front.width, self.front.height,
            [masks.parse_region(box) for box in
             json.loads((self.base / "annotations.json").read_text(
                 encoding="utf-8"))["front"]["protect"]]
        )
        self.assertEqual(
            [i for i, v in enumerate(self.uncertain.pixels) if v and protect[i]],
            [],
        )

    def test_strength_scales_lightening(self):
        out2 = Path(self._tmp.name) / "weak"
        report_weak = _run(self.base, out2, strength=0.4)
        weak = pngio.read_png(out2 / "cleaned.png")
        box = self.truth["calibrate_boxes"][0]
        before = self._mean(self.front, box)
        strong_gain = self._mean(self.cleaned, box) - before
        weak_gain = self._mean(weak, box) - before
        self.assertLess(weak_gain, strong_gain)
        self.assertLess(report_weak["gain"]["gain"], self.report["gain"]["gain"] + 1e-9)
        self.assertEqual(
            report_weak["strength"], 0.4
        )


class ErrorTests(unittest.TestCase):
    def test_wrong_flip_is_flagged(self):
        with tempfile.TemporaryDirectory() as tmp:
            base, _ = _sample(tmp)
            report = run(
                base / "front.png", base / "back.png", "vertical",
                base / "controls.json", base / "annotations.json",
                Path(tmp) / "out",
            )
            self.assertTrue(
                any("翻页方向" in w for w in report["warnings"]),
                report["warnings"],
            )

    def test_missing_calibration_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            base, _ = _sample(tmp)
            data = json.loads((base / "annotations.json").read_text(
                encoding="utf-8"))
            data["front"]["calibrate"] = []
            (base / "annotations.json").write_text(json.dumps(data),
                                                   encoding="utf-8")
            with self.assertRaises(Exception) as ctx:
                run(base / "front.png", base / "back.png", "horizontal",
                    base / "controls.json", base / "annotations.json",
                    Path(tmp) / "out")
            self.assertIn("校准区", str(ctx.exception))


class DeterminismTests(unittest.TestCase):
    def test_sample_is_byte_identical_when_regenerated(self):
        with tempfile.TemporaryDirectory() as tmp:
            a = Path(tmp) / "a"
            b = Path(tmp) / "b"
            write_sample(a, width=120, height=90)
            write_sample(b, width=120, height=90)
            for name in ("front.png", "back.png", "controls.json",
                         "annotations.json"):
                self.assertEqual(
                    (a / name).read_bytes(), (b / name).read_bytes(), name
                )

    def test_same_inputs_same_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            base, _ = _sample(tmp, width=120, height=90)
            run(base / "front.png", base / "back.png", "horizontal",
                base / "controls.json", base / "annotations.json",
                Path(tmp) / "o1")
            run(base / "front.png", base / "back.png", "horizontal",
                base / "controls.json", base / "annotations.json",
                Path(tmp) / "o2")
            for name in ("cleaned.png", "changes.png", "uncertain.png"):
                self.assertEqual(
                    (Path(tmp) / "o1" / name).read_bytes(),
                    (Path(tmp) / "o2" / name).read_bytes(),
                    name,
                )


if __name__ == "__main__":
    unittest.main()
