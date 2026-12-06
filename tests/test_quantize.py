"""量化行为测试：选区、吸附约束、时长、重叠、踏板与保留事件。"""

import csv
import os
import unittest

from midi_quant.grid import TempoMap
from midi_quant.midi_io import (
    CC, NOTE_OFF, NOTE_ON, ChannelEvent, MetaEvent, MidiFile, Track,
    read_midi, write_midi,
)
from midi_quant.quantize import (
    PEDAL_CC, QuantSettings, parse_notes, quantize,
)
from midi_quant.report import CSV_HEADER, write_csv

PPQ = 480


def note_events(tick, ch, pitch, length, vel=90):
    return (ChannelEvent(tick, NOTE_ON, ch, pitch, vel),
            ChannelEvent(tick + length, NOTE_OFF, ch, pitch, 0))


class NoteParsingTests(unittest.TestCase):
    def test_fifo_pairing_with_overlap(self):
        # 同高度重叠两音，文件按标准约定先开先关：on1 on2 off1 off2
        on1 = ChannelEvent(0, NOTE_ON, 0, 60, 90)
        on2 = ChannelEvent(120, NOTE_ON, 0, 60, 80)
        off1 = ChannelEvent(300, NOTE_OFF, 0, 60, 0)
        off2 = ChannelEvent(400, NOTE_OFF, 0, 60, 0)
        midi = MidiFile(1, PPQ, [Track([on1, on2, off1, off2])])
        notes, warnings = parse_notes(midi)
        self.assertEqual(warnings, [])
        self.assertEqual(len(notes), 2)
        # FIFO：先开的 on1 配先出现的 off1
        first, second = sorted(notes, key=lambda n: n.note_id)
        self.assertIs(first.on_event, on1)
        self.assertIs(first.off_event, off1)
        self.assertIs(second.on_event, on2)
        self.assertIs(second.off_event, off2)
        self.assertEqual((first.old_on, first.old_off), (0, 300))
        self.assertEqual((second.old_on, second.old_off), (120, 400))

    def test_velocity_zero_note_on_counts_as_off(self):
        on = ChannelEvent(0, NOTE_ON, 0, 60, 90)
        off = ChannelEvent(200, NOTE_ON, 0, 60, 0)
        midi = MidiFile(1, PPQ, [Track([on, off])])
        notes, warnings = parse_notes(midi)
        self.assertEqual(len(notes), 1)
        self.assertEqual(notes[0].old_length, 200)

    def test_unmatched_off_warns_and_kept(self):
        off = ChannelEvent(10, NOTE_OFF, 0, 60, 0)
        midi = MidiFile(1, PPQ, [Track([off])])
        notes, warnings = parse_notes(midi)
        self.assertEqual(notes, [])
        self.assertEqual(len(warnings), 1)
        self.assertIn("无法配对", warnings[0])


def _keyboard_midi() -> MidiFile:
    kb_events = []
    # tick 205（半拍 240 前 35），应吸附到 240
    kb_events += note_events(205, 0, 64, 200)
    # tick 510（整拍 480 后 30），应回到 480
    kb_events += note_events(510, 0, 67, 200)
    # 同音高重叠：62 两组
    kb_events += note_events(960, 0, 62, 480)
    kb_events += note_events(1152, 0, 62, 300)
    # 过短音
    kb_events += note_events(1440, 0, 72, 40)
    # 跨踏板松开的长音：踏板在 1680 松开
    kb_events += note_events(1536, 0, 69, 672)
    kb_events.append(ChannelEvent(1560, CC, 0, PEDAL_CC, 127))
    kb_events.append(ChannelEvent(1680, CC, 0, PEDAL_CC, 0))
    kb_events.append(ChannelEvent(0, CC, 0, 11, 70))
    kb_events.append(ChannelEvent(960, CC, 0, 11, 100))
    drum = list(note_events(0, 9, 36, 20, 110))
    conductor = [
        MetaEvent(0, 0x51, round(60_000_000 / 120).to_bytes(3, "big")),
        MetaEvent(1920, 0x51, round(60_000_000 / 96).to_bytes(3, "big")),
    ]
    return MidiFile(1, PPQ, [Track(conductor), Track(kb_events), Track(drum)])


class QuantizeBehaviorTests(unittest.TestCase):
    def setUp(self):
        self.midi = _keyboard_midi()

    def _settings(self, **kw) -> QuantSettings:
        base = dict(subdivisions=2, swing_ratio=0.5, strength=1.0,
                    selected_tracks={1}, selected_channels={0})
        base.update(kw)
        return QuantSettings(**base)

    def test_snaps_to_nearest_grid(self):
        reports, _, _ = quantize(self.midi, self._settings())
        by_pitch = {r.note.pitch: r for r in reports}
        self.assertEqual(by_pitch[64].note.new_on, 240)
        self.assertEqual(by_pitch[67].note.new_on, 480)
        self.assertTrue(by_pitch[64].moved)

    def test_keep_length_mode_moves_off_by_same_delta(self):
        reports, _, _ = quantize(self.midi, self._settings(
            off_mode="keep_length"))
        r64 = next(r for r in reports if r.note.pitch == 64)
        self.assertEqual(r64.note.new_length, r64.note.old_length)
        self.assertEqual(r64.note.new_off - r64.note.new_on, 200)

    def test_quantize_off_mode_changes_end_independently(self):
        reports, _, _ = quantize(self.midi, self._settings(
            off_mode="quantize_off"))
        r64 = next(r for r in reports if r.note.pitch == 64)
        # 旧音尾 405 -> 最近网格 480
        self.assertEqual(r64.note.new_off, 480)
        self.assertEqual(r64.note.new_on, 240)

    def test_strength_partial_correction(self):
        reports, _, _ = quantize(self.midi, self._settings(strength=0.5))
        r64 = next(r for r in reports if r.note.pitch == 64)
        # 原始偏差 +35，半强度只移动 round(35*0.5)=18
        self.assertEqual(r64.note.new_on, 205 + 18)

    def test_max_distance_blocks_far_notes(self):
        reports, _, _ = quantize(self.midi, self._settings(
            max_distance_ticks=32))
        r64 = next(r for r in reports if r.note.pitch == 64)   # 偏差 35
        r67 = next(r for r in reports if r.note.pitch == 67)   # 偏差 30
        self.assertTrue(r64.beyond_max_distance)
        self.assertEqual(r64.note.new_on, 205)
        self.assertFalse(r67.beyond_max_distance)
        self.assertEqual(r67.note.new_on, 480)

    def test_keep_range_prevents_movement(self):
        reports, _, _ = quantize(self.midi, self._settings(
            keep_range_start_tick=0, keep_range_end_tick=400))
        r64 = next(r for r in reports if r.note.pitch == 64)
        self.assertTrue(r64.within_keep_range)
        self.assertEqual(r64.note.new_on, 205)

    def test_tie_equidistant_rule(self):
        midi = MidiFile(1, PPQ, [Track(), Track(list(note_events(360, 0, 70, 100)))])
        earlier, _, _ = quantize(midi, self._settings(
            selected_tracks={1}, swing_ratio=0.5))
        self.assertTrue(earlier[0].is_tie)
        self.assertEqual(earlier[0].note.new_on, 240)

        midi2 = MidiFile(1, PPQ, [Track(), Track(list(note_events(360, 0, 70, 100)))])
        later, _, _ = quantize(midi2, self._settings(
            selected_tracks={1}, swing_ratio=0.5, tie="later"))
        self.assertTrue(later[0].is_tie)
        self.assertEqual(later[0].note.new_on, 480)

    def test_min_length_does_not_touch_unselected_notes(self):
        # 鼓轨未选中，即使很短也不得被延长
        reports, _, _ = quantize(self.midi, self._settings(
            min_length_ticks=120, selected_tracks={1}))
        drum = [r for r in reports if r.note.channel == 9]
        self.assertTrue(drum)
        self.assertTrue(all(not r.min_length_extended for r in drum))
        self.assertTrue(all(r.note.new_length == r.note.old_length for r in drum))

    def test_min_length_extends_off_not_on(self):
        reports, _, _ = quantize(self.midi, self._settings(
            min_length_ticks=120))
        r72 = next(r for r in reports if r.note.pitch == 72)
        self.assertTrue(r72.min_length_extended)
        self.assertEqual(r72.note.new_length, 120)
        # 音头照常量化，延长只发生在音尾
        self.assertEqual(r72.note.new_on, 1440)

    def test_overlap_diagnosis_before_and_after(self):
        # 两个 62 原本重叠；量化后音头分别到 960 / 1200，
        # 第一个音尾在 keep_length 下为 1440，仍与第二个重叠
        reports, _, _ = quantize(self.midi, self._settings())
        r62 = [r for r in reports if r.note.pitch == 62]
        self.assertEqual(len(r62), 2)
        self.assertTrue(all(r.overlap_before for r in r62))
        self.assertTrue(all(r.overlap_after for r in r62))

    def test_overlap_created_by_correction_is_reported(self):
        # 原本不重叠：第一音 [0,740)，第二音 [770,970)。
        # 770 距网格 720（50）比 960（190）近，吸附到 720；
        # 720 < 740，于是产生修正前不存在的重叠。
        events = note_events(0, 0, 60, 740) + note_events(770, 0, 60, 200)
        midi = MidiFile(1, PPQ, [Track(), Track(events)])
        reports, _, _ = quantize(midi, self._settings(selected_tracks={1}))
        first, second = reports
        self.assertEqual(first.overlap_before, [])
        self.assertEqual(second.note.new_on, 720)
        self.assertIn("N1", first.overlap_after)
        self.assertIn("N0", second.overlap_after)

    def test_pedal_relations_reported_and_pedal_kept_in_place(self):
        reports, _, _ = quantize(self.midi, self._settings())
        r69 = next(r for r in reports if r.note.pitch == 69)
        self.assertEqual(r69.pedal_release_tick, 1680)
        # 原区间 1536..2208 跨过 1680
        self.assertEqual(r69.pedal_before, "crosses-release")
        self.assertIn(r69.pedal_after,
                      ("crosses-release", "release-before-on",
                       "release-after-off"))
        # 踏板事件本身不得移动
        pedals = [e for tr in self.midi.tracks for e in tr.events
                  if isinstance(e, ChannelEvent)
                  and e.status_hi == CC and e.data1 == PEDAL_CC]
        self.assertEqual(sorted(e.tick for e in pedals), [1560, 1680])

    def test_pedal_relation_changes_documented(self):
        # 踏板在 1680 松开。原音区间 [1700, 1880)：松开点严格在音头之前
        # （release-before-on）。音头 1700 距网格 1680 为 20（另一侧 1920
        # 距离 220），吸附到 1680；keep_length 下新区间 [1680, 1860)
        # 覆盖松开点 -> crosses-release。
        events = list(note_events(1700, 0, 69, 180))
        events.append(ChannelEvent(1680, CC, 0, PEDAL_CC, 0))
        midi = MidiFile(1, PPQ, [Track(), Track(events)])
        reports, _, _ = quantize(midi, self._settings(selected_tracks={1}))
        r = reports[0]
        self.assertEqual(r.pedal_release_tick, 1680)
        self.assertEqual(r.pedal_before, "release-before-on")
        self.assertEqual(r.pedal_after, "crosses-release")
        self.assertEqual(r.note.new_on, 1680)

    def test_cc_and_tempo_and_unselected_track_untouched(self):
        before = [
            (e.tick, type(e).__name__)
            for tr in self.midi.tracks for e in tr.events
            if isinstance(e, (MetaEvent, ChannelEvent))
            and (isinstance(e, MetaEvent) or e.status_hi == CC)
        ]
        quantize(self.midi, self._settings())
        after = [
            (e.tick, type(e).__name__)
            for tr in self.midi.tracks for e in tr.events
            if isinstance(e, (MetaEvent, ChannelEvent))
            and (isinstance(e, MetaEvent) or e.status_hi == CC)
        ]
        self.assertEqual(before, after)
        # 鼓轨（轨 2）未选中
        drum_ons = [e for e in self.midi.tracks[2].events
                    if isinstance(e, ChannelEvent) and e.status_hi == NOTE_ON]
        self.assertEqual([e.tick for e in drum_ons], [0])

    def test_channel_filter(self):
        reports, _, _ = quantize(self.midi, self._settings(
            selected_tracks=None, selected_channels={9}))
        # 只有鼓被选中，键盘全部 selected=False 且不动
        for r in reports:
            if r.note.channel == 0:
                self.assertFalse(r.selected)
                self.assertEqual(r.delta_ticks, 0)


class CsvAndFileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = os.environ["TMPDIR"]
        self.midi = _keyboard_midi()

    def test_csv_header_and_one_row_per_note_pairing(self):
        settings = QuantSettings(
            subdivisions=2, swing_ratio=0.5,
            selected_tracks={1}, selected_channels={0})
        reports, _, _ = quantize(self.midi, settings)
        path = os.path.join(self.tmp, "report.csv")
        write_csv(path, reports, TempoMap(self.midi), PPQ)
        with open(path, newline="", encoding="utf-8") as fh:
            rows = list(csv.reader(fh))
        self.assertEqual(rows[0], CSV_HEADER)
        self.assertEqual(len(rows) - 1, len(reports))
        ids = {row[0] for row in rows[1:]}
        self.assertEqual(ids, {f"N{r.note.note_id}" for r in reports})
        # tick 与 beat 两列可互相复算
        row = rows[1]
        self.assertAlmostEqual(float(row[6]) / PPQ, float(row[7]), places=6)

    def test_output_midi_roundtrip_and_eot_valid(self):
        settings = QuantSettings(
            subdivisions=2, swing_ratio=0.5,
            selected_tracks={1}, selected_channels={0})
        quantize(self.midi, settings)
        out = os.path.join(self.tmp, "out.mid")
        write_midi(self.midi, out)
        reloaded = read_midi(out)
        self.assertEqual(reloaded.division, PPQ)
        self.assertEqual(len(reloaded.tracks), 3)
        global_end = max(e.tick for tr in reloaded.tracks for e in tr.events)
        for track in reloaded.tracks:
            eots = [e for e in track.events
                    if isinstance(e, MetaEvent) and e.meta_type == 0x2F]
            self.assertEqual(len(eots), 1)
            self.assertEqual(eots[0].tick, global_end)


if __name__ == "__main__":
    unittest.main()
