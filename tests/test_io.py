"""Tests for the input/output layer: WAV reading and writing, config files,
and the overwrite guard."""

import os
import struct
import tempfile
import unittest

from micbleed import config, fsnum, validate, wavio


class WavRoundTripTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.tmp.name, "one.wav")

    def tearDown(self):
        self.tmp.cleanup()

    def test_16_bit_round_trip_is_exact(self):
        samples = [-32768, -12345, 0, 1, 12345, 32767]
        wavio.write_wav(self.path, [samples], 44100, 16)
        read = wavio.read_wav(self.path)
        self.assertEqual(read.channel(0), samples)
        self.assertEqual(read.rate, 44100)
        self.assertEqual(read.bits, 16)
        self.assertEqual(read.channels, 1)

    def test_24_bit_round_trip_is_exact_and_signed(self):
        samples = [-8388608, -1, 0, 1, 8388607]
        wavio.write_wav(self.path, [samples], 48000, 24)
        read = wavio.read_wav(self.path)
        self.assertEqual(read.channel(0), samples)

    def test_8_bit_is_centred_on_zero(self):
        samples = [-128, 0, 127]
        wavio.write_wav(self.path, [samples], 48000, 8)
        read = wavio.read_wav(self.path)
        self.assertEqual(read.channel(0), samples)

    def test_stereo_read_rejects_non_mono_by_default(self):
        wavio.write_wav(self.path, [[1, 2, 3], [4, 5, 6]], 48000, 16)
        with self.assertRaises(wavio.WavError):
            wavio.read_wav(self.path)

    def test_truncated_file_is_reported(self):
        wavio.write_wav(self.path, [[0] * 10], 48000, 16)
        with open(self.path, "rb") as handle:
            data = handle.read()
        with open(self.path, "wb") as handle:
            handle.write(data[:-4])
        with self.assertRaises(wavio.WavError):
            wavio.read_wav(self.path)

    def test_float_format_is_rejected_with_a_clear_message(self):
        # A minimal valid-looking RIFF/WAVE with format tag 3 (float).
        fmt = struct.pack("<HHIIHH", 3, 1, 48000, 48000 * 4, 4, 32)
        body = b"fmt " + struct.pack("<I", len(fmt)) + fmt
        body += b"data" + struct.pack("<I", 0)
        payload = b"RIFF" + struct.pack("<I", len(body) + 4) + b"WAVE" + body
        with open(self.path, "wb") as handle:
            handle.write(payload)
        with self.assertRaises(wavio.WavError) as caught:
            wavio.read_wav(self.path)
        self.assertIn("float", str(caught.exception))

    def test_missing_file_is_reported(self):
        with self.assertRaises(wavio.WavError):
            wavio.read_wav(os.path.join(self.tmp.name, "absent.wav"))


class ConfigTest(unittest.TestCase):
    def test_parse_and_ranges(self):
        text = """
        # comment
        a_file = A.wav
        b_file = B.wav
        a_solo = 100 200
        b_solo = 300 400
        """
        values = config.parse(text)
        self.assertEqual(config.read_range(values["a_solo"], "a_solo"),
                         (100, 200))
        self.assertEqual(config.read_range(values["b_solo"], "b_solo"),
                         (300, 400))

    def test_unknown_key_is_an_error(self):
        with self.assertRaises(config.ConfigError):
            config.parse("a_solo = 1 2\nlabl = X\n")

    def test_bad_range_is_an_error(self):
        for bad in ("1", "1 2 3", "5 5", "-3 10", "a b"):
            with self.assertRaises(config.ConfigError):
                config.read_range(bad, "a_solo")

    def test_duplicate_key_is_an_error(self):
        with self.assertRaises(config.ConfigError):
            config.parse("a_solo = 1 2\na_solo = 3 4\n")


class ValidateTest(unittest.TestCase):
    def test_output_may_not_shadow_an_input(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = os.path.join(tmp, "in.wav")
            with open(source, "wb") as handle:
                handle.write(b"x")
            with self.assertRaises(validate.InputError):
                validate.check_outputs([source],
                                       {"--out-a": source, "--out-b": "b"})

    def test_existing_output_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = os.path.join(tmp, "in.wav")
            output = os.path.join(tmp, "out.wav")
            with open(source, "wb") as handle:
                handle.write(b"x")
            with open(output, "wb") as handle:
                handle.write(b"y")
            with self.assertRaises(validate.InputError):
                validate.check_outputs([source], {"--out-a": output})


class TrackTest(unittest.TestCase):
    def test_common_grid_matches_widest_track(self):
        a = fsnum.Track([1], 16, 48000)
        b = fsnum.Track([1], 24, 48000)
        grid = fsnum.common_grid([a, b])
        self.assertEqual(grid.qbits, 24)
        self.assertEqual(grid.lift(a), [256])
        self.assertEqual(grid.lift(b), [1])

    def test_rounding_is_symmetric(self):
        for value in (-129, -128, -127, 0, 127, 128, 129):
            grid = fsnum.Grid(16)
            self.assertEqual(
                fsnum.shift_round(value, 8), -fsnum.shift_round(-value, 8))


if __name__ == "__main__":
    unittest.main()
