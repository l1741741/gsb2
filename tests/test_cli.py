"""Tests for the replayable sample set and the "listen and verify" report."""

import os
import tempfile
import unittest

from micbleed import cancel_tool, measure, pipeline, synth, wavio


class CliSampleTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.directory = os.path.join(self.tmp.name, "sample")
        self.exit_code = cancel_tool.main(["--make-sample", self.directory])
        self.spec = synth.generate(self.directory)  # same seed, re-creates
        self.assertEqual(self.exit_code, 0)

    def tearDown(self):
        self.tmp.cleanup()

    def test_all_listening_files_exist(self):
        expected = ["A_mic.wav", "B_mic.wav", "A_clean.wav", "B_clean.wav",
                    "A_processed.wav", "B_processed.wav",
                    "sample_report.txt", "index.txt"]
        for name in expected:
            self.assertTrue(os.path.isfile(os.path.join(self.directory, name)),
                            name)

    def test_report_states_the_ranges_and_the_applied_values(self):
        with open(os.path.join(self.directory, "sample_report.txt"),
                  encoding="utf-8") as handle:
            text = handle.read()
        self.assertIn("[7200, 31200)", text)
        self.assertIn("[43200, 67200)", text)
        self.assertIn("delay +7 samples", text)
        self.assertIn("delay -5 samples", text)
        # The report verifies that the processed files sit at the same
        # sample positions as the recordings.
        self.assertIn("processed file aligns at +0 samples", text)
        self.assertIn("residual bleed", text)
        self.assertIn("polarity", text)

    def test_processed_files_keep_the_recorded_lengths(self):
        mic_a = wavio.read_wav(os.path.join(self.directory, "A_mic.wav"))
        out_a = wavio.read_wav(os.path.join(self.directory, "A_processed.wav"))
        mic_b = wavio.read_wav(os.path.join(self.directory, "B_mic.wav"))
        out_b = wavio.read_wav(os.path.join(self.directory, "B_processed.wav"))
        self.assertEqual(mic_a.frames, out_a.frames)
        self.assertEqual(mic_b.frames, out_b.frames)
        self.assertNotEqual(mic_a.frames, mic_b.frames)

    def test_clock_positions_are_unchanged_in_the_processed_files(self):
        # Both phrases start at the same sample numbers in the processed
        # files as in the recordings; the tool aligns by file start and does
        # not shift anything.
        spec = synth.generate(self.directory)
        mic_a = wavio.read_wav(spec.paths["A"]).channel(0)
        out_a = wavio.read_wav(spec.paths["A_out"]).channel(0)
        start = spec.cal_a[0]
        # The main phrase begins at the same index in both.
        first_mic = next(i for i in range(len(mic_a))
                         if abs(mic_a[i]) > 1000)
        first_out = next(i for i in range(len(out_a))
                         if abs(out_a[i]) > 1000)
        self.assertGreaterEqual(first_mic, start)
        self.assertEqual(first_mic, first_out)

    def test_index_explains_the_files(self):
        with open(os.path.join(self.directory, "index.txt"),
                  encoding="utf-8") as handle:
            text = handle.read()
        self.assertIn("A_mic.wav", text)
        self.assertIn("different lengths", text)
        self.assertIn("afplay", text)


class CliRunTest(unittest.TestCase):
    def test_generated_pair_is_processed_from_the_command_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            sample = os.path.join(tmp, "sample")
            code = cancel_tool.main(["--make-sample", sample])
            self.assertEqual(code, 0)
            spec = synth.generate(sample)
            out_a = os.path.join(tmp, "run_A.wav")
            out_b = os.path.join(tmp, "run_B.wav")
            code = cancel_tool.main([
                "--a", spec.paths["A"], "--b", spec.paths["B"],
                "--a-solo", str(spec.cal_a[0]), str(spec.cal_a[1]),
                "--b-solo", str(spec.cal_b[0]), str(spec.cal_b[1]),
                "--out-a", out_a, "--out-b", out_b,
            ])
            self.assertEqual(code, 0)
            self.assertTrue(os.path.isfile(out_a))
            self.assertTrue(os.path.isfile(out_b))
            run_a = wavio.read_wav(out_a)
            self.assertEqual(run_a.frames, spec.lengths[0])

    def test_missing_settings_are_a_clean_error(self):
        code = cancel_tool.main(["--a", "x.wav", "--b", "y.wav"])
        self.assertEqual(code, 2)
        self.assertEqual(code, 2)


class MeasureTest(unittest.TestCase):
    def test_measured_bleed_drops_against_the_clean_reference(self):
        with tempfile.TemporaryDirectory() as tmp:
            spec = synth.generate(tmp)
            out_a, out_b = os.path.join(tmp, "m_A.wav"), \
                os.path.join(tmp, "m_B.wav")
            pipeline.process_pair(spec.paths["A"], spec.paths["B"],
                                  spec.cal_a, spec.cal_b, out_a, out_b)
            spans = [("simultaneous", spec.sim[0], spec.sim[1])]
            mic_b = wavio.read_wav(spec.paths["B"]).channel(0)
            out_b_data = wavio.read_wav(out_b).channel(0)
            clean_b = spec.clean["B"].samples
            measured = measure.analyse("B", out_b_data, clean_b, mic_b, spans)
            span = measured.spans[0]
            self.assertLess(span.bleed_db, 0.0)
            self.assertIsNotNone(span.main_db)


if __name__ == "__main__":
    unittest.main()
