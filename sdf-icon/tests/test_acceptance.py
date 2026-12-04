"""End-to-end verification of the repository's sample claims.

These tests mirror the checks that ``python3 -m sdfkit verify`` reports, but
they run under ``unittest`` so they can be part of CI.
"""

import unittest

from sdfkit.samples import (make_edge_bar, make_empty, make_ring, make_solid,
                            make_two_blobs)
from sdfkit.sdf import build_sdf
from sdfkit.verify import run_checks

from tests.helpers import contour_crossings


class HypothesisTests(unittest.TestCase):
    def test_ring_hole_is_preserved(self):
        icon = build_sdf(make_ring(), threshold=0.5, distance_range=8)
        self.assertEqual(icon.meta["hole_count"], 1)
        centre = icon.sample_distance(icon.offset_x + 12.5, icon.offset_y + 12.5)
        self.assertLess(centre, 0.0)
        self.assertGreater(icon.sample_distance(icon.offset_x + 3.5,
                                                icon.offset_y + 12.5), 0.0)

    def test_direction_is_consistent_around_the_contour(self):
        icon = build_sdf(make_ring(), threshold=0.5, distance_range=8)
        # Walk outwards from the covered pixel at (12.5, 3.5) toward the edge.
        samples = [icon.sample_distance(icon.offset_x + 12.5,
                                        icon.offset_y + 3.5 - s)
                   for s in (0.0, 1.0, 2.5, 3.2)]
        self.assertTrue(all(v > 0 for v in samples[:2]))
        self.assertLess(samples[-1], 0.0)

    def test_edge_touching_piece_has_exterior(self):
        icon = build_sdf(make_edge_bar(), threshold=0.5, distance_range=6)
        self.assertLess(icon.sample_distance(0.5, 0.5), 0.0)
        self.assertLess(icon.sample_distance(icon.width - 0.5,
                                             icon.height - 0.5), 0.0)

    def test_empty_and_solid_are_explicit(self):
        empty = build_sdf(make_empty(), threshold=0.5, distance_range=4)
        solid = build_sdf(make_solid(), threshold=0.5, distance_range=4)
        self.assertEqual(empty.meta["status"], "empty")
        self.assertTrue(all(v == 0 for v in empty.field))
        self.assertEqual(solid.meta["status"], "solid")
        self.assertGreater(solid.sample_distance(solid.offset_x + 12.5,
                                                 solid.offset_y + 12.5), 0.0)

    def test_range_change_does_not_shift_the_contour(self):
        image = make_ring()
        for zoom in (6, 10):
            positions = []
            for rng in (4, 8, 16):
                icon = build_sdf(image, threshold=0.5, distance_range=rng)
                xs = contour_crossings(icon, zoom,
                                       horizontal_y=icon.offset_y + 12.5)
                positions.append([round(x - icon.offset_x, 3) for x in xs])
            # overall centre is identical
            centres = [(p[0] + p[-1]) / 2.0 for p in positions]
            self.assertLess(max(centres) - min(centres), 0.02)
            # individual crossing noise is sub-quantisation
            for p in positions[1:]:
                for a, b in zip(positions[0], p):
                    self.assertLess(abs(a - b), 0.2)

    def test_two_separate_pieces_remain_separate(self):
        icon = build_sdf(make_two_blobs(), threshold=0.5, distance_range=4)
        self.assertEqual(icon.meta["piece_count"], 2)
        gap = icon.sample_distance(icon.offset_x + 11.5, icon.offset_y + 11.5)
        self.assertLess(gap, 0.0)

    def test_verify_report_is_green(self):
        result = run_checks()
        self.assertTrue(result["ok"], result)


if __name__ == "__main__":
    unittest.main()
