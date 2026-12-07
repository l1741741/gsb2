"""Unit and end-to-end tests for polarproof (stdlib unittest only)."""

from __future__ import annotations

import csv
import json
import math
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from polarproof.alignment import align_images, compute_common_region, parse_shifts
from polarproof.arrays import FloatPlane, Mask, plane_to_display_image
from polarproof.cli import main
from polarproof.fit import (
    CLASS_ESTIMATED,
    CLASS_UNCERTAIN,
    CLASS_UNRELIABLE,
    CODE_ESTIMATED,
    CODE_UNCERTAIN,
    CODE_UNRELIABLE,
    fit_stack,
    suppress_reflection,
)
from polarproof.pngio import GrayImage, read_png, write_png
from polarproof.samples import (
    CLIP,
    MARKER,
    SPOT,
    generate_images,
    write_sample_set,
)


class PngCodecTests(unittest.TestCase):
    def test_roundtrip_8bit(self):
        image = GrayImage(7, 3, 8, [
            (x * 17 + y * 31) & 0xFF for y in range(3) for x in range(7)
        ])
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "g8.png")
            write_png(path, image)
            loaded = read_png(path)
        self.assertEqual((loaded.width, loaded.height, loaded.bit_depth),
                         (7, 3, 8))
        self.assertEqual(list(loaded.samples), list(image.samples))

    def test_written_png_declares_linear_gamma(self):
        import struct

        image = GrayImage(2, 2, 8, [0, 85, 170, 255])
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "g.png")
            write_png(path, image)
            with open(path, "rb") as handle:
                blob = handle.read()
            # The extra chunk must not break reading.
            self.assertEqual(
                list(read_png(path).samples), list(image.samples)
            )
        gama_values = []
        pos = 8
        while pos < len(blob):
            length = struct.unpack(">I", blob[pos:pos + 4])[0]
            kind = blob[pos + 4:pos + 8]
            if kind == b"gAMA":
                gama_values.append(
                    struct.unpack(">I", blob[pos + 8:pos + 12])[0]
                )
            pos += 12 + length
        self.assertEqual(gama_values, [100000])  # gamma 1.0, linear light

    def test_roundtrip_16bit_endianness(self):
        values = [0, 1, 255, 256, 65534, 65535, 30000, 1234]
        image = GrayImage(4, 2, 16, values)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "g16.png")
            write_png(path, image)
            with open(path, "rb") as handle:
                blob = handle.read()
            # Inspect the decompressed IDAT payload (filter byte + big-endian
            # samples): value 1 must be stored as the two bytes 00 01.
            import struct
            import zlib

            idat = bytearray()
            pos = 8
            while pos < len(blob):
                length = struct.unpack(">I", blob[pos:pos + 4])[0]
                kind = blob[pos + 4:pos + 8]
                if kind == b"IDAT":
                    idat.extend(blob[pos + 8:pos + 8 + length])
                pos += 12 + length
            raw = zlib.decompress(bytes(idat))
            # Row layout: filter byte, then four big-endian samples per row;
            # the second sample (value 1) is stored as the two bytes 00 01.
            self.assertEqual(raw[3:5], b"\x00\x01")
            loaded = read_png(path)
        self.assertEqual(loaded.bit_depth, 16)
        self.assertEqual(list(loaded.samples), values)

    def test_rejects_color_png(self):
        # Hand-build an IHDR with color type 2 (RGB) to exercise the guard.
        import struct
        import zlib

        def chunk(kind, data):
            return (
                struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
            )

        ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
        blob = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
                + chunk(b"IIDAT"[:4], b"") + chunk(b"IEND", b""))
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "rgb.png")
            with open(path, "wb") as handle:
                handle.write(blob)
            with self.assertRaises(ValueError):
                read_png(path)


class AlignmentTests(unittest.TestCase):
    def _ramp(self, width=10, height=8):
        return GrayImage(
            width, height, 8,
            [x + y * width for y in range(height) for x in range(width)],
        )

    def test_parse_shifts(self):
        self.assertEqual(parse_shifts("", 4), [(0, 0)] * 4)
        self.assertEqual(
            parse_shifts("1:0,0:2,-1:-1,3:4", 4),
            [(1, 0), (0, 2), (-1, -1), (3, 4)],
        )
        with self.assertRaises(ValueError):
            parse_shifts("1:0:2", 4)
        with self.assertRaises(ValueError):
            parse_shifts("1:0,2:0,3:0,4:0,5:0", 4)

    def test_common_region_and_sampling(self):
        images = [self._ramp() for _ in range(4)]
        shifts = [(0, 0), (1, 0), (0, 1), (-1, 0)]
        region = compute_common_region(images, shifts)
        # x range: max(0,1,0,-1)=1 .. min(10,11,10,9)=9; y: 1..8
        self.assertEqual((region.x0, region.y0, region.width, region.height),
                         (1, 1, 8, 7))
        stack = align_images(images, shifts)
        # Region point (0,0) samples image 0 at (1,1) -> value 11.
        self.assertAlmostEqual(stack.images[0].get(0, 0), 11.0)
        # Image 1 shifted +1 x: same output point samples it at (0,1) -> 10.
        self.assertAlmostEqual(stack.images[1].get(0, 0), 10.0)
        self.assertEqual(stack.valid.count(), 8 * 7)

    def test_no_overlap_raises(self):
        images = [self._ramp(4, 4) for _ in range(4)]
        with self.assertRaises(ValueError):
            compute_common_region(images, [(0, 0), (99, 0), (0, 0), (0, 0)])

    def test_validity_mask_flags_pixels(self):
        images = [self._ramp(6, 6) for _ in range(4)]
        full = Mask(6, 6, [1] * 36)
        hole = Mask(6, 6, [1] * 36)
        hole.set(2, 2, 0)
        stack = align_images(images, [(0, 0)] * 4, [full, full, hole, full])
        self.assertFalse(stack.valid.get(2, 2))
        self.assertTrue(stack.valid.get(3, 3))
        # Float data remains available even where the mask is false.
        self.assertGreater(stack.images[2].get(2, 2), 0.0)


class FitMathTests(unittest.TestCase):
    def _stack_from_rows(self, rows):
        """rows: sequence of four angle values, one pixel per row."""
        width = len(rows)
        images = [
            GrayImage(width, 1, 16, [int(round(row[k])) for row in rows])
            for k in range(4)
        ]
        return align_images(images, [(0, 0)] * 4)

    def test_known_cosine_peak(self):
        # mean=1000, amplitude=300, peak=30 deg
        values = [
            1000 + 300 * math.cos(math.radians(2 * (theta - 30)))
            for theta in (0, 45, 90, 135)
        ]
        stack = self._stack_from_rows([values])
        fit = fit_stack(stack, angle_threshold=0.05)
        self.assertEqual(fit.classification[0], CODE_ESTIMATED)
        # Values were quantized to 16-bit integers, so allow +-1 unit.
        self.assertAlmostEqual(fit.mean.values[0], 1000.0, delta=1.0)
        self.assertAlmostEqual(fit.amplitude.values[0], 300.0, delta=1.0)
        self.assertAlmostEqual(fit.peak_angle.values[0], 30.0, delta=0.05)
        self.assertAlmostEqual(fit.minimum.values[0], 700.0, delta=1.0)

    def test_peak_wraps_into_half_period(self):
        # peak = 165 deg is equivalent to -15 deg; must report 165.
        values = [
            2000 + 500 * math.cos(math.radians(2 * (theta - 165)))
            for theta in (0, 45, 90, 135)
        ]
        stack = self._stack_from_rows([values])
        fit = fit_stack(stack)
        self.assertAlmostEqual(fit.peak_angle.values[0], 165.0, delta=0.01)
        self.assertTrue(0.0 <= fit.peak_angle.values[0] < 180.0)

    def test_flat_pixel_is_angle_uncertain(self):
        stack = self._stack_from_rows([[5000, 5000, 5000, 5000]])
        fit = fit_stack(stack, angle_threshold=0.05)
        self.assertEqual(fit.classification[0], CODE_UNCERTAIN)
        self.assertTrue(math.isnan(fit.peak_angle.values[0]))
        self.assertTrue(fit.reliable.get(0, 0))

    def test_black_pixel_is_angle_uncertain(self):
        # All-zero samples must not be reported as a 0-degree bright spot.
        stack = self._stack_from_rows([[0, 0, 0, 0]])
        fit = fit_stack(stack)
        self.assertEqual(fit.classification[0], CODE_UNCERTAIN)
        self.assertTrue(math.isnan(fit.peak_angle.values[0]))
        self.assertEqual(fit.amplitude.values[0], 0.0)

    def test_overexposed_is_not_estimable(self):
        stack = self._stack_from_rows(
            [[65535, 30000, 20000, 30000]]
        )
        fit = fit_stack(stack)
        self.assertEqual(fit.classification[0], CODE_UNRELIABLE)
        self.assertTrue(fit.overexposed.get(0, 0))
        self.assertFalse(fit.reliable.get(0, 0))
        self.assertTrue(math.isnan(fit.peak_angle.values[0]))
        # Float data is retained for viewing.
        self.assertEqual(stack.images[0].get(0, 0), 65535.0)

    def test_reduction_interpolation(self):
        values = [
            1000 + 400 * math.cos(math.radians(2 * (theta - 60)))
            for theta in (0, 45, 90, 135)
        ]
        stack = self._stack_from_rows([values])
        fit = fit_stack(stack)
        full = suppress_reflection(fit, reduction=1.0)
        half = suppress_reflection(fit, reduction=0.5)
        none = suppress_reflection(fit, reduction=0.0)
        # Integer 16-bit quantization allows roughly +-1 unit of rounding.
        self.assertAlmostEqual(full.reference.values[0], 600.0, delta=1.0)
        self.assertAlmostEqual(half.reference.values[0], 800.0, delta=1.0)
        self.assertAlmostEqual(none.reference.values[0], 1000.0, delta=1.0)

    def test_negative_clamp_is_counted(self):
        # mean=50, amp=100 -> minimum -50: pre-clip plane stays negative,
        # the clipped reference lands on zero and the event is counted.
        stack = self._stack_from_rows([[0, 0, 200, 0]])
        fit = fit_stack(stack, angle_threshold=0.01)
        self.assertAlmostEqual(fit.minimum.values[0], -50.0, delta=1.0)
        suppression = suppress_reflection(
            fit, preserve_uniform=False
        )
        self.assertEqual(suppression.negative_clip_count, 1)
        self.assertEqual(suppression.reference_clipped.values[0], 0.0)
        self.assertLess(suppression.reference.values[0], 0.0)

        # A pixel whose minimum is zero is clamped onto zero, not counted.
        stack2 = self._stack_from_rows([[0, 100, 200, 100]])
        fit2 = fit_stack(stack2, angle_threshold=0.01)
        suppression2 = suppress_reflection(fit2)
        self.assertEqual(suppression2.negative_clip_count, 0)
        self.assertEqual(suppression2.reference_clipped.values[0], 0.0)

    def test_uniform_white_marker_preserved(self):
        # Bright constant pixel: uncertain but above the uniform threshold.
        stack = self._stack_from_rows([[50000] * 4])
        fit = fit_stack(stack, angle_threshold=0.05)
        suppression = suppress_reflection(
            fit, reduction=1.0, preserve_uniform=True,
            uniform_threshold=0.05,
        )
        self.assertTrue(suppression.preserved_uniform.get(0, 0))
        self.assertAlmostEqual(suppression.reference.values[0], 50000.0)
        suppression2 = suppress_reflection(
            fit, preserve_uniform=False
        )
        self.assertFalse(suppression2.preserved_uniform.get(0, 0))

    def test_invalid_reduction_rejected(self):
        stack = self._stack_from_rows([[1, 2, 3, 4]])
        fit = fit_stack(stack)
        with self.assertRaises(ValueError):
            suppress_reflection(fit, reduction=1.5)


class SampleSetTests(unittest.TestCase):
    def test_three_features_classify_as_documented(self):
        sample = generate_images()
        frames = sample.images
        stack = align_images(frames, [(0, 0)] * 4)
        fit = fit_stack(stack, angle_threshold=0.05)
        suppression = suppress_reflection(fit)

        def idx(point):
            _, x, y = point
            return y * stack.images[0].width + x

        spot_i = idx(sample.points[0])
        marker_i = idx(sample.points[1])
        clip_i = idx(sample.points[2])

        # Known polarized spot: recovered mean/amplitude/peak within rounding.
        self.assertEqual(fit.classification[spot_i], CODE_ESTIMATED)
        self.assertAlmostEqual(fit.mean.values[spot_i], SPOT["mean"], delta=1.5)
        self.assertAlmostEqual(
            fit.amplitude.values[spot_i], SPOT["amplitude"], delta=1.5
        )
        self.assertAlmostEqual(
            fit.peak_angle.values[spot_i], SPOT["peak"], delta=0.05
        )

        # White marker: constant, bright -> angle uncertain and preserved.
        self.assertEqual(fit.classification[marker_i], CODE_UNCERTAIN)
        self.assertTrue(suppression.preserved_uniform.bits[marker_i])
        self.assertAlmostEqual(
            suppression.reference.values[marker_i], MARKER["level"], delta=1.5
        )

        # Clip patch: only the 0-degree frame is at the ceiling.
        self.assertEqual(fit.classification[clip_i], CODE_UNRELIABLE)
        self.assertTrue(fit.overexposed.bits[clip_i])
        self.assertEqual(frames[0].get(CLIP["x"] + 4, CLIP["y"] + 4), 65535)
        self.assertLess(frames[1].get(CLIP["x"] + 4, CLIP["y"] + 4), 65535)

    def test_sample_files_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            paths, sample = write_sample_set(tmp)
            self.assertEqual(len(paths), 4)
            loaded = [read_png(p) for p in paths]
            for image, original in zip(loaded, sample.images):
                self.assertEqual(list(image.samples), list(original.samples))
                self.assertEqual(image.bit_depth, 16)


class CliEndToEndTests(unittest.TestCase):
    def test_make_samples_then_process(self):
        with tempfile.TemporaryDirectory() as tmp:
            sample_dir = os.path.join(tmp, "samples")
            rc = main(["make-samples", "-o", sample_dir])
            self.assertEqual(rc, 0)
            inputs = [
                os.path.join(sample_dir, f"sample_{a}.png")
                for a in ("000", "045", "090", "135")
            ]
            out_dir = os.path.join(tmp, "out")
            points = (
                "spot_peak30:18:18,white_marker:24:24,"
                "clip_peak30:86:18,background:64:100"
            )
            rc = main([
                "process", *inputs, "-o", out_dir,
                "--points", points,
            ])
            self.assertEqual(rc, 0)

            # All documented outputs exist and are readable.
            expected = [
                "reflection_intensity.png",
                "reference_suppressed.png",
                "mean_brightness.png",
                "peak_angle.png",
                "classification.png",
                "mask_overexposed.png",
                "mask_outside_valid.png",
                "mask_reliable.png",
                "mask_preserved_uniform.png",
                "summary.csv",
                "sample_table.csv",
                "report.json",
            ]
            for name in expected:
                self.assertTrue(
                    os.path.exists(os.path.join(out_dir, name)), name
                )

            with open(os.path.join(out_dir, "report.json"),
                      encoding="utf-8") as handle:
                report = json.load(handle)
            region = report["common_region_in_image0"]
            self.assertEqual(
                (region["x0"], region["y0"], region["width"], region["height"]),
                (0, 0, 128, 128),
            )
            self.assertGreater(report["counts"]["not_estimable"], 0)
            self.assertGreater(report["counts"]["angle_uncertain"], 0)
            self.assertGreater(report["counts"]["bright_spot"], 0)

            with open(os.path.join(out_dir, "sample_table.csv"),
                      encoding="utf-8") as handle:
                rows = {row["name"]: row
                        for row in csv.DictReader(handle)}
            self.assertEqual(
                rows["spot_peak30"]["class"], CLASS_ESTIMATED
            )
            self.assertAlmostEqual(
                float(rows["spot_peak30"]["peak_angle_deg"]),
                SPOT["peak"], delta=0.05,
            )
            self.assertEqual(
                rows["white_marker"]["class"], CLASS_UNCERTAIN
            )
            self.assertEqual(
                rows["white_marker"]["preserved_uniform"], "1"
            )
            self.assertEqual(
                rows["clip_peak30"]["class"], CLASS_UNRELIABLE
            )
            self.assertEqual(
                rows["clip_peak30"]["peak_angle_deg"], ""
            )
            # Reference data stays viewable even for non-estimable pixels.
            self.assertGreater(
                float(rows["clip_peak30"]["reference_clipped"]), 0.0
            )

    def test_process_with_shifts_records_region(self):
        with tempfile.TemporaryDirectory() as tmp:
            sample_dir = os.path.join(tmp, "samples")
            main(["make-samples", "-o", sample_dir])
            inputs = [
                os.path.join(sample_dir, f"sample_{a}.png")
                for a in ("000", "045", "090", "135")
            ]
            out_dir = os.path.join(tmp, "shifted")
            rc = main([
                "process", *inputs, "-o", out_dir,
                "--shifts", "2:1,0:0,0:0,-1:0",
            ])
            self.assertEqual(rc, 0)
            with open(os.path.join(out_dir, "report.json"),
                      encoding="utf-8") as handle:
                report = json.load(handle)
            region = report["common_region_in_image0"]
            # x: max(0,2,0,-1)=2 .. min(128,130,128,127)=127; y: 1..128
            self.assertEqual(region["x0"], 2)
            self.assertEqual(region["y0"], 1)
            self.assertEqual(region["width"], 125)
            self.assertEqual(region["height"], 127)

    def test_process_with_masks_and_negative_clamp(self):
        with tempfile.TemporaryDirectory() as tmp:
            in_dir = os.path.join(tmp, "in")
            os.makedirs(in_dir)
            # Pixel (0,0) has a negative estimated minimum; pixel (1,1) of
            # frame 0 is masked out and must become not estimable.
            grids = [
                [[0, 180], [60, 60]],
                [[0, 180], [60, 60]],
                [[200, 180], [60, 60]],
                [[0, 180], [60, 60]],
            ]
            inputs = []
            for k, grid in enumerate(grids):
                flat = [grid[y][x] for y in range(2) for x in range(2)]
                path = os.path.join(in_dir, f"f{k}.png")
                write_png(path, GrayImage(2, 2, 8, flat))
                inputs.append(path)
            mask_paths = []
            for k in range(4):
                bits = [255] * 4 if k != 0 else [255, 255, 255, 0]
                path = os.path.join(in_dir, f"m{k}.png")
                write_png(path, GrayImage(2, 2, 8, bits))
                mask_paths.append(path)

            out_dir = os.path.join(tmp, "out")
            rc = main([
                "process", *inputs, "-o", out_dir,
                "--masks", ",".join(mask_paths),
            ])
            self.assertEqual(rc, 0)
            with open(os.path.join(out_dir, "report.json"),
                      encoding="utf-8") as handle:
                report = json.load(handle)
            counts = report["counts"]
            self.assertEqual(counts["not_estimable"], 1)
            self.assertEqual(counts["negative_clip"], 1)
            outside = read_png(
                os.path.join(out_dir, "mask_outside_valid.png")
            )
            self.assertEqual(list(outside.samples), [0, 0, 0, 255])

    def test_reduction_flag_changes_reference(self):
        with tempfile.TemporaryDirectory() as tmp:
            sample_dir = os.path.join(tmp, "samples")
            main(["make-samples", "-o", sample_dir])
            inputs = [
                os.path.join(sample_dir, f"sample_{a}.png")
                for a in ("000", "045", "090", "135")
            ]
            full_dir = os.path.join(tmp, "full")
            half_dir = os.path.join(tmp, "half")
            main(["process", *inputs, "-o", full_dir, "--reduction", "1.0"])
            main(["process", *inputs, "-o", half_dir, "--reduction", "0.5"])
            full = read_png(os.path.join(full_dir, "reference_suppressed.png"))
            half = read_png(os.path.join(half_dir, "reference_suppressed.png"))
            # The polarized spot keeps more of its brightness at 0.5.
            self.assertLess(full.get(18, 18), half.get(18, 18))
            # The constant white marker is unaffected by reduction.
            self.assertEqual(full.get(24, 24), half.get(24, 24))


if __name__ == "__main__":
    unittest.main(verbosity=2)
