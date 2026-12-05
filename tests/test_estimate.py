"""Tests for leak estimation: delay, gain, polarity and reliability rules."""

import unittest

from micbleed import detect, dsp, estimate, fsnum


def band_noise(length, seed):
    """Deterministic, band-limited, chiff-like test signal."""
    import random
    rng = random.Random(seed)
    raw = [rng.gauss(0.0, 1.0) for _ in range(length)]
    out = []
    p1 = p2 = 0.0
    for value in raw:
        p1 = 0.6 * p1 + 0.4 * value
        p2 = 0.5 * p2 + 0.5 * p1
        out.append(p2)
    peak = max(abs(v) for v in out)
    return [v / peak * 0.25 for v in out]


def toned_phrase(length, seed):
    """A periodic phrase: this is what makes delay ambiguity real."""
    import math
    import random
    rng = random.Random(seed)
    freqs = [rng.uniform(120, 800) for _ in range(3)]
    return [0.2 * (math.sin(2 * math.pi * f * i / 48000)
                   + 0.5 * math.sin(2 * math.pi * 2 * f * i / 48000))
            for i in range(length) for f in freqs[:1]]


def build_pair(phrase_a, phrase_b, leaks, bits=16, offset_b=6000 + 1000):
    """Two tracks with known leaks, each phrase at its own time.

    A plays its phrase starting at sample 100, B at ``offset_b``.  The
    per-direction leaks use the delays and gains in ``leaks``.  Returns
    both tracks and the two calibration ranges, each covering its phrase
    (with the leading silence trimmed by the estimator).
    """
    n_a = max(len(phrase_a) + 100, offset_b + len(phrase_b) + 100) + 500
    n_b = n_a
    a = [0.0] * n_a
    b = [0.0] * n_b
    for i, value in enumerate(phrase_a):
        a[i + 100] = value
    for i, value in enumerate(phrase_b):
        b[i + offset_b] = value
    delay_ab, gain_ab = leaks.get(("A", "B"), (0, 0.0))
    delay_ba, gain_ba = leaks.get(("B", "A"), (0, 0.0))
    for i, value in enumerate(phrase_a):
        j = i + 100 + delay_ab
        if 0 <= j < n_b:
            b[j] += gain_ab * value
    for i, value in enumerate(phrase_b):
        j = i + offset_b + delay_ba
        if 0 <= j < n_a:
            a[j] += gain_ba * value
    track_a = fsnum.Track([round(v * 32768) for v in a], bits, 48000, "A")
    track_b = fsnum.Track([round(v * 32768) for v in b], bits, 48000, "B")
    return track_a, track_b, (100, 100 + len(phrase_a)), \
        (offset_b, offset_b + len(phrase_b))


class EstimateTest(unittest.TestCase):
    def test_recovers_a_signed_delay_and_signed_gain(self):
        phrase_a = band_noise(6000, 1)
        phrase_b = band_noise(6000, 2)
        a, b, cal_a, cal_b = build_pair(
            phrase_a, phrase_b,
            {("A", "B"): (7, 0.05), ("B", "A"): (-4, -0.03)})
        est_ab = estimate.estimate_direction(a, b, *cal_a, 48000)
        est_ba = estimate.estimate_direction(b, a, *cal_b, 48000)
        self.assertTrue(est_ab.ok, est_ab.reason)
        self.assertTrue(est_ba.ok, est_ba.reason)
        self.assertEqual(est_ab.delay, 7)
        self.assertEqual(est_ba.delay, -4)
        self.assertAlmostEqual(est_ab.gain, 0.05, delta=0.003)
        self.assertAlmostEqual(est_ba.gain, -0.03, delta=0.002)

    def test_reported_gain_matches_the_applied_integer_coefficient(self):
        phrase_a = band_noise(6000, 3)
        a, b, cal_a, _ = build_pair(phrase_a, phrase_a,
                                    {("A", "B"): (2, 0.1)})
        est = estimate.estimate_direction(a, b, *cal_a, 48000)
        self.assertTrue(est.ok)
        self.assertAlmostEqual(
            est.gain, fsnum.coef_from_int(est.coef_int), places=15)

    def test_silent_calibration_is_refused(self):
        silence = [0.0] * 6000
        a, b, cal_a, _ = build_pair(silence, band_noise(6000, 4),
                                    {("A", "B"): (3, 0.05)})
        est = estimate.estimate_direction(a, b, *cal_a, 48000)
        self.assertFalse(est.ok)
        self.assertIn("silent", est.reason)

    def test_tiny_calibration_is_refused(self):
        phrase = band_noise(6000, 5)
        a, b, cal_a, _ = build_pair(phrase, phrase,
                                    {("A", "B"): (3, 0.05)})
        est = estimate.estimate_direction(
            a, b, cal_a[0], cal_a[0] + 200, 48000)
        self.assertFalse(est.ok)
        self.assertIn("samples", est.reason)

    def test_no_leak_is_refused(self):
        phrase_a = band_noise(6000, 6)
        phrase_b = band_noise(6000, 7)
        a, b, cal_a, _ = build_pair(phrase_a, phrase_b, {})
        est = estimate.estimate_direction(a, b, *cal_a, 48000)
        self.assertFalse(est.ok)

    def test_repeated_phrase_is_refused_as_ambiguous(self):
        # A phrase made of long repeated notes has equally good copies at
        # every period multiple; the estimator must not guess between them.
        phrase = [0.2 for _ in range(6000)]
        for i in range(6000):
            phrase[i] = 0.2 * ((i % 240) < 120) * 1.0
        a, b, cal_a, _ = build_pair(phrase, phrase,
                                    {("A", "B"): (1, 0.05)})
        est = estimate.estimate_direction(a, b, *cal_a, 48000)
        self.assertFalse(est.ok)
        self.assertIn("ambiguous", est.reason)

    def test_target_dominating_its_own_material_is_refused(self):
        phrase_a = band_noise(6000, 8)
        phrase_b = band_noise(6000, 9)
        # B's own phrase is much louder than A's leak here.
        a, b, cal_a, cal_b = build_pair(phrase_a, phrase_b,
                                        {("A", "B"): (3, 0.02)})
        # B's phrase is 20 dB louder than usual, and it is playing at the
        # very same time as A's calibration phrase.
        for i, value in enumerate(phrase_b):
            b.samples[i + cal_a[0]] += round(20.0 * value * 32768)
        est = estimate.estimate_direction(a, b, *cal_a, 48000)
        self.assertFalse(est.ok)


class ActivityTest(unittest.TestCase):
    def test_leading_and_trailing_silence_are_trimmed(self):
        phrase = band_noise(6000, 11)
        a, b, cal_a, _ = build_pair(phrase, [0.0] * 6000,
                                    {("A", "B"): (2, 0.05)})
        # Widen A's calibration range with silence on both sides; the
        # estimate must still use only the phrase itself.
        padded_a = fsnum.Track(a.samples[:100] + [0] + a.samples[100:],
                               16, 48000, "A")
        padded_b = fsnum.Track(b.samples[:100] + [0] + b.samples[100:],
                               16, 48000, "B")
        est = estimate.estimate_direction(padded_a, padded_b,
                                          cal_a[0], cal_a[1] + 1, 48000)
        self.assertTrue(est.ok, est.reason)
        self.assertEqual((est.window[0], est.window[1]),
                         (cal_a[0] + 1, cal_a[1] + 1))


class GccTest(unittest.TestCase):
    def test_phase_correlation_rejects_a_harmonic_ambiguity(self):
        # A single tone has equally good copies one period apart; the phase
        # curve must report that as ambiguous rather than as one sharp peak.
        import math
        tone = [0.2 * math.sin(2.0 * math.pi * 300.0 * i / 48000)
                for i in range(6000)]
        target = [0.0] * 6000
        for i in range(6000 - 11):
            target[i + 11] = 0.05 * tone[i]
        lags = list(range(-200, 201))
        sharp = dsp.gcc_phat(tone, target, lags)
        best = max(range(len(sharp)), key=lambda i: abs(sharp[i]))
        self.assertEqual(lags[best], 11)
        self.assertFalse(dsp.sharp_peak(sharp))

    def test_noise_phrase_has_one_sharp_peak(self):
        phrase = band_noise(6000, 41)
        target = [0.0] * 6000
        for i in range(6000 - 7):
            target[i + 7] = 0.05 * phrase[i]
        lags = list(range(-200, 201))
        sharp = dsp.gcc_phat(phrase, target, lags)
        best = max(range(len(sharp)), key=lambda i: abs(sharp[i]))
        self.assertEqual(lags[best], 7)
        self.assertTrue(dsp.sharp_peak(sharp))


if __name__ == "__main__":
    unittest.main()
