"""Tests for the sample generator: known delays, gains and regions."""

import os
import tempfile
import unittest

from micbleed import synth, wavio


class SynthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.directory = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_both_directions_carry_their_own_signed_delay(self):
        spec = synth.generate(self.directory, seed=1)
        self.assertEqual(spec.truth[("A", "B")], (7, 0.05))
        self.assertEqual(spec.truth[("B", "A")], (-5, -0.04))
        self.assertIn("A_mic.wav", os.listdir(self.directory))
        self.assertIn("B_mic.wav", os.listdir(self.directory))
        self.assertIn("A_clean.wav", os.listdir(self.directory))
        self.assertIn("B_clean.wav", os.listdir(self.directory))

    def test_files_have_different_lengths(self):
        spec = synth.generate(self.directory, seed=2)
        a = wavio.read_wav(spec.paths["A"])
        b = wavio.read_wav(spec.paths["B"])
        self.assertNotEqual(a.frames, b.frames)
        self.assertEqual(a.frames, spec.lengths[0])
        self.assertEqual(b.frames, spec.lengths[1])

    def test_regions_are_inside_the_files(self):
        spec = synth.generate(self.directory, seed=3)
        self.assertLessEqual(spec.cal_a[1], spec.lengths[0])
        self.assertLessEqual(spec.cal_b[1], spec.lengths[1])
        self.assertLessEqual(spec.sim[1], min(spec.lengths))
        # The calibration phrases do not overlap the simultaneous section.
        self.assertLess(spec.cal_a[1], spec.sim[0])
        self.assertLess(spec.cal_b[1], spec.sim[0])

    def test_clean_reference_holds_only_that_players_signal(self):
        spec = synth.generate(self.directory, seed=4)
        # The B clean reference is silent during A's calibration span.
        clean_b = spec.clean["B"].samples
        start, stop = spec.cal_a
        self.assertEqual(max(abs(v) for v in clean_b[start:stop]), 0)
        # The A clean reference is silent during B's calibration span.
        clean_a = spec.clean["A"].samples
        start, stop = spec.cal_b
        self.assertEqual(max(abs(v) for v in clean_a[start:stop]), 0)

    def test_leak_is_present_at_the_known_delay(self):
        spec = synth.generate(self.directory, seed=5)
        mic_b = wavio.read_wav(spec.paths["B"]).channel(0)
        clean_a = spec.clean["A"].samples
        start, stop = spec.cal_a
        # B's recording during A's solo must contain A's signal shifted by
        # the announced delay and scaled by the announced gain, above the
        # microphone noise.
        delay, gain = spec.truth[("A", "B")]
        predicted = [gain * clean_a[i - delay] for i in range(start, stop)]
        actual = [mic_b[i] for i in range(start, stop)]
        residual = [a - b for a, b in zip(actual, predicted)]
        energy_predicted = sum(v * v for v in predicted)
        energy_residual = sum(v * v for v in residual)
        self.assertLess(energy_residual, energy_predicted * 0.01)


if __name__ == "__main__":
    unittest.main()
