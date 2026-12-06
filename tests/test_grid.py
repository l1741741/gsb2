"""网格与拍速映射的单元测试。"""

import unittest

from midi_quant.grid import SwingGrid, TempoMap
from midi_quant.midi_io import MidiFile, Track, MetaEvent


def tempo_meta(tick: int, bpm: float) -> MetaEvent:
    return MetaEvent(tick, 0x51, round(60_000_000 / bpm).to_bytes(3, "big"))


class SwingGridTests(unittest.TestCase):
    def test_even_subdivision_no_swing(self):
        grid = SwingGrid(480, subdivisions=2, swing_ratio=0.5, span_tick=960)
        ticks = [p.tick for p in grid.points[:4]]
        self.assertEqual(ticks, [0, 240, 480, 720])

    def test_swing_pushes_offbeat_later(self):
        grid = SwingGrid(480, subdivisions=2, swing_ratio=0.62, span_tick=480)
        # 锚点不动，反拍落在 0.62 拍
        self.assertEqual(grid.points[0].tick, 0)
        self.assertEqual(grid.points[1].tick, round(480 * 0.62))
        self.assertEqual(grid.points[2].tick, 480)

    def test_swing_four_subdivisions_interpolation(self):
        grid = SwingGrid(480, subdivisions=4, swing_ratio=0.6, span_tick=480)
        anchor, q1, off, q3, next_anchor = [p.tick for p in grid.points[:5]]
        self.assertEqual(anchor, 0)
        self.assertEqual(off, round(480 * 0.6))
        self.assertEqual(next_anchor, 480)
        self.assertLess(anchor, q1)
        self.assertLess(q1, off)
        self.assertLess(off, q3)
        self.assertLess(q3, next_anchor)

    def test_nearest_basic(self):
        grid = SwingGrid(480, 2, 0.5, span_tick=480)
        r = grid.nearest(200)
        self.assertEqual(r.chosen.tick, 240)
        self.assertFalse(r.is_equidistant)

    def test_equidistant_tie_earlier_and_later(self):
        grid = SwingGrid(480, 2, 0.5, span_tick=480)
        midpoint = (240 + 480) // 2  # 360，距两落点等距
        earlier = grid.nearest(midpoint, tie="earlier")
        later = grid.nearest(midpoint, tie="later")
        self.assertTrue(earlier.is_equidistant)
        self.assertEqual(earlier.chosen.tick, 240)
        self.assertEqual(later.chosen.tick, 480)

    def test_exact_grid_point_is_not_tie(self):
        grid = SwingGrid(480, 2, 0.62, span_tick=480)
        r = grid.nearest(grid.points[1].tick)
        self.assertFalse(r.is_equidistant)
        self.assertEqual(r.chosen.tick, grid.points[1].tick)

    def test_invalid_arguments(self):
        with self.assertRaises(ValueError):
            SwingGrid(480, subdivisions=3, swing_ratio=0.5)
        with self.assertRaises(ValueError):
            SwingGrid(480, subdivisions=2, swing_ratio=1.0)
        grid = SwingGrid(480, 2, 0.5)
        with self.assertRaises(ValueError):
            grid.nearest(100, tie="sideways")  # type: ignore[arg-type]


class TempoMapTests(unittest.TestCase):
    def _midi(self) -> MidiFile:
        return MidiFile(1, 480, [Track([
            tempo_meta(0, 120.0),
            tempo_meta(480, 60.0),
        ])])

    def test_seconds_piecewise_tempo(self):
        tempo = TempoMap(self._midi())
        # 120 BPM 下一拍 = 0.5 秒
        self.assertAlmostEqual(tempo.tick_to_seconds(480), 0.5, places=6)
        # 之后 60 BPM，再一拍 = 1 秒
        self.assertAlmostEqual(tempo.tick_to_seconds(960), 1.5, places=6)

    def test_beat_fraction(self):
        tempo = TempoMap(self._midi())
        self.assertEqual(tempo.beat_fraction(720), 1.5)

    def test_bar_beat_cell_4_4(self):
        tempo = TempoMap(MidiFile(1, 480, [Track()]))
        # 4/4、PPQ=480：一小节 1920 tick。tick 480 = 第 1 小节第 2 拍
        self.assertEqual(tempo.bar_beat_cell(480, subdivisions=2), (1, 2, 1))
        # tick 720 = 第 1 小节第 2 拍反拍
        self.assertEqual(tempo.bar_beat_cell(720, subdivisions=2), (1, 2, 2))
        # tick 0 = 第 1 小节第 1 拍第 1 格
        self.assertEqual(tempo.bar_beat_cell(0, subdivisions=2), (1, 1, 1))
        # 第 2、5 小节起点
        self.assertEqual(tempo.bar_beat_cell(1920, subdivisions=2)[:2], (2, 1))
        self.assertEqual(tempo.bar_beat_cell(4 * 1920, subdivisions=2)[0], 5)

    def test_default_tempo_when_missing(self):
        tempo = TempoMap(MidiFile(1, 480, [Track()]))
        self.assertAlmostEqual(tempo.tick_to_seconds(480), 0.5, places=6)


if __name__ == "__main__":
    unittest.main()
