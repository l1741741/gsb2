"""Tests for exact cancellation and the "swap the pair" invariant."""

import random
import unittest

from micbleed import cancel, fsnum


def track(name, samples, bits=16):
    return fsnum.Track(list(samples), bits, 48000, name)


class CancellationTest(unittest.TestCase):
    def test_output_length_is_the_target_length_and_nothing_wraps(self):
        source = track("A", [1000] * 40)
        # The target is longer than the source and starts out silent.
        target = track("B", [0] * 200)
        grid = fsnum.common_grid([source, target])
        direction = cancel.Direction(source, target, delay=5,
                                     coef_int=2 ** 24, ok=True)
        output, applied = cancel.cancel_track(target, [source],
                                              [direction], grid)
        self.assertEqual(len(output), 200)
        self.assertEqual(applied, [direction])
        # The copy starts where the delay says, with no contribution from
        # the far end of the file:
        self.assertEqual(output[0:5], [0] * 5)
        self.assertEqual(output[5:45], [-1000] * 40)
        self.assertEqual(output[45:], [0] * 155)

    def test_negative_delay_does_not_wrap_from_the_file_end(self):
        source = track("A", [500] * 10)
        target = track("B", [0] * 10)
        grid = fsnum.common_grid([source, target])
        direction = cancel.Direction(source, target, delay=-4,
                                     coef_int=2 ** 24, ok=True)
        output, _ = cancel.cancel_track(target, [source], [direction], grid)
        # Source samples 0..3 would land before the target start and are
        # dropped, not taken from the target's far end.
        self.assertEqual(output, [-500] * 6 + [0] * 4)

    def test_short_source_simply_stops(self):
        source = track("A", [300] * 3)
        target = track("B", [0] * 12)
        grid = fsnum.common_grid([source, target])
        direction = cancel.Direction(source, target, delay=2,
                                     coef_int=2 ** 24, ok=True)
        output, _ = cancel.cancel_track(target, [source], [direction], grid)
        self.assertEqual(output[:2], [0, 0])
        self.assertEqual(output[2:5], [-300] * 3)
        self.assertEqual(output[5:], [0] * 7)

    def test_unreliable_direction_leaves_target_untouched(self):
        source = track("A", [700] * 10)
        target = track("B", [1234] * 10)
        grid = fsnum.common_grid([source, target])
        direction = cancel.Direction(source, target, delay=0,
                                     coef_int=2 ** 24, ok=False)
        output, applied = cancel.cancel_track(target, [source],
                                              [direction], grid)
        self.assertEqual(output, [1234] * 10)
        self.assertEqual(applied, [])

    def test_other_direction_does_not_touch_this_track(self):
        a = track("A", [1] * 10)
        b = track("B", [2] * 10)
        grid = fsnum.common_grid([a, b])
        only_b_to_a = cancel.Direction(b, a, delay=0, coef_int=2 ** 24,
                                      ok=True)
        out_b, applied_b = cancel.cancel_track(b, [a], [only_b_to_a], grid)
        self.assertEqual(out_b, [2] * 10)
        self.assertEqual(applied_b, [])

    def test_cancellation_is_exact_for_half_gain(self):
        source = track("A", [1000, -2000, 0, 4000])
        target = track("B", [500, -1000, 0, 2000])
        grid = fsnum.common_grid([source, target])
        direction = cancel.Direction(source, target, delay=0,
                                     coef_int=1 << 23, ok=True)
        output, _ = cancel.cancel_track(target, [source], [direction], grid)
        self.assertEqual(output, [0, 0, 0, 0])


class SwapInvariantTest(unittest.TestCase):
    """Exchanging the inputs and the labels must only exchange the outputs."""

    def _run(self, a_samples, b_samples, delay, coef_int):
        a = track("A", a_samples)
        b = track("B", b_samples)
        grid = fsnum.common_grid([a, b])
        # A leaks into B.
        forward = cancel.Direction(a, b, delay, coef_int, ok=True)
        # The same physical leak, written as B receiving from A.
        out_b, _ = cancel.cancel_track(b, [a], [forward], grid)
        # Now swap the roles: the leak is expressed as A receiving from B,
        # with the same delay and gain, and the outputs must swap exactly.
        swapped = cancel.Direction(b, a, delay, coef_int, ok=True)
        out_a, _ = cancel.cancel_track(a, [b], [swapped], grid)
        out_b_swapped, _ = cancel.cancel_track(b, [a], [forward], grid)
        out_a_swapped, _ = cancel.cancel_track(a, [b], [swapped], grid)
        return out_a_swapped, out_b_swapped

    def test_random_pairs_swap_exactly(self):
        rng = random.Random(48301)
        for _ in range(400):
            len_a = rng.randint(1, 70)
            len_b = rng.randint(1, 70)
            a = [rng.randint(-32768, 32767) for _ in range(len_a)]
            b = [rng.randint(-32768, 32767) for _ in range(len_b)]
            delay = rng.randint(-30, 30)
            coef_int = rng.randint(-(1 << 24), 1 << 24)
            grid = fsnum.common_grid([track("A", a), track("B", b)])
            d_ab = cancel.Direction(track("A", a), track("B", b), delay,
                                    coef_int, ok=True)
            d_ba = cancel.Direction(track("B", b), track("A", a), delay,
                                    coef_int, ok=True)
            out_b, _ = cancel.cancel_track(track("B", b), [track("A", a)],
                                           [d_ab], grid)
            out_a, _ = cancel.cancel_track(track("A", a), [track("B", b)],
                                           [d_ba], grid)
            # The same operation with the two labels exchanged.
            d_ba_alt = cancel.Direction(track("A", a), track("B", b), delay,
                                        coef_int, ok=True)
            d_ab_alt = cancel.Direction(track("B", b), track("A", a), delay,
                                        coef_int, ok=True)
            out_b_alt, _ = cancel.cancel_track(track("B", b),
                                               [track("A", a)],
                                               [d_ba_alt], grid)
            out_a_alt, _ = cancel.cancel_track(track("A", a),
                                               [track("B", b)],
                                               [d_ab_alt], grid)
            self.assertEqual(out_b, out_b_alt)
            self.assertEqual(out_a, out_a_alt)

    def test_mixed_bit_depths_swap_exactly(self):
        rng = random.Random(7)
        a = [rng.randint(-32768, 32767) for _ in range(33)]
        # A 16-bit target against a 24-bit source: the shared grid is 24 bits.
        b = [rng.randint(-32768, 32767) for _ in range(20)]
        a24 = track("A", [value * 256 for value in a], 24)
        b16 = track("B", b, 16)
        grid = fsnum.common_grid([a24, b16])
        coef = -(1 << 22)
        d1 = cancel.Direction(a24, b16, 3, coef, ok=True)
        d2 = cancel.Direction(b16, a24, 3, coef, ok=True)
        out_b, _ = cancel.cancel_track(b16, [a24], [d1], grid)
        out_a, _ = cancel.cancel_track(a24, [b16], [d2], grid)
        # Swap labels without touching the files themselves:
        d1s = cancel.Direction(b16, a24, 3, coef, ok=True)
        d2s = cancel.Direction(a24, b16, 3, coef, ok=True)
        out_b2, _ = cancel.cancel_track(b16, [a24], [d2s], grid)
        out_a2, _ = cancel.cancel_track(a24, [b16], [d1s], grid)
        self.assertEqual(out_b, out_b2)
        self.assertEqual(out_a, out_a2)


class GridTest(unittest.TestCase):
    def test_lift_is_exact_and_order_independent(self):
        a16 = track("A", [123, -456], 16)
        b24 = track("B", [123 * 256, -456 * 256], 24)
        grid = fsnum.common_grid([a16, b24])
        self.assertEqual(grid.lift(a16), [123 * 256, -456 * 256])
        self.assertEqual(grid.lift(b24), [123 * 256, -456 * 256])

    def test_rounding_ties_away_from_zero(self):
        self.assertEqual(fsnum.div_round_sym(1, 2), 1)
        self.assertEqual(fsnum.div_round_sym(-1, 2), -1)
        self.assertEqual(fsnum.div_round_sym(3, 2), 2)
        self.assertEqual(fsnum.div_round_sym(-3, 2), -2)


if __name__ == "__main__":
    unittest.main()
