"""Tests for the repair pipeline and its guarantees."""

import unittest

from materialmap.palette import PENDING_ID, Material, Palette
from materialmap.pipeline import (
    AUTO_DISTANCE,
    AUTO_NEIGHBOR,
    EXACT,
    MANUAL,
    PENDING,
    TRANSPARENT,
    PipelineError,
    RepairConfig,
    apply_manual_assignments,
    repair,
)

METAL = (220, 60, 60)
WOOD = (90, 170, 70)
FABRIC = (70, 110, 220)
TRIM = (240, 200, 40)
BG = (40, 40, 48)


def make_palette() -> Palette:
    return Palette(
        materials=[
            Material(0, "background", BG),
            Material(1, "metal", METAL),
            Material(2, "wood", WOOD),
            Material(3, "fabric", FABRIC),
            Material(4, "trim", TRIM),
        ],
        background_id=0,
    )


def rgba_image(width: int, height: int, fills) -> bytearray:
    """fills: callable(x, y) -> (r, g, b, a)."""
    out = bytearray(width * height * 4)
    for y in range(height):
        for x in range(width):
            i = (y * width + x) * 4
            out[i:i + 4] = fills(x, y)
    return out


def blend(a, b, t: float):
    return tuple(round(a[k] * (1 - t) + b[k] * t) for k in range(3)) + (255,)


class ExactAndTransparencyTests(unittest.TestCase):
    def test_exact_pixels_keep_id_and_status(self) -> None:
        pal = make_palette()
        img = rgba_image(3, 2, lambda x, y: (*METAL, 255))
        result = repair(img, 3, 2, pal, RepairConfig())
        self.assertTrue(all(s == EXACT for s in result.status))
        self.assertTrue(all(i == 1 for i in result.ids))

    def test_fully_transparent_becomes_background(self) -> None:
        pal = make_palette()
        img = rgba_image(2, 2, lambda x, y: (*METAL, 0))
        result = repair(img, 2, 2, pal, RepairConfig())
        self.assertTrue(all(s == TRANSPARENT for s in result.status))
        self.assertTrue(all(i == 0 for i in result.ids))

    def test_partial_alpha_is_not_background(self) -> None:
        # Semi-transparent pixels are still judged on RGB, never auto-bg.
        pal = make_palette()
        img = rgba_image(1, 1, lambda x, y: (*METAL, 128))
        result = repair(img, 1, 1, pal, RepairConfig())
        self.assertEqual(result.ids[0], 1)
        self.assertEqual(result.status[0], EXACT)


class ThinLineTests(unittest.TestCase):
    def test_one_pixel_exact_line_survives_foreign_surround(self) -> None:
        # A full-height exact trim column inside a solid metal field, with
        # blended fringes on both sides: the exact column must never be
        # overwritten despite being outnumbered.
        pal = make_palette()
        width, height = 9, 9

        def fills(x, y):
            if x == 4:
                return (*TRIM, 255)
            if x in (3, 5):
                return blend(TRIM, METAL, 0.5)
            return (*METAL, 255)

        img = rgba_image(width, height, fills)
        result = repair(img, width, height, pal, RepairConfig())
        for y in range(height):
            i = result.index(4, y)
            self.assertEqual(result.status[i], EXACT)
            self.assertEqual(result.ids[i], 4)
        self.assertEqual(result.counts_by_id[4], height)

    def test_long_exact_line_not_erased_by_majority_neighbors(self) -> None:
        pal = make_palette()
        width, height = 11, 11

        def fills(x, y):
            return (*TRIM, 255) if x == 5 else (*WOOD, 255)

        img = rgba_image(width, height, fills)
        result = repair(img, width, height, pal, RepairConfig())
        for y in range(height):
            i = result.index(5, y)
            self.assertEqual(result.ids[i], 4)
            self.assertEqual(result.status[i], EXACT)


class DistanceReclaimTests(unittest.TestCase):
    def test_close_single_material_is_reclaimed(self) -> None:
        pal = make_palette()
        # Slightly off-metal, far from every other table color.
        near_metal = (METAL[0] - 20, METAL[1] + 10, METAL[2] + 10)
        img = rgba_image(5, 5, lambda x, y: (*near_metal, 255))
        result = repair(img, 5, 5, pal, RepairConfig())
        # Interior pixels have no exact neighbors -> trust color.
        self.assertIn(AUTO_DISTANCE, result.status)
        self.assertTrue(all(i == 1 for i in result.ids))

    def test_equidistant_blend_goes_to_arbitration_not_guess(self) -> None:
        pal = make_palette()
        mid = blend(METAL, WOOD, 0.5)
        # Surround the blended center with exact metal on one side, exact
        # wood on the other, so neighborhood + edge can settle it.
        width = height = 5

        def fills(x, y):
            if x == 2 and y == 2:
                return mid
            return (*METAL, 255) if x < 2 else (*WOOD, 255)

        img = rgba_image(width, height, fills)
        result = repair(img, width, height, pal, RepairConfig())
        center = result.index(2, 2)
        self.assertNotEqual(result.status[center], EXACT)
        self.assertIn(result.ids[center], (1, 2, PENDING_ID))


class JunctionTests(unittest.TestCase):
    def test_three_way_corner_leaves_pending(self) -> None:
        pal = make_palette()
        # Three exact materials meeting around one center whose color sits
        # beyond the distance threshold of every table entry, while all three
        # materials are strongly represented in its neighborhood. No rule can
        # attribute the pixel, so it must stay pending for the artist.
        width = height = 9
        mystery = (128, 128, 128, 255)

        def fills(x, y):
            if x == 4 and y == 4:
                return mystery
            if x < 4:
                return (*METAL, 255)
            if y < 4:
                return (*WOOD, 255)
            return (*FABRIC, 255)

        img = rgba_image(width, height, fills)
        result = repair(img, width, height, pal, RepairConfig(distance_threshold=60))
        center = result.index(4, 4)
        self.assertEqual(result.status[center], PENDING)
        self.assertEqual(result.ids[center], PENDING_ID)
        self.assertEqual(len(result.pending), 1)
        self.assertIsNotNone(result.reasons[center])


class ManualAssignmentTests(unittest.TestCase):
    def _pending_result(self):
        pal = make_palette()
        width = height = 9
        mystery = (128, 128, 128, 255)

        def fills(x, y):
            if x == 4 and y == 4:
                return mystery
            if x < 4:
                return (*METAL, 255)
            if y < 4:
                return (*WOOD, 255)
            return (*FABRIC, 255)

        img = rgba_image(width, height, fills)
        return repair(img, width, height, pal, RepairConfig(distance_threshold=60))

    def test_assign_resolves_pending_and_counts(self) -> None:
        result = self._pending_result()
        before_pending = result.counts_by_status.get(PENDING, 0)
        self.assertGreater(before_pending, 0)
        report = apply_manual_assignments(result, {(4, 4): 3})
        self.assertEqual(report["manual"], 1)
        self.assertEqual(report["still_pending"], 0)
        i = result.index(4, 4)
        self.assertEqual(result.status[i], MANUAL)
        self.assertEqual(result.ids[i], 3)
        self.assertEqual(result.counts_by_status.get(PENDING, 0), before_pending - 1)
        self.assertEqual(result.counts_by_status[MANUAL], 1)
        self.assertEqual(result.pending, [])

    def test_unknown_id_and_out_of_range_rejected(self) -> None:
        result = self._pending_result()
        with self.assertRaises(PipelineError):
            apply_manual_assignments(result, {(4, 4): 99})
        with self.assertRaises(PipelineError):
            apply_manual_assignments(result, {(100, 100): 1})

    def test_assignment_to_decided_pixel_is_skipped(self) -> None:
        result = self._pending_result()
        report = apply_manual_assignments(result, {(0, 0): 2})
        self.assertEqual(report["already_decided"], 1)
        self.assertEqual(report["manual"], 0)
        # Original exact decision is untouched.
        self.assertEqual(result.status[result.index(0, 0)], EXACT)
        self.assertEqual(result.ids[result.index(0, 0)], 1)


class ConfigTests(unittest.TestCase):
    def test_invalid_thresholds_rejected(self) -> None:
        bad_configs = [
            {"distance_threshold": -1},
            {"neighborhood_radius": 0},
            {"support_threshold": 0},
            {"dominance_ratio": 1.0},
            {"foreign_fraction": 1.5},
            {"tie_break": "nope"},
            {"tie_margin": -0.1},
            {"metric": "cosine"},
        ]
        for overrides in bad_configs:
            with self.subTest(overrides=overrides):
                with self.assertRaises(PipelineError):
                    RepairConfig(**overrides).validate()

    def test_strict_distance_threshold_forces_more_pending(self) -> None:
        pal = make_palette()
        near_metal = (METAL[0] - 30, METAL[1] + 15, METAL[2] + 15)
        img = rgba_image(5, 5, lambda x, y: (*near_metal, 255))
        relaxed = repair(img, 5, 5, pal, RepairConfig(distance_threshold=120))
        strict = repair(img, 5, 5, pal, RepairConfig(distance_threshold=1.0))
        self.assertIn(AUTO_DISTANCE, relaxed.status)
        # With a near-zero threshold nothing can be reclaimed by color.
        self.assertNotIn(AUTO_DISTANCE, strict.status)


if __name__ == "__main__":
    unittest.main()
