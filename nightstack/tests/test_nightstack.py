"""Tests for nightstack.  Run with: python3 -m unittest discover -s nightstack/tests -t ."""

from __future__ import annotations

import json
import os
import shutil
import struct
import sys
import tempfile
import unittest
import zlib

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from nightstack import cli  # noqa: E402
from nightstack.engine import (  # noqa: E402
    MASK_BAD,
    MASK_OUTSIDE,
    MASK_TRANSIENT,
    STATUS_INSUFFICIENT,
    STATUS_OK,
    Frame,
    StackError,
    StackSettings,
    classify_samples,
    compute_stack,
    explain_point,
)
from nightstack.nightpng import PNGError, read_gray, write_gray  # noqa: E402


def make_frame(frame_id, dx, dy, exposure, width=8, height=6,
               value=100, star=None, bad=None):
    pixels = [value] * (width * height)
    if star is not None:
        sx, sy, level = star
        pixels[sy * width + sx] = level
    return Frame(
        frame_id=frame_id,
        path=frame_id,
        width=width,
        height=height,
        bit_depth=16,
        pixels=pixels,
        dx=dx,
        dy=dy,
        exposure=exposure,
        bad_mask=bad,
    )


def make_bad_mask(width, height, coords):
    pixels = [0] * (width * height)
    for x, y in coords:
        pixels[y * width + x] = 255
    return type(
        "Mask", (object,), {"width": width, "height": height, "pixels": pixels}
    )()


class PngTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="nightstack-test-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_roundtrip_8_bit(self):
        pixels = [((i * 37) % 256) for i in range(20)]
        path = os.path.join(self.tmp, "a.png")
        write_gray(path, 10, 2, 8, pixels)
        image = read_gray(path)
        self.assertEqual((image.width, image.height), (10, 2))
        self.assertEqual(image.bit_depth, 8)
        self.assertEqual(image.pixels, pixels)

    def test_roundtrip_16_bit(self):
        pixels = [((i * 4099) % 65536) for i in range(42)]
        path = os.path.join(self.tmp, "b.png")
        write_gray(path, 7, 6, 16, pixels)
        image = read_gray(path)
        self.assertEqual(image.bit_depth, 16)
        self.assertEqual(image.pixels, pixels)

    def test_rejects_color_png(self):
        # A minimal valid-looking PNG with color type 2 is rejected by IHDR check.
        path = os.path.join(self.tmp, "color.png")
        write_gray(path, 2, 1, 8, [1, 2])
        with open(path, "rb") as handle:
            data = handle.read()
        patched = data.replace(b"\x08\x00\x00\x00", b"\x08\x00\x02\x00", 1)
        with open(path, "wb") as handle:
            handle.write(patched)
        with self.assertRaises(PNGError):
            read_gray(path)

    def test_rejects_wrong_pixel_count(self):
        path = os.path.join(self.tmp, "c.png")
        with self.assertRaises(PNGError):
            write_gray(path, 4, 4, 8, [0] * 15)


def _png_chunk(ctype, body):
    return (
        struct.pack(">I", len(body))
        + ctype
        + body
        + struct.pack(">I", zlib.crc32(ctype + body) & 0xFFFFFFFF)
    )


def _write_raw_png(path, width, height, bit_depth, filter_rows,
                   color_type=0, interlace=0):
    raw = b"".join(bytes([ftype]) + row for ftype, row in filter_rows)
    data = b"\x89PNG\r\n\x1a\n"
    data += _png_chunk(
        b"IHDR",
        struct.pack(">IIBBBBB", width, height, bit_depth, color_type, 0, 0,
                    interlace),
    )
    data += _png_chunk(b"IDAT", zlib.compress(raw))
    data += _png_chunk(b"IEND", b"")
    with open(path, "wb") as handle:
        handle.write(data)


def _paeth(a, b, c):
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    return a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)


class PngFilterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="nightstack-filter-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _encode(self, rows, filters):
        encoded = []
        previous = [0] * len(rows[0])
        for ftype, row in zip(filters, rows):
            out = bytearray()
            for i, value in enumerate(row):
                left = row[i - 1] if i > 0 else 0
                up = previous[i]
                upper_left = previous[i - 1] if i > 0 else 0
                if ftype == 0:
                    predictor = 0
                elif ftype == 1:
                    predictor = left
                elif ftype == 2:
                    predictor = up
                elif ftype == 3:
                    predictor = (left + up) >> 1
                else:
                    predictor = _paeth(left, up, upper_left)
                out.append((value - predictor) & 0xFF)
            encoded.append(bytes(out))
            previous = row
        return encoded

    def test_all_filter_types(self):
        rows = [[10, 20, 30, 40], [50, 60, 70, 80]]
        encoded = self._encode(rows, [1, 4])
        path = os.path.join(self.tmp, "filters.png")
        _write_raw_png(path, 4, 2, 8, list(zip([1, 4], encoded)))
        image = read_gray(path)
        self.assertEqual(image.pixels, [10, 20, 30, 40, 50, 60, 70, 80])

    def test_average_filter(self):
        rows = [[1, 2, 3, 4]]
        encoded = self._encode(rows, [3])
        path = os.path.join(self.tmp, "avg.png")
        _write_raw_png(path, 4, 1, 8, list(zip([3], encoded)))
        self.assertEqual(read_gray(path).pixels, [1, 2, 3, 4])

    def test_interlaced_rejected(self):
        path = os.path.join(self.tmp, "interlaced.png")
        _write_raw_png(path, 2, 1, 8, [(0, bytes([1, 2]))], interlace=1)
        with self.assertRaises(PNGError):
            read_gray(path)

    def test_palette_rejected(self):
        path = os.path.join(self.tmp, "palette.png")
        _write_raw_png(path, 2, 1, 8, [(0, bytes([1, 2]))], color_type=3)
        with self.assertRaises(PNGError):
            read_gray(path)


class ShiftTests(unittest.TestCase):
    def test_shift_maps_output_to_shifted_frame_pixel(self):
        # Frame 0 defines the grid. Frame 1 has the same 300-count star but at
        # frame (4, 3), so its shift is (3, 2). The star must land at output
        # (1, 1), not at the frame position (4, 3).
        f0 = make_frame("f0", 0, 0, 1.0, star=(1, 1, 300))
        f1 = make_frame("f1", 3, 2, 1.0, star=(4, 3, 300))
        settings = StackSettings(reference=0, min_valid=2, clip_k=4,
                                 sigma_floor=6, out_bit_depth=16)
        result = compute_stack([f0, f1], settings)
        idx = 1 * 8 + 1
        self.assertEqual(result.stacks["mean"][idx], 300)
        self.assertEqual(result.stacks["robust"][idx], 300)
        self.assertEqual(result.coverage[idx], 2)

    def test_outside_frame_contributes_nothing(self):
        f0 = make_frame("f0", 0, 0, 1.0, value=100)
        f1 = make_frame("f1", 6, 0, 1.0, value=900)
        settings = StackSettings(reference=0, min_valid=1, out_bit_depth=16)
        result = compute_stack([f0, f1], settings)
        # Output x=7 reads frame x=13, outside the 8-pixel row.
        self.assertEqual(result.stacks["mean"][7], 100)
        self.assertEqual(result.coverage[7], 1)
        # Frame pixel x=7 maps to reference x=1, which is inside: it is used.
        self.assertEqual(result.frame_masks["robust"][1][7], 0)
        # Frame pixel x=0 maps to reference x=-6, outside the output.
        self.assertEqual(result.frame_masks["robust"][1][0], MASK_OUTSIDE)
        # Output x=0..1 read frame x=6..7, inside: both frames contribute.
        self.assertEqual(result.coverage[0], 2)
        self.assertGreater(result.stacks["mean"][0], 100)

    def test_negative_shift(self):
        f0 = make_frame("f0", 0, 0, 1.0, star=(6, 4, 500))
        f1 = make_frame("f1", -2, -1, 1.0, star=(4, 3, 500))
        settings = StackSettings(reference=0, min_valid=2, clip_k=4,
                                 sigma_floor=6, out_bit_depth=16)
        result = compute_stack([f0, f1], settings)
        self.assertEqual(result.stacks["mean"][4 * 8 + 6], 500)
        self.assertEqual(result.coverage[4 * 8 + 6], 2)


class BadPixelTests(unittest.TestCase):
    def test_bad_pixel_does_not_move_into_reference(self):
        # f1 has a hot pixel at frame (5, 2); its shift is (2, 0), so it would
        # land at reference (3, 2) if handled after shifting. It must instead
        # be excluded at frame (5, 2) and never brighten any output pixel.
        f0 = make_frame("f0", 0, 0, 1.0, value=100)
        mask = make_bad_mask(8, 6, [(5, 2)])
        f1 = make_frame("f1", 2, 0, 1.0, value=100, bad=mask)
        f1.pixels[2 * 8 + 5] = 60000
        settings = StackSettings(reference=0, min_valid=1, clip_k=4,
                                 sigma_floor=6, out_bit_depth=16)
        result = compute_stack([f0, f1], settings)
        self.assertEqual(result.stacks["mean"][2 * 8 + 3], 100)
        self.assertEqual(result.stacks["robust"][2 * 8 + 3], 100)
        self.assertEqual(result.bad_count[2 * 8 + 3], 1)
        # The defect remains traceable at its own frame position.
        self.assertEqual(result.frame_masks["robust"][1][2 * 8 + 5], MASK_BAD)
        self.assertEqual(result.aligned_masks["robust"][1][2 * 8 + 3], MASK_BAD)

    def test_bad_pixel_outside_output_still_reported(self):
        f0 = make_frame("f0", 0, 0, 1.0, value=100)
        mask = make_bad_mask(8, 6, [(0, 0)])
        f1 = make_frame("f1", 3, 0, 1.0, value=100, bad=mask)
        settings = StackSettings(reference=0, min_valid=1)
        result = compute_stack([f0, f1], settings)
        self.assertEqual(result.frame_masks["robust"][1][0], MASK_BAD)


class CombiningTests(unittest.TestCase):
    def test_transient_rejected_faint_persistent_kept(self):
        # Faint star value 112 in all frames; one frame has a 900 transient.
        frames = [
            make_frame("f%d" % i, 0, 0, 1.0, value=112) for i in range(6)
        ]
        frames[2].pixels[1] = 900
        settings = StackSettings(reference=0, min_valid=3, clip_k=4,
                                 sigma_floor=6)
        result = compute_stack(frames, settings)
        self.assertEqual(result.stacks["mean"][1], 243)  # (5*112+900)/6
        self.assertEqual(result.stacks["robust"][1], 112)
        self.assertEqual(result.transient_count["robust"][1], 1)
        self.assertEqual(result.frame_masks["robust"][2][1], MASK_TRANSIENT)

    def test_insufficient_samples_marked_and_dark(self):
        frames = [
            make_frame("f0", 0, 0, 1.0, value=50),
            make_frame("f1", 6, 0, 1.0, value=50),
        ]
        settings = StackSettings(reference=0, min_valid=3, out_bit_depth=16)
        result = compute_stack(frames, settings, modes=("mean",))
        self.assertEqual(result.stacks["mean"][0], 0)
        self.assertEqual(result.statuses["mean"][0], STATUS_INSUFFICIENT)
        self.assertEqual(result.counts["mean"][0], 2)
        self.assertEqual(result.statuses["mean"][7], STATUS_INSUFFICIENT)

    def test_exposure_normalization(self):
        f0 = make_frame("f0", 0, 0, 1.0, value=100)
        f1 = make_frame("f1", 0, 0, 0.5, value=50)
        settings = StackSettings(reference=0, min_valid=2)
        result = compute_stack([f0, f1], settings, modes=("mean",))
        self.assertEqual(result.stacks["mean"][0], 100)
        point = explain_point([f0, f1], settings, 0, 0)
        self.assertEqual(point["frames"][1]["normalized"], 100.0)

    def test_classify_zero_mad_uses_floor(self):
        values = [100.0, 100.0, 100.0, 100.0]
        keep, center, threshold = classify_samples(values, 4.0, 6.0, 3)
        self.assertEqual(center, 100.0)
        self.assertEqual(threshold, 6.0)
        self.assertTrue(all(keep))

    def test_explain_reports_bad_and_outside(self):
        mask = make_bad_mask(8, 6, [(6, 4)])
        f0 = make_frame("f0", 0, 0, 1.0, value=100)
        f1 = make_frame("f1", 4, 2, 2.0, value=400, bad=mask)
        settings = StackSettings(reference=0, min_valid=2, sigma_floor=6)
        summary = explain_point([f0, f1], settings, 2, 2)
        frame1 = summary["frames"][1]
        self.assertEqual(frame1["frame_x"], 6)
        self.assertEqual(frame1["frame_y"], 4)
        self.assertFalse(frame1["used"])
        self.assertEqual(frame1["reason"], "bad_mask")
        # Output (5, 0) reads frame 1 at (9, 2), outside its 8-pixel width.
        outside = explain_point([f0, f1], settings, 5, 0)["frames"][1]
        self.assertFalse(outside["in_frame"])
        self.assertEqual(outside["reason"], "outside_frame")

    def test_rejects_mismatched_sizes(self):
        f0 = make_frame("f0", 0, 0, 1.0, width=8, height=6)
        f1 = make_frame("f1", 0, 0, 1.0, width=7, height=6)
        with self.assertRaises(StackError):
            compute_stack([f0, f1], StackSettings(reference=0, min_valid=2))


class CliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="nightstack-cli-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_cli_runs_on_sample_manifest(self):
        samples = os.path.join(REPO_ROOT, "nightstack", "samples")
        out = os.path.join(self.tmp, "out")
        code = cli.main([
            "--manifest", os.path.join(samples, "manifest.json"),
            "--out", out, "--query", "11,9", "--quiet",
        ])
        self.assertEqual(code, 0)
        info_path = os.path.join(out, "stack_info.json")
        self.assertTrue(os.path.exists(info_path))
        with open(info_path, "r", encoding="utf-8") as handle:
            info = json.load(handle)
        self.assertEqual(info["queries"][0]["x"], 11)
        query = info["queries"][0]
        self.assertIn("f3", query["modes"]["robust"]["rejected_frames"])
        for name in ("stack_mean.png", "stack_robust.png",
                     "count_robust.png", "coverage.png"):
            self.assertTrue(os.path.exists(os.path.join(out, name)), name)

    def test_cli_rejects_bad_query(self):
        with self.assertRaises(SystemExit) as caught:
            cli.main([
                "--frame", os.path.join(REPO_ROOT, "nightstack", "samples",
                                        "frames", "f0.png"), "0", "0", "1.0",
                "--out", os.path.join(self.tmp, "bad"),
                "--query", "999,999", "--quiet",
            ])
        self.assertEqual(caught.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
