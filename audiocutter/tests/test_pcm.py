import math
import sys
import tempfile
import unittest
from array import array
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from audiocutter.pcm import (
    make_tone,
    mix_and_write_wav,
    read_wav,
    rms_db,
    tone_energy_ratio,
)

SR = 48000


class ToneAndWavTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_tone_only_on_selected_channels(self):
        tone = make_tone(SR, 0, SR // 10, 2000.0, -6.0, 2, "0")
        self.assertEqual(len(tone), (SR // 10) * 2)
        left = tone[0::2]
        right = tone[1::2]
        self.assertGreater(rms_db(left), -20)
        self.assertEqual(rms_db(right), -math.inf)

    def test_invalid_channel_rejected(self):
        with self.assertRaises(ValueError):
            make_tone(SR, 0, 100, 1000.0, -6.0, 2, "5")

    def test_wav_roundtrip_16_and_24_bit(self):
        base = array("f", [0.1, -0.1, 0.5, -0.5, 0.0, 0.0])
        for depth in (16, 24):
            path = self.root / f"round-{depth}.wav"
            mix_and_write_wav(path, base, [], SR, 2, depth)
            samples, rate, channels, frames = read_wav(path)
            self.assertEqual((rate, channels, frames), (SR, 2, 3))
            for got, want in zip(samples, base):
                self.assertAlmostEqual(got, want, delta=2 ** (-(depth - 2)))

    def test_mix_sums_and_clips(self):
        base = array("f", [0.9] * 4)
        tone = make_tone(SR, 0, 2, 2000.0, 0.0, 2, "all")
        path = self.root / "clip.wav"
        mix_and_write_wav(path, base, [(0, tone)], SR, 2, 16)
        samples, *_ = read_wav(path)
        # 0.9 bed + full-scale tone must clamp, never wrap negative.
        self.assertTrue(all(v <= 1.0 for v in samples))
        self.assertTrue(any(v > 0.95 for v in samples))

    def test_tone_energy_discriminates_frequency(self):
        tone = make_tone(SR, 0, SR // 5, 2000.0, -6.0, 1, "all")
        # A pure sine correlates almost perfectly with its own frequency and
        # not at all with an unrelated one.
        ratio_target = tone_energy_ratio(tone, 1, 2000.0, SR)
        ratio_other = tone_energy_ratio(tone, 1, 1000.0, SR)
        self.assertGreater(ratio_target, 0.9)
        self.assertLess(ratio_other, 0.01)

    def test_silence_measures_negative_infinity(self):
        self.assertEqual(rms_db(array("f", [0.0, 0.0])), -math.inf)


if __name__ == "__main__":
    unittest.main()
