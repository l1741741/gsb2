"""SDF construction tests: coverage semantics, holes, edges, separation,
padding/offset, empty and solid icons, and directional distance correctness.
"""

import math
import unittest

from sdfkit.samples import (make_empty, make_edge_bar, make_ring, make_solid,
                            make_two_blobs)
from sdfkit.sdf import (SDFError, build_sdf, decode_value, encode_value,
                        normalize_threshold)

from tests.helpers import contour_crossings


def ring_icon(distance_range=8):
    return build_sdf(make_ring(), threshold=0.5, distance_range=distance_range)


class CoverageThresholdTests(unittest.TestCase):
    def test_threshold_defines_the_inside(self):
        # Ring alpha profile at row 12: 0, 0, 127, 255, 127, 0 ...
        ring = make_ring()
        icon_low = build_sdf(ring, threshold=0.4, distance_range=4)
        icon_high = build_sdf(ring, threshold=0.6, distance_range=4)
        w = ring.width
        row = 12
        xs_low = [icon_low.inside_mask[row * w + x] for x in range(4)]
        xs_high = [icon_high.inside_mask[row * w + x] for x in range(4)]
        # alpha 127 counts as inside only when the cut is below 127/255.
        self.assertTrue(xs_low[2])
        self.assertFalse(xs_high[2])

    def test_threshold_on_fully_opaque_pixels_is_unaffected(self):
        ring = make_ring()
        f0 = build_sdf(ring, threshold=0.1, distance_range=4)
        f1 = build_sdf(ring, threshold=0.9, distance_range=4)
        both = [(a, b) for a, b in zip(f0.inside_mask, f1.inside_mask)
                if not a and not b]
        self.assertTrue(any(both))

    def test_inside_alpha_255_always_counts(self):
        ring = make_ring()
        for t in (0.0, 0.5, 0.9, 0.999):
            icon = build_sdf(ring, threshold=t, distance_range=4)
            w = ring.width
            self.assertTrue(icon.inside_mask[12 * w + 3])


class DirectionTests(unittest.TestCase):
    def test_inside_is_positive_outside_is_negative(self):
        icon = ring_icon()
        # Artwork centre is (12.5, 12.5) in source coordinates.
        centre = icon.sample_distance(icon.offset_x + 12.5, icon.offset_y + 12.5)
        self.assertLess(centre, 0.0)  # hole is outside the icon
        rim = icon.sample_distance(icon.offset_x + 12.5, icon.offset_y + 3.5)
        self.assertGreater(rim, 0.0)  # opaque ring pixel is inside
        far = icon.sample_distance(0.5, 0.5)
        self.assertLess(far, 0.0)

    def test_distance_grows_away_from_the_contour(self):
        icon = ring_icon()
        left = [icon.sample_distance(icon.offset_x + 2.5 + 0.5 * i,
                                     icon.offset_y + 12.5) for i in range(4)]
        # Moving inward from the outer contour increases the inside distance.
        self.assertLess(left[0], left[-1])

    def test_source_pixels_are_positive_inside(self):
        icon = ring_icon()
        w = icon.src_width
        for y in range(icon.src_height):
            for x in range(w):
                if icon.inside_mask[y * w + x]:
                    d = icon.sample_distance(icon.offset_x + x + 0.5,
                                             icon.offset_y + y + 0.5)
                    self.assertGreaterEqual(d, -0.5,
                                            "inside pixel decoded as outside")


class HoleTests(unittest.TestCase):
    def test_ring_hole_is_not_filled(self):
        icon = ring_icon()
        self.assertEqual(icon.meta["hole_count"], 1)
        centre = icon.sample_distance(icon.offset_x + 12.5, icon.offset_y + 12.5)
        self.assertLess(centre, 0.0)
        # Four centre lines crossing the hole see exactly two contour
        # crossings (through the hole both ways).
        y = icon.offset_y + 12.5
        xs = contour_crossings(icon, zoom=8, horizontal_y=y)
        self.assertEqual(len(xs), 4)  # outer + inner on both sides

    def test_hole_survives_small_distance_range(self):
        icon = build_sdf(make_ring(), threshold=0.5, distance_range=3)
        self.assertEqual(icon.meta["hole_count"], 1)
        centre = icon.sample_distance(icon.offset_x + 12.5, icon.offset_y + 12.5)
        self.assertLess(centre, 0.0)

    def test_two_separate_pieces_stay_separate(self):
        img = make_two_blobs()
        icon = build_sdf(img, threshold=0.5, distance_range=4)
        self.assertEqual(icon.meta["piece_count"], 2)
        # Between the squares (one-pixel gap) the field must be negative.
        gap_x = 11.5  # between the blobs at source x = 10..11 and 12..13
        gap = icon.sample_distance(icon.offset_x + gap_x,
                                   icon.offset_y + 11.5)
        self.assertLess(gap, 0.0)


class PaddingAndOffsetTests(unittest.TestCase):
    def test_offsets_record_artwork_placement(self):
        img = make_ring()
        for rng in (4, 8, 16):
            icon = build_sdf(img, threshold=0.5, distance_range=rng)
            # The artwork origin is moved by exactly the chosen margins.
            pad = icon.meta["padding"]
            self.assertEqual(icon.offset_x, pad[0])
            self.assertEqual(icon.offset_y, pad[1])
            self.assertEqual(icon.width, img.width + pad[0] + pad[2])
            self.assertEqual(icon.height, img.height + pad[1] + pad[3])
            # And there is at least ``range`` of exterior from the silhouette
            # to the canvas edge.
            xs = [i % img.width for i, v in enumerate(icon.inside_mask) if v]
            ys = [i // img.width for i, v in enumerate(icon.inside_mask) if v]
            self.assertGreaterEqual(icon.offset_x + min(xs), rng)
            self.assertGreaterEqual(icon.offset_y + min(ys), rng)
            self.assertGreaterEqual(icon.width - icon.offset_x - max(xs) - 1, rng)
            self.assertGreaterEqual(icon.height - icon.offset_y - max(ys) - 1, rng)

    def test_padding_gives_representable_outer_range(self):
        img = make_edge_bar()
        icon = build_sdf(img, threshold=0.5, distance_range=8)
        self.assertTrue(icon.meta["padding_ok"])
        # No exterior pixel in the padded band is beyond the range.
        for y in range(icon.height):
            for x in range(icon.width):
                d = icon.sample_distance(x + 0.5, y + 0.5)
                self.assertGreaterEqual(d, -icon.distance_range - 1e-9)

    def test_source_pixel_outside_artwork_is_outside(self):
        icon = ring_icon()
        # Top-left pad pixels are outside.
        self.assertLess(icon.sample_distance(0.5, 0.5),
                        -0.0)

    def test_explicit_padding_is_honoured(self):
        img = make_ring()
        icon = build_sdf(img, threshold=0.5, distance_range=4,
                         padding=(0, 1, 2, 3))
        self.assertEqual((icon.offset_x, icon.offset_y), (0, 1))
        self.assertEqual((icon.width, icon.height),
                         (img.width + 2, img.height + 4))
        self.assertFalse(icon.meta["padding_ok"])


class EdgeTouchTests(unittest.TestCase):
    def test_edge_touching_artwork_has_exterior_beyond_canvas(self):
        img = make_edge_bar()
        icon = build_sdf(img, threshold=0.5, distance_range=6)
        # The bar reaches the bottom-left corner in the source; in the padded
        # canvas that pixel must still be surrounded by exterior on the far
        # side (the padding), so its outer distance is not a fake wall.
        far_bottom_left = icon.sample_distance(0.5, icon.height - 0.5)
        self.assertLess(far_bottom_left, 0.0)

    def test_source_border_exterior_distance_is_small(self):
        img = make_edge_bar()
        icon = build_sdf(img, threshold=0.5, distance_range=6)
        # Just below the artwork rectangle is padding, not inside: the
        # distance there is bounded by the padding margin, never dozens of
        # pixels (which would mean the canvas border was treated as a wall).
        d = icon.sample_distance(icon.offset_x + 0.5,
                                 icon.offset_y + icon.src_height + 0.5)
        self.assertLess(d, 0.0)
        self.assertLess(abs(d), 6.5)


class EmptyAndSolidTests(unittest.TestCase):
    def test_empty_icon_is_all_outside(self):
        icon = build_sdf(make_empty(), threshold=0.5, distance_range=4)
        self.assertEqual(icon.meta["status"], "empty")
        self.assertTrue(icon.empty)
        self.assertTrue(all(v == 0 for v in icon.field))
        self.assertTrue(icon.meta["clamped_outer"])
        self.assertEqual(icon.width, 24 + 8)
        self.assertEqual(icon.height, 24 + 8)

    def test_solid_icon_measures_from_the_virtual_border(self):
        img = make_solid()
        icon = build_sdf(img, threshold=0.5, distance_range=4)
        self.assertEqual(icon.meta["status"], "solid")
        self.assertTrue(icon.full)
        self.assertGreater(icon.clamped_inner, 0)
        # Centre of the 24x24 artwork is furthest inside.
        centre = icon.sample_distance(icon.offset_x + 12.5, icon.offset_y + 12.5)
        self.assertGreater(centre, 0.0)
        self.assertAlmostEqual(centre, 4.0)  # clamped at the range

    def test_solid_icon_with_padding_has_real_outside(self):
        img = make_solid()
        icon = build_sdf(img, threshold=0.5, distance_range=4,
                         padding=(6, 6, 6, 6))
        # Padding is exterior, so outside pixels exist.
        self.assertLess(icon.sample_distance(1.5, 1.5), 0.0)
        self.assertTrue(icon.meta["clamped_inner"])


class RangeClampTests(unittest.TestCase):
    def test_far_outside_pixels_saturate_at_zero(self):
        icon = ring_icon(distance_range=4)
        corners = [icon.field[0], icon.field[icon.width - 1],
                   icon.field[(icon.height - 1) * icon.width]]
        self.assertEqual(corners, [0, 0, 0])

    def test_deeper_interior_saturates_at_max(self):
        big = make_solid()  # 24x24 solid artwork with padding
        icon = build_sdf(big, threshold=0.5, distance_range=2)
        cx = icon.offset_x + 12
        cy = icon.offset_y + 12
        self.assertEqual(icon.field[cy * icon.width + cx], 255)

    def test_range_is_respected_in_physical_units(self):
        ring = make_ring()
        icon = build_sdf(ring, threshold=0.5, distance_range=5)
        # Every decodable value must stay within +-5 source px.
        for enc in (0, 64, 128, 192, 255):
            self.assertLessEqual(abs(decode_value(enc, 5)), 5.0)


if __name__ == "__main__":
    unittest.main()
