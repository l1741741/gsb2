"""Distance transform and encoding tests."""

import math
import unittest

from sdfkit.distance import distance_to_seeds
from sdfkit.sdf import SDFError, decode_value, encode_value, normalize_threshold


class DistanceTests(unittest.TestCase):
    def test_single_seed_distances_are_euclidean(self):
        w = h = 5
        seed = [False] * (w * h)
        seed[2 * w + 2] = True
        d = distance_to_seeds(seed, w, h)
        self.assertEqual(d[2 * w + 2], 0.0)
        self.assertEqual(d[2 * w + 3], 1.0)
        self.assertAlmostEqual(d[4 * w + 4], math.sqrt(8.0))

    def test_two_seeds_take_the_nearest(self):
        w, h = 1, 5
        seed = [True, False, False, False, True]
        d = distance_to_seeds(seed, w, h)
        self.assertEqual(d, [0.0, 1.0, 2.0, 1.0, 0.0])

    def test_no_seed_is_infinite(self):
        d = distance_to_seeds([False] * 4, 2, 2)
        self.assertTrue(all(v == float("inf") for v in d))

    def test_seed_mismatch_errors(self):
        with self.assertRaises(ValueError):
            distance_to_seeds([True], 2, 2)


class EncodingTests(unittest.TestCase):
    def test_outline_lands_on_midpoint(self):
        self.assertEqual(encode_value(0.0, 16), 128)

    def test_encoding_is_symmetric(self):
        for rng in (4, 8, 16, 32):
            for d in (0.5, 1.0, 2.5, 7.0):
                if d > rng:
                    continue
                hi = encode_value(d, rng)
                lo = encode_value(-d, rng)
                self.assertLessEqual(abs((hi - 128) + (lo - 128)), 1)

    def test_values_clamp_to_endpoints(self):
        self.assertEqual(encode_value(1000.0, 8), 255)
        self.assertEqual(encode_value(-1000.0, 8), 0)

    def test_decode_saturates(self):
        self.assertEqual(decode_value(0, 8), -8.0)
        self.assertEqual(decode_value(255, 8), 8.0)

    def test_normalize_threshold_accepts_fractions_and_bytes(self):
        self.assertEqual(normalize_threshold(0.5), 0.5)
        self.assertEqual(normalize_threshold(127), 127.0 / 255.0)
        with self.assertRaises(SDFError):
            normalize_threshold(-0.1)
        with self.assertRaises(SDFError):
            normalize_threshold(300)


if __name__ == "__main__":
    unittest.main()
