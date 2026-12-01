import unittest
from datetime import date
from fractions import Fraction

from vsync.timecode import (
    ClockSpec, RATE_PRESETS, TimecodeError, df_decode, df_encode,
    format_coord, parse_tc, parse_rate, spec_for,
)

D = date(2026, 11, 30)


class TestRateParsing(unittest.TestCase):
    def test_presets(self):
        self.assertEqual(parse_rate("25"), Fraction(25, 1))
        self.assertEqual(parse_rate("29.97"), Fraction(30000, 1001))
        self.assertEqual(parse_rate("23.976"), Fraction(24000, 1001))
        self.assertEqual(parse_rate("30000/1001"), Fraction(30000, 1001))
        self.assertEqual(parse_rate(Fraction(50, 1)), Fraction(50, 1))

    def test_bad_rate(self):
        with self.assertRaises(TimecodeError):
            parse_rate("not-a-rate")


class TestNonDropTimecode(unittest.TestCase):
    def test_integer_roundtrip_and_midnight(self):
        spec = spec_for("25")
        tv = parse_tc("2026-11-30T23:59:59:24", spec, D)
        self.assertEqual(tv.coord, Fraction(86399) + Fraction(24, 25))
        d, label = format_coord(tv.coord + Fraction(1, 25), spec, D)
        self.assertEqual((d, label), (date(2026, 12, 1), "00:00:00:00"))
        q = parse_tc("2026-12-01 00:00:00:00", spec, D)
        self.assertEqual(q.coord, 86400)

    def test_24_hour_boundary(self):
        spec = spec_for("25")
        tv = parse_tc("24:00:00:00", spec, D)
        self.assertEqual(tv.coord, 86400)

    def test_fractional_seconds(self):
        spec = spec_for("25")
        tv = parse_tc("00:00:01.500", spec, D)
        self.assertEqual(tv.coord, Fraction(1.5))

    def test_frame_range_validation(self):
        spec = spec_for("25")
        with self.assertRaises(TimecodeError):
            parse_tc("00:00:01:25", spec, D)

    def test_23976_label_base_is_24(self):
        spec = spec_for("23.976")
        self.assertEqual(spec.label_base, 24)
        tv = parse_tc("00:00:05:00", spec, D)
        self.assertEqual(tv.coord, 5)
        # The actual rational grid maps the same instant to frame 119,
        # whereas the nominal 24-label index is 120.
        self.assertEqual(int(tv.coord * RATE_PRESETS["23.976"]), 119)


class TestDropFrame(unittest.TestCase):
    def test_canonical_vectors(self):
        spec = spec_for("29.97", drop_frame=True)
        self.assertEqual(parse_tc("00:00:00;00", spec, D).coord, 0)
        self.assertEqual(df_decode(0, 1, 0, 2, 30, 2), 1800)
        self.assertEqual(parse_tc("00:01:00;02", spec, D).coord,
                         Fraction(1800) / RATE_PRESETS["29.97"])
        self.assertEqual(df_decode(0, 10, 0, 0, 30, 2), 17982)
        self.assertEqual(parse_tc("00:10:00;00", spec, D).coord,
                         Fraction(17982) / RATE_PRESETS["29.97"])

    def test_skipped_label_rejected(self):
        spec = spec_for("29.97", drop_frame=True)
        with self.assertRaises(TimecodeError):
            parse_tc("00:01:00;00", spec, D)

    def test_inverse_roundtrip(self):
        spec = spec_for("29.97", drop_frame=True)
        for n in [0, 2, 27, 28, 1798, 1799, 1800, 17981, 17982, 107892, 2589348]:
            h, m, s, f = df_encode(n, 30, 2)
            self.assertEqual(df_decode(h, m, s, f, 30, 2), n)
            tv = parse_tc(f"{h:02d}:{m:02d}:{s:02d};{f:02d}", spec, D)
            self.assertEqual(tv.coord, Fraction(n) / RATE_PRESETS["29.97"])

    def test_5994_drop4(self):
        spec = spec_for("59.94", drop_frame=True)
        self.assertEqual(spec.drop_count, 4)
        # 00:01:00;04 is the first existing label after dropping 0..3.
        self.assertEqual(df_decode(0, 1, 0, 4, 60, 4), 3600)
        h, m, s, f = df_encode(3600, 60, 4)
        self.assertEqual((h, m, s, f), (0, 1, 0, 4))


if __name__ == "__main__":
    unittest.main()
