"""End-to-end tests on generated material with known truth."""

import os
import tempfile
import unittest

from micbleed import pipeline, synth, wavio


def channel(path):
    return wavio.read_wav(path).channel(0)


class PipelineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.directory = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def paths(self, name):
        return tuple(os.path.join(self.directory, name + suffix)
                     for suffix in ("_A.wav", "_B.wav"))

    def run_pair(self, spec, prefix, label_a="A", label_b="B"):
        out_a, out_b = self.paths(prefix)
        return pipeline.process_pair(
            spec.paths["A"], spec.paths["B"], spec.cal_a, spec.cal_b,
            out_a, out_b, label_a, label_b)

    def test_estimates_match_the_known_delays_and_gains(self):
        spec = synth.generate(self.directory, seed=21)
        run = self.run_pair(spec, "out")
        ab, ba = run.estimates
        self.assertTrue(ab.ok, ab.reason)
        self.assertTrue(ba.ok, ba.reason)
        self.assertEqual(ab.delay, spec.truth[("A", "B")][0])
        self.assertEqual(ba.delay, spec.truth[("B", "A")][0])
        delay_ab, gain_ab = spec.truth[("A", "B")]
        delay_ba, gain_ba = spec.truth[("B", "A")]
        self.assertEqual(ab.delay, delay_ab)
        self.assertEqual(ba.delay, delay_ba)
        self.assertAlmostEqual(ab.gain, gain_ab, delta=abs(gain_ab) * 0.05)
        self.assertAlmostEqual(ba.gain, gain_ba, delta=abs(gain_ba) * 0.05)

    def test_outputs_keep_their_own_input_length(self):
        spec = synth.generate(self.directory, seed=22)
        out_a, out_b = self.paths("len")
        self.run_pair(spec, "len")
        self.assertEqual(len(channel(out_a)), len(channel(spec.paths["A"])))
        self.assertEqual(len(channel(out_b)), len(channel(spec.paths["B"])))

    def test_bleed_is_reduced_and_main_signal_is_kept(self):
        spec = synth.generate(self.directory, seed=23)
        out_a, out_b = self.paths("q")
        self.run_pair(spec, "q")
        clean_a = spec.clean["A"].samples
        clean_b = spec.clean["B"].samples
        mic_a = channel(spec.paths["A"])
        mic_b = channel(spec.paths["B"])
        res_a = channel(out_a)
        res_b = channel(out_b)
        start, stop = spec.sim
        before = _rms([mic_b[i] - clean_b[i] for i in range(start, stop)])
        after = _rms([res_b[i] - clean_b[i] for i in range(start, stop)])
        main_error = _rms([res_b[i] - clean_b[i] for i in range(start, stop)])
        main_level = _rms([clean_b[i] for i in range(start, stop)])
        # Bleed shrinks by more than 10 dB ...
        self.assertLess(after, before * 0.32)
        # ... while the main signal is preserved to better than -30 dB.
        self.assertLess(main_error, main_level * 0.032)

    def test_swapping_files_and_labels_swaps_outputs(self):
        spec = synth.generate(self.directory, seed=24)
        out_a, out_b = self.paths("forward")
        forward = self.run_pair(spec, "forward", "A", "B")
        swapped_a, swapped_b = self.paths("swapped")
        swapped = pipeline.process_pair(
            spec.paths["B"], spec.paths["A"], spec.cal_b, spec.cal_a,
            swapped_b, swapped_a, "B", "A")
        self.assertEqual(forward.outputs["A"], swapped.outputs["A"])
        self.assertEqual(forward.outputs["B"], swapped.outputs["B"])
        self.assertEqual(set(forward.outputs), set(swapped.outputs))
        # Swapping inputs and labels exchanges the two direction records:
        # forward's first estimate is A->B, swapped's first is B->A.
        forward_ab = forward.estimates[0]
        forward_ba = forward.estimates[1]
        swapped_ba = swapped.estimates[0]
        swapped_ab = swapped.estimates[1]
        self.assertEqual(swapped_ba.source.name, "B")
        self.assertEqual(swapped_ab.source.name, "A")
        self.assertEqual(forward_ab.delay, swapped_ab.delay)
        self.assertEqual(forward_ab.coef_int, swapped_ab.coef_int)
        self.assertEqual(forward_ba.delay, swapped_ba.delay)
        self.assertEqual(forward_ba.coef_int, swapped_ba.coef_int)

    def test_unreliable_direction_leaves_its_target_untouched(self):
        spec = synth.generate(self.directory, seed=25,
                              silent_calibration={"B"})
        out_a, out_b = self.paths("half")
        run = self.run_pair(spec, "half", "A", "B")
        ab, ba = run.estimates
        self.assertTrue(ab.ok, ab.reason)
        self.assertFalse(ba.ok)
        self.assertEqual(channel(out_a), channel(spec.paths["A"]))
        # The reliable direction still ran, so its target changed.
        self.assertNotEqual(channel(out_b), channel(spec.paths["B"]))

    def test_short_calibration_is_reported_for_that_direction_only(self):
        spec = synth.generate(self.directory, seed=26)
        out_a, out_b = self.paths("short")
        run = pipeline.process_pair(
            spec.paths["A"], spec.paths["B"], spec.cal_a,
            (spec.cal_b[0], spec.cal_b[0] + 200), out_a, out_b, "A", "B")
        ab, ba = run.estimates
        self.assertTrue(ab.ok)
        self.assertFalse(ba.ok)
        self.assertIn("samples", ba.reason)
        self.assertEqual(len(run.outputs["A"]), spec.lengths[0])

    def test_one_direction_only_leak(self):
        spec = synth.generate(self.directory, seed=27,
                              leaks={("A", "B"): (6, 0.05)})
        out_a, out_b = self.paths("one")
        run = self.run_pair(spec, "one", "A", "B")
        self.assertTrue(run.estimates[0].ok)
        self.assertFalse(run.estimates[1].ok)
        clean_a = spec.clean["A"].samples
        start, stop = spec.sim
        error = _rms([run.outputs["A"][i] - clean_a[i]
                      for i in range(start, stop)])
        level = _rms([clean_a[i] for i in range(start, stop)])
        self.assertEqual(run.outputs["A"], channel(spec.paths["A"]))

    def test_shorter_files_never_wrap(self):
        spec = synth.generate(self.directory, seed=28)
        shorter_a, shorter_b = self.paths("trunc")
        # Truncate both files to just around B's calibration start, so the
        # estimated delay would run past the file start for a positive delay.
        a = channel(spec.paths["A"])[:spec.cal_b[0] + 500]
        b = channel(spec.paths["B"])[:spec.cal_b[0] + 500]
        wavio.write_wav(shorter_a, [a], spec.rate, spec.bits)
        wavio.write_wav(shorter_b, [b], spec.rate, spec.bits)
        run = pipeline.process_pair(
            shorter_a, shorter_b, spec.cal_a,
            (spec.cal_b[0], spec.cal_b[0] + 300), self.paths("t_o")[0],
            self.paths("t_o")[1], "A", "B")
        self.assertEqual(len(run.outputs["A"]), len(a))
        self.assertEqual(len(run.outputs["B"]), len(b))

    def test_out_of_range_calibration_is_reported_not_crashing(self):
        spec = synth.generate(self.directory, seed=29)
        out_a, out_b = self.paths("oor")
        run = pipeline.process_pair(
            spec.paths["A"], spec.paths["B"], spec.cal_a,
            (spec.lengths[1] - 100, spec.lengths[1] + 1000),
            out_a, out_b)
        self.assertFalse(run.estimates[1].ok)
        self.assertIn("does not fit", run.estimates[1].reason)
        self.assertTrue(run.estimates[0].ok)
        # The out-of-range direction leaves its target untouched.
        self.assertEqual(run.outputs["A"], channel(spec.paths["A"]))


def _rms(values):
    if not values:
        return 0.0
    return (sum(value * value for value in values) / len(values)) ** 0.5


if __name__ == "__main__":
    unittest.main()
