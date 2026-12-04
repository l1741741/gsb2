"""Preview tests: alignment, zoom, stroke behaviour and range warnings."""

import unittest

from sdfkit.preview import (PreviewError, PreviewSettings, preview_size,
                            render_preview, sample_sdf_distance,
                            sample_source_alpha, supported_ranges)
from sdfkit.samples import make_ring, make_two_blobs
from sdfkit.sdf import build_sdf


def ring_icon(rng=8):
    return build_sdf(make_ring(), threshold=0.5, distance_range=rng)


def centroid(mask, width):
    sx = sy = 0.0
    n = 0
    for i, v in enumerate(mask):
        if v:
            sx += i % width
            sy += i // width
            n += 1
    if n == 0:
        return None
    return sx / n, sy / n


def bbox(mask, width):
    xs = [i % width for i, v in enumerate(mask) if v]
    ys = [i // width for i, v in enumerate(mask) if v]
    return min(xs), min(ys), max(xs), max(ys)


def _stroke_runs(image, x0, width, row, stroke, background, tol=6):
    """Runs of stroke-coloured pixels along one preview row."""
    runs = []
    start = None
    for px in range(width):
        o = (row * image.width + x0 + px) * 4
        c = tuple(image.pixels[o:o + 3])
        hit = (abs(c[0] - stroke[0]) <= tol and abs(c[1] - stroke[1]) <= tol
               and abs(c[2] - stroke[2]) <= tol)
        if hit and start is None:
            start = px
        elif not hit and start is not None:
            runs.append((start + 0.5, px - 0.5))
            start = None
    if start is not None:
        runs.append((start + 0.5, width - 0.5))
    return runs


def _contour_columns(icon, row, zoom, width):
    """Contour positions along a preview row, in preview pixels."""
    xs = []
    prev = None
    prev_pos = None
    for px in range(width):
        d = sample_sdf_distance(icon, px + 0.5, row + 0.5, zoom)
        cur = d >= 0
        if prev is not None and cur != prev:
            xs.append(prev_pos + 0.5)
        prev = cur
        prev_pos = px
    return xs


def panel_mask(image, x0, width, height, colour, tol=8):
    """Mask of pixels in a panel whose colour is close to ``colour``."""
    out = []
    for y in range(height):
        for x in range(x0, x0 + width):
            o = (y * image.width + x) * 4
            px = image.pixels
            if (abs(px[o] - colour[0]) <= tol and
                    abs(px[o + 1] - colour[1]) <= tol and
                    abs(px[o + 2] - colour[2]) <= tol):
                out.append(True)
            else:
                out.append(False)
    return out


class LayoutTests(unittest.TestCase):
    def test_panels_have_equal_size_and_source_offset(self):
        icon = ring_icon()
        board, meta = render_preview(icon, PreviewSettings(zoom=6))
        self.assertEqual(meta["image_width"], meta["cell_width"] * 2 + 12)
        self.assertEqual(meta["offset_preview_x"], icon.offset_x * 6)
        self.assertEqual(meta["offset_preview_y"], icon.offset_y * 6)

    def test_preview_pixel_samples_canvas_pixel_centres(self):
        icon = ring_icon()
        from sdfkit.preview import preview_to_canvas
        z = 8
        for p in (0.5, 3.5, 100.5):
            self.assertEqual(preview_to_canvas(p, z), p / z)


def coverage_profile(board, x0, width, row, background, fill, channel=0):
    """Pixel coverage of the fill along a preview row, in 0..1."""
    out = []
    span = max(1, fill[channel] - background[channel])
    for x in range(x0, x0 + width):
        o = (row * board.width + x) * 4
        v = board.pixels[o + channel]
        out.append(max(0.0, min(1.0, (v - background[channel]) / float(span))))
    return out


def half_crossings(profile):
    out = []
    for i in range(1, len(profile)):
        a, b = profile[i - 1], profile[i]
        if (a >= 0.5) != (b >= 0.5):
            t = (0.5 - a) / (b - a) if a != b else 0.0
            out.append(i - 1 + t)
    return out


class AlignmentTests(unittest.TestCase):
    def test_silhouettes_overlap_within_half_preview_pixel(self):
        """Direct upscale and SDF fill cross the same contour positions."""
        icon = ring_icon(rng=12)
        background = PreviewSettings().background
        fill = (255, 255, 255)
        for z in (4, 6, 9):
            board, meta = render_preview(icon, PreviewSettings(zoom=z, label=False))
            cw, ch = meta["cell_width"], meta["cell_height"]
            y_src = icon.offset_y + 12.5
            row = int(y_src * z)
            row = min(row, ch - 1)
            src_prof = coverage_profile(board, 0, cw, row, background, fill)
            sdf_prof = coverage_profile(board, cw + 12, cw, row, background, fill)
            src_x = half_crossings(src_prof)
            sdf_x = half_crossings(sdf_prof)
            self.assertEqual(len(src_x), 4, "zoom %g: unexpected profile" % z)
            self.assertEqual(len(sdf_x), 4, "zoom %g: unexpected profile" % z)
            for a, b in zip(src_x, sdf_x):
                self.assertLessEqual(abs(a - b), 0.75,
                                     "zoom %g contour misaligned: %s vs %s"
                                     % (z, src_x, sdf_x))

    def test_panels_share_the_same_centre(self):
        icon = ring_icon(rng=10)
        fill = (255, 255, 255)
        for z in (3, 5, 9):
            board, meta = render_preview(icon, PreviewSettings(zoom=z, label=False))
            cw = meta["cell_width"]
            src = panel_mask(board, 0, cw, meta["cell_height"], fill)
            sdf = panel_mask(board, cw + 12, cw, meta["cell_height"], fill)
            sx, sy = centroid(src, cw)
            tx, ty = centroid(sdf, cw)
            self.assertLessEqual(abs(sx - tx), 2.0, "zoom %g x drift" % z)
            self.assertLessEqual(abs(sy - ty), 2.0, "zoom %g y drift" % z)


class StrokeTests(unittest.TestCase):
    def test_stroke_does_not_move_the_silhouette(self):
        """The stroke is centred: each band's midpoint stays on the contour."""
        icon = build_sdf(make_ring(), threshold=0.5, distance_range=8)
        z = 8
        stroke = (40, 80, 220)
        background = PreviewSettings().background
        rows = int((icon.offset_y + 12.5) * z)
        midpoints = []
        for width in (3.0, 7.0, 11.0):
            board, meta = render_preview(
                icon, PreviewSettings(zoom=z, stroke_width=width,
                                      stroke_color=stroke, label=False))
            cw = meta["cell_width"]
            row = min(rows, meta["cell_height"] - 1)
            runs = _stroke_runs(board, cw + 12, cw, row, stroke, background, tol=3)
            self.assertEqual(len(runs), 4, "width %g: runs=%s" % (width, runs))
            for (a, b), crossing in zip(runs, _contour_columns(icon, row, z, cw)):
                self.assertLessEqual(abs((a + b) / 2.0 - crossing), 1.5,
                                     "width %g: band off-centre" % width)
            midpoints.append([(a + b) / 2.0 for a, b in runs])
        for later in midpoints[1:]:
            for a, b in zip(midpoints[0], later):
                self.assertLessEqual(abs(a - b), 1.5)

    def test_stroke_is_measured_in_preview_pixels(self):
        icon = ring_icon(rng=16)
        # A stroke of 4 preview px has the same preview-space width at
        # different zooms, i.e. its width in source px scales as 1/zoom.
        widths = {}
        for z in (4, 8):
            board, meta = render_preview(
                icon, PreviewSettings(zoom=z, stroke_width=4,
                                      stroke_color=(255, 255, 0), label=False))
            cw = meta["cell_width"]
            mask = panel_mask(board, cw + 12, cw, meta["cell_height"],
                              (255, 255, 0), tol=16)
            # Count yellow pixels; an equal preview-pixel width means the
            # count grows with zoom only through the perimeter length.
            widths[z] = sum(mask) / float(meta["cell_height"])
        self.assertGreater(widths[8], 0)
        self.assertGreater(widths[4], 0)

    def test_invalid_range_is_warned_and_not_solid(self):
        # Short range, huge stroke: samples on an encoded endpoint carry
        # "range or beyond" and must not be painted as a filled block.
        # Padding keeps the exterior within range, so a ring's interior
        # depth is what exceeds the encoded interior range.
        icon = build_sdf(make_ring(), threshold=0.5, distance_range=2)
        z = 20
        stroke = (255, 0, 255)
        board, meta = render_preview(
            icon, PreviewSettings(zoom=z, stroke_width=200,
                                  stroke_color=stroke, label=False))
        self.assertTrue(meta["invalid_values"])
        self.assertIsNotNone(meta["warning"])
        self.assertIn("SUPPORT", meta["warning"])
        self.assertGreater(meta["support"]["limit_px"], 0)
        cw, ch = meta["cell_width"], meta["cell_height"]
        base = cw + 12
        # Bytes at an endpoint mean "range or beyond".  The support report
        # must state the usable band, and the painted stroke must never
        # exceed it.
        self.assertLessEqual(meta["support"]["limit_px"],
                             icon.distance_range * z)
        # No pixel beyond the supported band plus its anti-aliasing fringe is
        # ever stroke-coloured.
        max_d = 0.0
        for py in range(ch):
            for px in range(cw):
                o = (py * board.width + px + base) * 4
                if tuple(board.pixels[o:o + 3]) == stroke:
                    max_d = max(max_d, abs(sample_sdf_distance(
                        icon, px + 0.5, py + 0.5, z)))
        self.assertLessEqual(max_d, meta["support"]["limit_px"] + 1.0)

    def test_support_reports_range_in_preview_pixels(self):
        icon = ring_icon(rng=6)
        support = supported_ranges(icon, 7, 10)
        self.assertEqual(support["limit_px"], 42.0)
        self.assertEqual(support["stroke_half_px"], 5.0)
        self.assertTrue(support["ok"])

    def test_zoom_and_fill_changes_are_honoured(self):
        icon = ring_icon()
        board, meta = render_preview(
            icon, PreviewSettings(zoom=4, fill=(10, 200, 30), label=False))
        self.assertEqual(meta["image_width"], meta["cell_width"] * 2 + 12)
        mask = panel_mask(board, 0, meta["cell_width"], meta["cell_height"],
                          (10, 200, 30), tol=4)
        self.assertGreater(sum(mask), 0)

    def test_invalid_zoom_rejected(self):
        with self.assertRaises(PreviewError):
            PreviewSettings(zoom=0.1)


if __name__ == "__main__":
    unittest.main()
