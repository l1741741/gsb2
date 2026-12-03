"""Acceptance checks, runnable with ``python3 -m unittest discover tests``.

These are plain ``unittest`` tests (no pytest, no Pillow) so they run on a
stock Python installation.  Synthetic PNG bytes are produced with
``zlib``/``struct`` directly where a codec fixture is needed.
"""

from __future__ import annotations

import json
import os
import shutil
import struct
import sys
import tempfile
import unittest
import zlib
import array
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tiletool import demo, imaging, pngio, pyramid  # noqa: E402
from tiletool.layout import build_layouts, level_dimensions  # noqa: E402


def make_rgba(width, height, fill_alpha=255, seed=7):
    """Deterministic noisy RGBA image."""
    state = seed
    px = array.array("H", bytes(width * height * 8))
    for i in range(width * height * 4):
        state = (state * 1103515245 + 12345) & 0x7FFFFFFF
        value = (state >> 8) & 0xFF
        channel = i % 4
        px[i] = fill_alpha if channel == 3 else value
    return pngio.Image(width, height, 8, True, px)


def image_with(put, width, height):
    px = array.array("H", bytes(width * height * 8))
    for y in range(height):
        for x in range(width):
            r, g, b, a = put(x, y)
            base = (y * width + x) * 4
            px[base] = r
            px[base + 1] = g
            px[base + 2] = b
            px[base + 3] = a
    return pngio.Image(width, height, 8, True, px)


class TempDirTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="tiletool-test-")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_source(self, name, image):
        path = os.path.join(self.tmp, name)
        pngio.write_png(path, image)
        return path


# ---------------------------------------------------------------------------
# PNG codec


def encode_raw_png(width, height, bit_depth, color_type, rows, palette=None, trns=None):
    """Tiny PNG encoder used only for fixtures (filter 0 scanlines)."""
    raw = bytearray()
    for row in rows:
        raw.append(0)
        raw.extend(row)

    def chunk(kind, body):
        return (
            struct.pack(">I", len(body))
            + kind
            + body
            + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
        )

    out = bytearray(pngio.PNG_SIGNATURE)
    out += chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, bit_depth, color_type, 0, 0, 0))
    if palette is not None:
        out += chunk(b"PLTE", bytes(palette))
    if trns is not None:
        out += chunk(b"tRNS", bytes(trns))
    out += chunk(b"IDAT", zlib.compress(bytes(raw)))
    out += chunk(b"IEND", b"")
    return bytes(out)


class PngCodecTests(TempDirTest):
    def test_rgba_8bit_round_trip(self):
        image = make_rgba(7, 5)
        data = pngio.encode_png(image)
        decoded = pngio.decode_png(data)
        self.assertEqual((decoded.width, decoded.height), (7, 5))
        self.assertEqual(decoded.bit_depth, 8)
        self.assertTrue(decoded.has_alpha)
        self.assertEqual(decoded.pixels, image.pixels)

    def test_rgb_source_is_opaque_and_stored_as_rgb(self):
        image = image_with(lambda x, y: (x * 30 % 256, y * 40 % 256, 99, 255), 4, 3)
        image.has_alpha = False
        data = pngio.encode_png(image)
        self.assertIn(struct.pack(">IIBBBBB", 4, 3, 8, 2, 0, 0, 0), data)
        decoded = pngio.decode_png(data)
        self.assertFalse(decoded.has_alpha)
        self.assertEqual(decoded.pixels, image.pixels)

    def test_16bit_round_trip(self):
        px = array.array("H", [0, 65535, 12345, 40000, 1, 2, 3, 65000])
        image = pngio.Image(2, 1, 16, True, px)
        decoded = pngio.decode_png(pngio.encode_png(image))
        self.assertEqual(decoded.bit_depth, 16)
        self.assertEqual(decoded.pixels, image.pixels)

    def test_all_filter_types(self):
        # A 4x4 grayscale image encoded with each PNG filter type by hand.
        base = [10, 20, 30, 40, 20, 25, 35, 45, 30, 30, 40, 50, 40, 35, 45, 55]
        rows = [base[0:4], base[4:8], base[8:12], base[12:16]]
        filters = []
        prev = [0, 0, 0, 0]
        for row in rows:
            raw = [row[0]] + [row[i] - row[i - 1] for i in range(1, 4)]  # Sub
            filters.append(bytes([(v + 256) % 256 for v in raw]))
            prev = row
        # Simplest robust check: decode the same image re-encoded per filter.
        for filter_type in range(5):
            raw = bytearray()
            prev = [0, 0, 0, 0]
            for row in rows:
                raw.append(filter_type)
                for i in range(4):
                    a = row[i - 1] if i >= 1 else 0
                    b = prev[i]
                    c = prev[i - 1] if i >= 1 else 0
                    if filter_type == 0:
                        pred = 0
                    elif filter_type == 1:
                        pred = a
                    elif filter_type == 2:
                        pred = b
                    elif filter_type == 3:
                        pred = (a + b) // 2
                    else:
                        p = a + b - c
                        pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                        pred = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                    raw.append((row[i] - pred) % 256)
                prev = row

            def chunk(kind, body):
                return (
                    struct.pack(">I", len(body))
                    + kind
                    + body
                    + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
                )

            blob = bytearray(pngio.PNG_SIGNATURE)
            blob += chunk(b"IHDR", struct.pack(">IIBBBBB", 4, 4, 8, 0, 0, 0, 0))
            blob += chunk(b"IDAT", zlib.compress(bytes(raw)))
            blob += chunk(b"IEND", b"")
            decoded = pngio.decode_png(bytes(blob))
            for y in range(4):
                for x in range(4):
                    self.assertEqual(decoded.pixel(x, y), (rows[y][x],) * 3 + (255,))

    def test_palette_with_trns(self):
        palette = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]
        rows = [[0, 1, 2, 3], [3, 2, 1, 0]]
        blob = encode_raw_png(4, 2, 8, 3, rows, palette=palette, trns=[255, 128, 0, 255])
        decoded = pngio.decode_png(blob)
        self.assertEqual(decoded.pixel(0, 0), (255, 0, 0, 255))
        self.assertEqual(decoded.pixel(1, 0), (0, 255, 0, 128))
        self.assertEqual(decoded.pixel(2, 0), (0, 0, 255, 0))

    def test_adam7_interlaced(self):
        width, height = 9, 7
        image = make_rgba(width, height)
        # Re-encode the pixels into Adam7 passes with filter 0.
        passes = (
            (0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
            (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2),
        )
        raw = bytearray()
        for xoff, yoff, xstep, ystep in passes:
            pw = (width - xoff + xstep - 1) // xstep if width > xoff else 0
            ph = (height - yoff + ystep - 1) // ystep if height > yoff else 0
            if pw == 0 or ph == 0:
                continue
            for ry in range(ph):
                raw.append(0)
                y = yoff + ry * ystep
                for rx in range(pw):
                    x = xoff + rx * xstep
                    base = (y * width + x) * 4
                    raw.extend(array.array("B", image.pixels[base : base + 4]).tobytes())

        def chunk(kind, body):
            return (
                struct.pack(">I", len(body))
                + kind
                + body
                + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
            )

        blob = bytearray(pngio.PNG_SIGNATURE)
        blob += chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 1))
        blob += chunk(b"IDAT", zlib.compress(bytes(raw)))
        blob += chunk(b"IEND", b"")
        decoded = pngio.decode_png(bytes(blob))
        self.assertEqual(decoded.pixels, image.pixels)

    def test_corrupt_and_non_png_inputs(self):
        with self.assertRaises(pngio.PngError):
            pngio.decode_png(b"not a png")
        data = pngio.encode_png(make_rgba(3, 3))
        broken = bytearray(data)
        broken[20] ^= 0xFF  # corrupt IHDR body -> CRC mismatch
        with self.assertRaises(pngio.PngError):
            pngio.decode_png(bytes(broken))


# ---------------------------------------------------------------------------
# Level geometry and tile addressing


class LayoutTests(unittest.TestCase):
    def test_levels_end_when_image_fits_in_one_tile(self):
        layouts = build_layouts(1000, 400, 64, 0)
        last = layouts[-1]
        self.assertEqual(len(layouts), len(build_layouts(1000, 400, 64, 0)))
        self.assertLessEqual(max(last.width, last.height), 64)
        self.assertEqual(last.columns, 1)
        self.assertEqual(last.rows, 1)
        # Level 4 halves to 63x25, which still fits, and the pyramid stops
        # there rather than emitting an unnecessary further halving.
        self.assertEqual((last.width, last.height), (63, 25))
        self.assertEqual(level_dimensions(1000, 400, len(layouts)), (32, 13))

    def test_odd_dimensions_use_ceiling(self):
        self.assertEqual(level_dimensions(151, 103, 1), (76, 52))
        self.assertEqual(level_dimensions(151, 103, 2), (38, 26))
        self.assertEqual(level_dimensions(3, 3, 1), (2, 2))
        self.assertEqual(level_dimensions(1, 1, 5), (1, 1))

    def test_right_and_bottom_tiles_use_real_extent(self):
        layout = build_layouts(151, 103, 48, 0)[0]
        last = layout.content_rect(layout.columns - 1, layout.rows - 1)
        self.assertEqual(last, {"x": 144, "y": 96, "width": 7, "height": 7})

    def test_manifest_records_sizes_ranges_and_origins(self):
        layouts = build_layouts(151, 103, 48, 6)
        payload = layouts[0].to_json()
        self.assertEqual(payload["origin"], {"x": 0, "y": 0})
        self.assertEqual((payload["width"], payload["height"]), (151, 103))
        for tile in payload["tiles"]:
            rect = tile["content_rect"]
            self.assertEqual(tile["origin"], {"x": tile["file_rect"]["x"], "y": tile["file_rect"]["y"]})
            self.assertLessEqual(rect["x"] + rect["width"], 151)
            self.assertLessEqual(rect["y"] + rect["height"], 103)
            self.assertLessEqual(tile["file_rect"]["x"] + tile["file_rect"]["width"], 151)

    def test_source_rect_lookup_clips_and_returns_empty(self):
        layout = build_layouts(151, 103, 48, 0)[0]
        hits = layout.tiles_for_source_rect(151, 103, {"x": 150, "y": 100, "width": 50, "height": 50})
        self.assertEqual([t["path"] for t in hits], ["L0/2_3.png"])
        self.assertEqual(
            layout.tiles_for_source_rect(151, 103, {"x": 200, "y": 200, "width": 10, "height": 10}),
            [],
        )
        self.assertEqual(
            layout.tiles_for_source_rect(151, 103, {"x": -40, "y": -40, "width": 5, "height": 5}),
            [],
        )


# ---------------------------------------------------------------------------
# Pixel correctness: alpha and seams


class ImagingTests(unittest.TestCase):
    def test_transparent_rgb_never_bleeds(self):
        def put(x, y):
            if (x, y) in ((3, 3), (4, 4), (3, 4), (4, 3)):
                return (255, 255, 255, 128)  # half-transparent white stroke
            return (255, 0, 255, 0)  # transparent, residual magenta

        image = image_with(put, 8, 8)
        level = imaging.resample_region(image, 4, 4)
        surface = [level.pixel(x, y) for y in range(4) for x in range(4)]
        # Every pixel is either the stroke's white (partially transparent) or
        # fully transparent with zeroed colour.  No magenta anywhere.
        for r, g, b, a in surface:
            self.assertFalse(a > 0 and r > 0 and b > 0 and g == 0, "residual magenta leaked")
            if a == 0:
                self.assertEqual((r, g, b), (0, 0, 0))

    def test_transparent_rgb_value_does_not_change_output(self):
        def put_factory(residual):
            def put(x, y):
                if (x, y) in ((3, 3), (4, 4)):
                    return (255, 255, 255, 128)
                return residual + (0,) if len(residual) == 3 else residual

            return put

        a = image_with(put_factory((255, 0, 255)), 8, 8)
        b = image_with(put_factory((0, 0, 0)), 8, 8)
        self.assertEqual(
            imaging.resample_region(a, 5, 5).pixels,
            imaging.resample_region(b, 5, 5).pixels,
        )

    def test_tile_equals_whole_level_crop(self):
        source = image_with(
            lambda x, y: (x * 20 % 256, y * 17 % 256, (x + y) * 9 % 256,
                          (x * y) % 256),  # varies alpha as well
            233,
            171,
        )
        for level_index in (1, 2, 3):
            width, height = level_dimensions(233, 171, level_index)
            whole = imaging.resample_region(source, width, height)
            for layout_tile in build_layouts(233, 171, 32, 5)[level_index].tile_records():
                rect = layout_tile["file_rect"]
                region = imaging.resample_region(
                    source, width, height, rect["x"], rect["y"], rect["width"], rect["height"]
                )
                expected = pngio.crop(whole, rect["x"], rect["y"], rect["width"], rect["height"])
                self.assertEqual(region.pixels, expected.pixels, layout_tile["path"])

    def test_odd_source_covers_full_extent(self):
        source = image_with(lambda x, y: (x * 10, 100, 100, 255), 7, 5)
        level = imaging.resample_region(source, 3, 2)
        # Last destination column covers source columns 4..7 (all 3) and the
        # surviving red ramp reaches the final column, not just columns 0..5.
        # Destination column 2 covers source x in [4.667, 7): pixel 4 gets
        # 1/3 of the interval and pixels 5, 6 get all of it, so the last
        # surviving source column (x = 6) is fully weighted.  A naive
        # "drop the remainder" scaler would have produced ((0+1+2)*10)/3.
        expected = int(round((4 * (1.0 / 3.0) + 5 + 6) / (1.0 / 3.0 + 2.0) * 10))
        self.assertEqual(level.pixel(2, 0)[0], expected)
        self.assertEqual(level.pixel(2, 1)[0], expected)

    def test_alpha_weights_are_respected(self):
        # Right half opaque white, left half fully transparent; the midpoint
        # must be 50% alpha and white (not a duller colour).
        image = image_with(
            lambda x, y: (255, 255, 255, 255) if x >= 4 else (0, 128, 255, 0), 8, 4
        )
        level = imaging.resample_region(image, 2, 2)
        left = level.pixel(0, 0)
        self.assertEqual(left[3], 0)
        right = level.pixel(1, 0)
        self.assertEqual(right[:3], (255, 255, 255))
        self.assertEqual(right[3], 255)


# ---------------------------------------------------------------------------
# Pyramid build: overlap, stitching, failures


class BuildTests(TempDirTest):
    def test_overlap_tiles_crop_exactly(self):
        source = make_rgba(96, 64)
        path = self.write_source("src.png", source)
        out = os.path.join(self.tmp, "out")
        pyramid.build_pyramid(path, out, tile_size=32, overlap=6)
        manifest = pyramid.read_manifest(out)
        self.assertEqual(manifest["overlap"], 6)
        level = manifest["levels"][0]
        self.assertEqual(len(level["tiles"]), level["columns"] * level["rows"])
        for tile in level["tiles"]:
            content = tile["content_rect"]
            file_rect = tile["file_rect"]
            self.assertLessEqual(file_rect["x"], content["x"])
            self.assertLessEqual(file_rect["y"], content["y"])
            self.assertEqual(
                tile["overlap_margins"]["left"], content["x"] - file_rect["x"]
            )
            stored = pngio.read_png(os.path.join(out, tile["path"]))
            self.assertEqual((stored.width, stored.height),
                             (file_rect["width"], file_rect["height"]))

    def test_stitch_uses_content_only(self):
        source = make_rgba(96, 64)
        path = self.write_source("src.png", source)
        out = os.path.join(self.tmp, "out")
        pyramid.build_pyramid(path, out, tile_size=32, overlap=6)
        layouts = pyramid.manifest_layouts(pyramid.read_manifest(out))
        for layout in layouts:
            truth = imaging.resample_region(source, layout.width, layout.height)
            stitched = pyramid.stitch_level(layout, out)
            self.assertEqual(stitched.pixels, truth.pixels, f"level {layout.index}")

    def test_verify_detects_a_changed_tile(self):
        path = self.write_source("src.png", make_rgba(70, 50))
        out = os.path.join(self.tmp, "out")
        pyramid.build_pyramid(path, out, tile_size=32, overlap=4)
        verdict = pyramid.verify_pyramid(path, out)
        self.assertTrue(verdict["ok"], verdict["problems"])

        doctored = os.path.join(out, "L0", "0_0.png")
        tile = pngio.read_png(doctored)
        tile.pixels[0] = (tile.pixels[0] + 1) % 256
        pngio.write_png(doctored, tile)
        verdict = pyramid.verify_pyramid(path, out)
        self.assertFalse(verdict["ok"])
        kinds = {p["check"] for p in verdict["problems"]}
        self.assertIn("tile-vs-level", kinds)
        self.assertIn("whole-level", kinds)
        self.assertEqual({p["level"] for p in verdict["problems"]}, {0})

    def test_failed_image_keeps_original_and_earlier_output(self):
        good_path = self.write_source("good.png", make_rgba(40, 20))
        good_dir = os.path.join(self.tmp, "good-tiles")
        pyramid.build_pyramid(good_path, good_dir, tile_size=16)
        self.assertTrue(os.path.isfile(os.path.join(good_dir, "manifest.json")))

        bad_path = os.path.join(self.tmp, "bad.png")
        with open(bad_path, "wb") as handle:
            handle.write(b"not a png at all")
        before = open(bad_path, "rb").read()

        with self.assertRaises(pngio.PngError):
            pyramid.build_pyramid(bad_path, os.path.join(self.tmp, "bad-tiles"), tile_size=16)
        self.assertEqual(open(bad_path, "rb").read(), before)
        self.assertTrue(os.path.isfile(os.path.join(good_dir, "manifest.json")))

    def test_write_failure_reports_level_and_keeps_source(self):
        path = self.write_source("src.png", make_rgba(64, 48))
        out = os.path.join(self.tmp, "out")
        real_write = pngio.write_png

        def failing_write(target, image, compress_level=6):
            if "/L1/" in target:
                raise OSError("disk full")
            return real_write(target, image, compress_level)

        with mock.patch.object(pngio, "write_png", side_effect=failing_write):
            with self.assertRaises(pyramid.LevelError) as caught:
                pyramid.build_pyramid(path, out, tile_size=16)
        self.assertEqual(caught.exception.level_index, 1)
        self.assertIn("disk full", caught.exception.message)
        # Level 0 finished and stayed on disk; level 2 was not attempted.
        self.assertTrue(os.path.isfile(os.path.join(out, "L0", "0_0.png")))
        self.assertFalse(os.path.exists(os.path.join(out, "L2")))
        # The source still decodes to the original pixels.
        self.assertEqual(pngio.read_png(path).pixels, make_rgba(64, 48).pixels)


# ---------------------------------------------------------------------------
# Query semantics


class QueryTests(TempDirTest):
    def setUp(self):
        super().setUp()
        self.source = make_rgba(151, 103)
        self.path = self.write_source("src.png", self.source)
        self.out = os.path.join(self.tmp, "out")
        pyramid.build_pyramid(self.path, self.out, tile_size=48, overlap=6)
        self.layout1 = pyramid.manifest_layouts(pyramid.read_manifest(self.out))[1]

    def test_query_fully_outside_returns_empty(self):
        query = {"x": 500, "y": 500, "width": 10, "height": 10}
        self.assertEqual(
            pyramid.find_tiles(self.layout1, self.out, 151, 103, query), []
        )
        self.assertIsNone(
            pyramid.stitch_source_rect(self.layout1, self.out, 151, 103, query)
        )

    def test_query_crossing_boundary_is_clipped(self):
        query = {"x": 140, "y": 95, "width": 40, "height": 40}
        stitched = pyramid.stitch_source_rect(self.layout1, self.out, 151, 103, query)
        from tiletool.layout import source_rect_to_level

        level_rect = source_rect_to_level(151, 103, self.layout1.width, self.layout1.height,
                                          {"x": 140, "y": 95, "width": 11, "height": 8})
        expected_w = level_rect["width"]
        expected_h = level_rect["height"]
        self.assertEqual((stitched.width, stitched.height), (expected_w, expected_h))
        truth = imaging.resample_region(
            self.source,
            self.layout1.width,
            self.layout1.height,
            int(140 * self.layout1.width / 151),
            int(95 * self.layout1.height / 103),
            expected_w,
            expected_h,
        )
        self.assertEqual(stitched.pixels, truth.pixels)

    def test_four_tile_query_matches_whole_level(self):
        query = {"x": 80, "y": 80, "width": 30, "height": 20}
        hits = pyramid.find_tiles(self.layout1, self.out, 151, 103, query)
        self.assertEqual(len(hits), 4)
        stitched = pyramid.stitch_source_rect(self.layout1, self.out, 151, 103, query)
        from tiletool.layout import clamp_source_rect, source_rect_to_level

        level_rect = source_rect_to_level(
            151, 103, self.layout1.width, self.layout1.height,
            clamp_source_rect(151, 103, 80, 80, 30, 20),
        )
        whole = imaging.resample_region(
            self.source, self.layout1.width, self.layout1.height
        )
        expected = pngio.crop(
            whole, level_rect["x"], level_rect["y"], level_rect["width"], level_rect["height"]
        )
        self.assertEqual(stitched.pixels, expected.pixels)


# ---------------------------------------------------------------------------
# The documented acceptance image


class AcceptanceDemoTests(TempDirTest):
    def test_demo_self_check_passes(self):
        result = demo.run(quiet=True, keep=False)
        self.assertTrue(result["ok"], result["steps"])
        self.assertEqual(len(result["levels"]), 3)
        self.assertTrue(result["bottom_right_tile"]["inside_source"])
        self.assertEqual(result["query"]["tile_count"], 4)
        self.assertFalse(os.path.exists(result["temp_dir"]))  # cleaned up

    def test_demo_image_is_not_divisible(self):
        self.assertNotEqual(demo.WIDTH % demo.TILE_SIZE, 0)
        self.assertNotEqual(demo.HEIGHT % demo.TILE_SIZE, 0)
        self.assertGreater(demo.WIDTH // demo.TILE_SIZE, 1)
        self.assertGreater(demo.HEIGHT // demo.TILE_SIZE, 1)

    def test_keep_flag(self):
        result = demo.run(quiet=True, keep=True)
        self.assertTrue(os.path.isdir(result["output_dir"]))
        manifest = pyramid.read_manifest(result["output_dir"])
        self.assertEqual(manifest["source"]["width"], demo.WIDTH)
        shutil.rmtree(os.path.dirname(result["output_dir"]), ignore_errors=True)


# ---------------------------------------------------------------------------
# CLI


class CliTests(TempDirTest):
    def test_build_multiple_and_isolate_failure(self):
        from tiletool.cli import main

        good1 = self.write_source("a.png", make_rgba(60, 30))
        good2 = self.write_source("b.png", make_rgba(45, 45))
        bad = os.path.join(self.tmp, "broken.png")
        with open(bad, "wb") as handle:
            handle.write(b"\x89PNG\r\n\x1a\nbut truncated")
        root = os.path.join(self.tmp, "tiles")
        code = main(["build", good1, bad, good2, "-o", root, "-s", "16", "--verify"])
        self.assertEqual(code, 1)
        report = json.load(open(os.path.join(root, "build-report.json")))
        statuses = {os.path.basename(e["source"]): e["status"] for e in report["images"]}
        self.assertEqual(statuses["a.png"], "ok")
        self.assertEqual(statuses["b.png"], "ok")
        self.assertEqual(statuses["broken.png"], "failed")
        failed = next(e for e in report["images"] if e["status"] == "failed")
        self.assertIn("broken.png", failed["error"]["message"])
        for entry in report["images"]:
            if entry["status"] == "ok":
                self.assertTrue(os.path.isfile(os.path.join(entry["output_dir"], "manifest.json")))
                self.assertTrue(entry["verify"]["ok"])

    def test_query_cli_exit_codes(self):
        from tiletool.cli import main

        path = self.write_source("src.png", make_rgba(80, 60))
        root = os.path.join(self.tmp, "out")
        self.assertEqual(main(["build", path, "-o", root, "-s", "32"]), 0)
        image_dir = os.path.join(root, "src")
        inside = main(["query", image_dir, "--level", "0", "--x", "0", "--y", "0",
                       "--width", "10", "--height", "10"])
        outside = main(["query", image_dir, "--level", "0", "--x", "900", "--y", "900",
                        "--width", "10", "--height", "10"])
        self.assertEqual(inside, 0)
        self.assertEqual(outside, 3)


if __name__ == "__main__":
    unittest.main()
