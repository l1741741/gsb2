import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from fixtures import diagonal_weave, mask_from, paper, rect_mask, solid  # noqa: E402
from mural_composite.fusion import composite_patch, resolve_mode  # noqa: E402
from mural_composite.pngio import RGBImage  # noqa: E402


def _alpha_changed(base, result):
    changed = []
    for pixel in range(base.width * base.height):
        offset = pixel * 3
        if result.data[offset:offset + 3] != base.data[offset:offset + 3]:
            changed.append(pixel)
    return changed


class MaskZeroTests(unittest.TestCase):
    def test_zero_alpha_pixels_are_byte_identical_for_every_mode(self):
        base = paper(40, 30, level=205, grain=6)
        patch = diagonal_weave(24, 20, level=160, drop=45)
        mask = rect_mask(24, 20, 2, 2, 20, 17)
        for mode in ("overlay", "illumination", "edge"):
            result = composite_patch(base, patch, mask, (7, 5), mode)
            alpha = result.alpha.data
            for pixel, value in enumerate(alpha):
                if value == 0:
                    offset = pixel * 3
                    self.assertEqual(
                        result.image.data[offset:offset + 3],
                        base.data[offset:offset + 3],
                        f"{mode}: alpha-0 pixel {pixel} changed")
            self.assertEqual(result.stats["outside_mask_pixels_modified"], 0)

    def test_enclosed_hole_stays_base_colour(self):
        base = solid(20, 20, (200, 200, 200))
        patch = diagonal_weave(12, 12, level=70, drop=30)
        values = [0] * (12 * 12)
        for y in range(2, 10):
            for x in range(2, 10):
                values[y * 12 + x] = 255
        values[6 * 12 + 6] = 0  # one-pixel hole inside the selection
        mask = mask_from(12, 12, values)
        result = composite_patch(base, patch, mask, (4, 4), "illumination")
        self.assertEqual(result.stats["holes"], 1)
        # The hole is at canvas (10, 10) and must keep the base colour...
        self.assertEqual(result.image.pixel(10, 10), (200, 200, 200))
        # ...and the surrounding selection must really have been solved.
        changed = [
            result.image.pixel(10 + dx, 10 + dy)
            for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1))
        ]
        self.assertNotEqual(changed, [(200, 200, 200)] * 4)
        # 8x8 selection outline (32 edges) plus the 4 edges around the hole.
        self.assertEqual(result.stats["seam_error"]["edges"], 32 + 4)

    def test_fade_band_matches_mask_alpha(self):
        base = solid(16, 16, (220, 220, 220))
        patch = solid(10, 10, (120, 100, 80))
        values = [0] * 100
        for y in range(1, 9):
            for x in range(1, 9):
                values[y * 10 + x] = 40 + x * 20
        mask = mask_from(10, 10, values)
        result = composite_patch(base, patch, mask, (3, 3), "overlay")
        # Recompute the exact expected blend for every selected pixel from the
        # mask value and the fused patch pixel (overlay fuses the raw patch).
        for y in range(1, 9):
            for x in range(1, 9):
                a = values[y * 10 + x]
                weight = a / 255.0
                cx, cy = x + 3, y + 3
                expected = tuple(
                    round(220 + weight * (target - 220)) for target in (120, 100, 80))
                actual = result.image.pixel(cx, cy)
                for got, want in zip(actual, expected):
                    self.assertLessEqual(abs(got - want), 1,
                                         f"pixel {(cx, cy)} alpha {a}: {actual} vs {expected}")

    def test_alpha_bands_summarise_the_fade(self):
        base = solid(20, 10, (210, 210, 210))
        patch = solid(10, 10, (90, 90, 90))
        values = [0] * 100
        for y in range(10):
            for x in range(10):
                values[y * 10 + x] = 1 + (x * 25) % 255
        mask = mask_from(10, 10, values)
        result = composite_patch(base, patch, mask, (5, 0), "overlay")
        bands = result.stats["alpha_bands"]
        self.assertEqual(len(bands), 5)
        self.assertEqual(sum(band["pixels"] for band in bands), 100)
        populated = [band for band in bands if band["pixels"]]
        self.assertGreaterEqual(len(populated), 4)
        for band in populated:
            self.assertIsNotNone(band["mean_alpha"])
            self.assertGreaterEqual(band["min_alpha"], 1)
            self.assertLessEqual(band["max_alpha"], 255)
            # Every changed pixel equals the mask-weighted blend to within
            # integer rounding, so the fade band is fully re-checkable.
            self.assertLessEqual(band["max_deviation_from_expected_blend"], 1)
            self.assertGreater(band["mean_abs_change_from_base"], 0)


class GeometryTests(unittest.TestCase):
    def test_exported_canvas_uses_base_size(self):
        base = paper(37, 23)
        patch = diagonal_weave(20, 20)
        mask = rect_mask(20, 20, 2, 2, 18, 18)
        result = composite_patch(base, patch, mask, (-5, -4), "illumination")
        self.assertEqual((result.image.width, result.image.height), (37, 23))

    def test_offscreen_patch_counts_the_intersection(self):
        base = paper(30, 20)
        patch = diagonal_weave(16, 16)
        mask = rect_mask(16, 16, 1, 1, 15, 15)
        result = composite_patch(base, patch, mask, (20, 10), "overlay")
        stats = result.stats["coverage"]
        # Patch spans x 20..36, y 10..26 of a 30x20 canvas.
        self.assertEqual(result.stats["intersection"],
                         {"x": 20, "y": 10, "width": 10, "height": 10})
        self.assertEqual(stats["patch_pixels"], 256)
        self.assertEqual(stats["patch_pixels_inside_canvas"], 100)
        self.assertEqual(stats["patch_pixels_outside_canvas"], 156)
        self.assertEqual(stats["selected_pixels_total"], 196)
        # Mask columns 1..14 and rows 1..14 map to canvas x 21..34, y 11..24,
        # so columns 21..29 (9) and rows 11..19 (9) survive: 81 pixels.
        self.assertEqual(stats["selected_pixels_inside_canvas"], 81)
        self.assertEqual(stats["selected_pixels_outside_canvas"], 115)

    def test_fully_offscreen_patch_returns_base_unchanged(self):
        base = paper(12, 9, grain=3)
        patch = diagonal_weave(8, 8)
        mask = rect_mask(8, 8, 0, 0, 8, 8)
        result = composite_patch(base, patch, mask, (40, 40), "edge")
        self.assertEqual(result.image.data, base.data)
        self.assertEqual(result.stats["coverage"]["selected_pixels_inside_canvas"], 0)
        self.assertIn("outside", result.stats["notes"][0])
        self.assertEqual(result.alpha.data, bytes(12 * 9))

    def test_disjoint_regions_are_solved_independently(self):
        base = solid(24, 12, (200, 200, 200))
        patch = diagonal_weave(20, 10)
        values = [0] * 200
        for y in range(1, 8):
            for x in range(1, 6):
                values[y * 20 + x] = 255
        for y in range(1, 8):
            for x in range(13, 19):
                values[y * 20 + x] = 255
        mask = mask_from(20, 10, values)
        result = composite_patch(base, patch, mask, (2, 2), "illumination")
        self.assertEqual(result.stats["regions"], 2)
        # Two strip-shaped regions keep their base tone and their edges are
        # continuous: nothing between them changed.
        for y in range(12):
            self.assertEqual(result.image.pixel(9, y), (200, 200, 200))

    def test_single_pixel_selection_is_stable(self):
        base = solid(15, 15, (180, 180, 180))
        patch = solid(5, 5, (40, 40, 40))
        values = [0] * 25
        values[2 * 5 + 2] = 255
        mask = mask_from(5, 5, values)
        for mode in ("overlay", "illumination", "edge"):
            result = composite_patch(base, patch, mask, (5, 5), mode)
            self.assertEqual(result.stats["regions"], 1)
            self.assertEqual(result.stats["coverage"]["selected_pixels_inside_canvas"], 1)
            pixel = result.image.pixel(7, 7)
            if mode == "overlay":
                self.assertEqual(pixel, (40, 40, 40))
            else:
                # No interior gradient exists, so the point takes the mean of
                # its base surroundings and remains a plausible value.
                self.assertGreaterEqual(pixel[0], 170)

    def test_selection_covering_the_whole_canvas(self):
        base = paper(9, 7, level=200, grain=4)
        patch = diagonal_weave(9, 7, level=150)
        mask = rect_mask(9, 7, 0, 0, 9, 7)
        for mode in ("illumination", "edge"):
            result = composite_patch(base, patch, mask, (0, 0), mode)
            self.assertEqual(result.stats["regions"], 1)
            self.assertEqual(result.stats["coverage"]["selected_pixels_inside_canvas"],
                             63)
            self.assertEqual(result.stats["coverage"]["selected_pixels_outside_canvas"],
                             0)
            mean = sum(result.image.data) / len(result.image.data)
            base_mean = sum(base.data) / len(base.data)
            self.assertLess(abs(mean - base_mean), 6,
                            "full-canvas solve must not drift in brightness")
            self.assertTrue(any("Neumann" in note for note in result.stats["notes"]))

    def test_selection_touching_canvas_edge_solves_without_flux(self):
        base = paper(16, 12, level=205)
        patch = diagonal_weave(10, 10, level=150)
        mask = rect_mask(10, 10, 0, 0, 10, 10)
        result = composite_patch(base, patch, mask, (-3, -2), "edge")
        self.assertEqual(result.stats["regions"], 1)
        # The right part of the mask sits on the canvas; the left/top side is
        # off-canvas.  No NaN / crash, and the untouched right columns remain.
        for x in range(8, 16):
            self.assertEqual(result.image.pixel(x, 6), base.pixel(x, 6))


class FusionBehaviourTests(unittest.TestCase):
    def setUp(self):
        self.base = paper(60, 40, level=210, grain=5)
        self.patch = diagonal_weave(30, 26, level=168, drop=40)
        self.mask = rect_mask(30, 26, 2, 2, 28, 24)
        self.offset = (6, 5)

    def test_illumination_tracks_base_tone_and_keeps_weave_contrast(self):
        overlay = composite_patch(self.base, self.patch, self.mask, self.offset,
                                  "overlay")
        illuminated = composite_patch(self.base, self.patch, self.mask, self.offset,
                                      "illumination")
        mean_base = sum(self.base.data) / len(self.base.data)
        mean_overlay = _mean_inside(overlay, self.mask, self.offset)
        mean_fused = _mean_inside(illuminated, self.mask, self.offset)
        self.assertLess(abs(mean_fused - mean_base),
                        abs(mean_overlay - mean_base) / 2,
                        "illumination must pull the patch toward the base tone")
        # The weave must still be visible: adjacent stripe pixels differ.
        contrasts = _weave_contrast(illuminated.image, self.mask, self.offset)
        self.assertGreater(min(contrasts), 5,
                           "illumination erased the patch's fine texture")
        self.assertGreater(sum(contrasts) / len(contrasts), 0.7 * 40,
                           "the weave step should keep most of its contrast")

    def test_edge_mode_keeps_base_contour_that_crosses_the_selection(self):
        base = paper(40, 30, level=212)
        # A dark horizontal line across the whole base, at canvas row 18.
        data = bytearray(base.data)
        for x in range(40):
            offset = (18 * 40 + x) * 3
            data[offset:offset + 3] = bytes((40, 40, 40))
        base = RGBImage(40, 30, bytes(data))
        patch = diagonal_weave(24, 20, level=170, drop=36)
        mask = rect_mask(24, 20, 2, 2, 22, 18)
        offset = (8, 5)  # patch row 13 -> canvas row 18

        illumination = composite_patch(base, patch, mask, offset, "illumination")
        edge = composite_patch(base, patch, mask, offset, "edge")
        line_x = 12
        above = base.pixel(line_x, 17)[1]
        illum_line = illumination.image.pixel(line_x, 18)[1]
        edge_line = edge.image.pixel(line_x, 18)[1]
        # Contrast is how much darker the crossing line stays than the
        # unmodified rows above and below it.
        illum_contrast = above - illum_line
        edge_contrast = above - edge_line
        self.assertGreater(edge_contrast, 1.5 * abs(illum_contrast),
                           "edge mode must preserve the base's stronger contour")
        self.assertGreater(edge_contrast, 100,
                           "the dark contour should still read as a line")
        self.assertLess(illum_contrast, 60,
                        "illumination mode is expected to wash the contour out")

    def test_smooth_seam_for_illumination_and_edge(self):
        overlay = composite_patch(self.base, self.patch, self.mask, self.offset,
                                  "overlay")
        illuminated = composite_patch(self.base, self.patch, self.mask, self.offset,
                                      "illumination")
        self.assertLess(illuminated.stats["seam_error"]["mean_abs"],
                        overlay.stats["seam_error"]["mean_abs"] - 5,
                        "illumination should visibly reduce the seam step")

    def test_overlay_is_the_raw_patch_inside_the_mask(self):
        result = composite_patch(self.base, self.patch, self.mask, self.offset,
                                 "overlay")
        for y in range(2, 24):
            for x in range(2, 28):
                self.assertEqual(
                    result.image.pixel(x + self.offset[0], y + self.offset[1]),
                    self.patch.pixel(x, y))


def _mean_inside(result, mask, offset):
    total = count = 0
    for y in range(mask.height):
        for x in range(mask.width):
            if mask.data[y * mask.width + x] == 255:
                cx, cy = x + offset[0], y + offset[1]
                if 0 <= cx < result.image.width and 0 <= cy < result.image.height:
                    pixel = result.image.pixel(cx, cy)
                    total += sum(pixel)
                    count += 3
    return total / count


def _weave_contrast(image, mask, offset):
    """Steps across a weave stripe edge, excluding clipped pixels."""
    contrasts = []
    for y in range(mask.height):
        for x in range(mask.width):
            if mask.data[y * mask.width + x] != 255:
                continue
            # Only the transition into a stripe phase (3 -> 0) carries a step;
            # other neighbouring phases have the same level.
            if (x + y) % 4 != 3:
                continue
            cx, cy = x + offset[0], y + offset[1]
            if not (0 <= cx < image.width - 1 and 0 <= cy < image.height):
                continue
            contrasts.append(abs(image.pixel(cx, cy)[1] - image.pixel(cx + 1, cy)[1]))
    return contrasts


class LayerOrderTests(unittest.TestCase):
    def test_layers_compose_in_order_on_the_previous_result(self):
        base = solid(30, 20, (200, 200, 200))
        first_patch = solid(20, 16, (150, 150, 150))
        first_mask = rect_mask(20, 16, 2, 2, 18, 14)
        second_patch = solid(10, 10, (90, 90, 90))
        second_mask = rect_mask(10, 10, 0, 0, 10, 10)
        first = composite_patch(base, first_patch, first_mask, (2, 2), "overlay")
        second = composite_patch(first.image, second_patch, second_mask, (10, 4),
                                 "overlay")
        # First covers canvas x4..20, y4..16; second covers x10..20, y4..14.
        self.assertEqual(second.image.pixel(14, 8), (90, 90, 90))
        # Outside the second layer but inside the first, the first survives.
        self.assertEqual(second.image.pixel(6, 8), (150, 150, 150))
        # Outside both, the base survives.
        self.assertEqual(second.image.pixel(2, 8), (200, 200, 200))

    def test_second_layer_is_solved_against_the_first_result(self):
        base = solid(40, 20, (210, 210, 210))
        first_patch = solid(20, 16, (60, 60, 60))
        first_mask = rect_mask(20, 16, 2, 2, 18, 14, base=None)
        first = composite_patch(base, first_patch, first_mask, (2, 2), "overlay")
        # A second patch right next to the first one must attach to the dark
        # first result, not the light original base.
        second_patch = solid(12, 12, (255, 255, 255))
        second_mask = rect_mask(12, 12, 1, 1, 11, 11)
        second = composite_patch(first.image, second_patch, second_mask, (20, 3),
                                 "illumination")
        between = second.image.pixel(18, 8)
        self.assertLess(between[0], 120,
                        "the solve should attach to the previous layer's dark "
                        "area, not the original light base")


class SeamReportTests(unittest.TestCase):
    def test_seam_error_fields_are_complete(self):
        base = paper(30, 20)
        patch = diagonal_weave(20, 15)
        mask = rect_mask(20, 15, 1, 1, 19, 14)
        result = composite_patch(base, patch, mask, (4, 3), "illumination")
        seam = result.stats["seam_error"]
        for key in ("edges", "mean_abs", "max_abs", "rms"):
            self.assertIn(key, seam)
        self.assertGreater(seam["edges"], 0)
        self.assertIsNotNone(seam["mean_abs"])

    def test_seam_error_is_none_when_nothing_is_selected(self):
        base = paper(10, 10)
        patch = diagonal_weave(5, 5)
        mask = mask_from(5, 5, [0] * 25)
        result = composite_patch(base, patch, mask, (1, 1), "edge")
        self.assertIsNone(result.stats["seam_error"]["mean_abs"])
        self.assertEqual(result.image.data, base.data)

    def test_mode_aliases_resolve(self):
        self.assertEqual(resolve_mode("normal"), "overlay")
        self.assertEqual(resolve_mode("Poisson"), "illumination")
        self.assertEqual(resolve_mode("max-gradient"), "edge")
        with self.assertRaises(ValueError):
            resolve_mode("psychic")

    def test_mismatched_patch_and_mask_raise(self):
        with self.assertRaises(ValueError):
            composite_patch(paper(10, 10), diagonal_weave(8, 8),
                            rect_mask(7, 8, 0, 0, 7, 8), (0, 0), "edge")


if __name__ == "__main__":
    unittest.main()
