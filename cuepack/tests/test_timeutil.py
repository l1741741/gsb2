"""时间解析与样本网格测试。"""

import unittest

from cuepack.timeutil import fmt_timecode, parse_time, to_samples


class TestParseTime(unittest.TestCase):
    def test_plain_seconds(self):
        self.assertEqual(parse_time("12.5"), 12.5)
        self.assertEqual(parse_time("12"), 12.0)
        self.assertEqual(parse_time(3.25), 3.25)
        self.assertEqual(parse_time("  7s "), 7.0)
        self.assertEqual(parse_time("7.5秒"), 7.5)

    def test_colon_forms(self):
        # MM:SS
        self.assertAlmostEqual(parse_time("01:23.500"), 83.5)
        # HH:MM:SS.mmm
        self.assertAlmostEqual(parse_time("1:02:03.250"), 3723.25)
        self.assertAlmostEqual(parse_time("00:00:00.500"), 0.5)

    def test_bad_values(self):
        for bad in ("", None, "not-a-time", "12:61", object()):
            with self.assertRaises((ValueError, TypeError)):
                parse_time(bad, field="测试")


class TestSampleGrid(unittest.TestCase):
    def test_to_samples_rounding(self):
        self.assertEqual(to_samples(1.0, 48000), 48000)
        self.assertEqual(to_samples(0.01, 48000), 480)
        self.assertEqual(to_samples(3.85, 48000), 184800)
        self.assertEqual(to_samples(-0.5, 48000), -24000)

    def test_fmt_timecode(self):
        self.assertEqual(fmt_timecode(0.0), "00:00:00.000")
        self.assertEqual(fmt_timecode(3723.25), "01:02:03.250")
        self.assertEqual(fmt_timecode(-0.5), "-00:00:00.500")


if __name__ == "__main__":
    unittest.main()
