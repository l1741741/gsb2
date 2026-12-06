"""MIDI 读写往返、文件有效性与同刻度事件顺序测试。"""

import os
import struct
import unittest

from midi_quant.midi_io import (
    CC, NOTE_OFF, NOTE_ON, ChannelEvent, MetaEvent, SysexEvent,
    MidiFormatError, MidiFile, Track, encode_vlq, read_midi, read_vlq,
    write_midi,
)


class VlqTests(unittest.TestCase):
    def test_roundtrip_small_and_large(self):
        for value in (0, 1, 127, 128, 16383, 16384, 0x0FFFFFFF):
            encoded = encode_vlq(value)
            decoded, pos = read_vlq(encoded, 0)
            self.assertEqual(decoded, value)
            self.assertEqual(pos, len(encoded))

    def test_out_of_range(self):
        with self.assertRaises(ValueError):
            encode_vlq(-1)
        with self.assertRaises(ValueError):
            encode_vlq(0x10000000)


def _byte_level(path: str) -> bytes:
    with open(path, "rb") as fh:
        return fh.read()


class RoundTripTests(unittest.TestCase):
    def setUp(self):
        self.path = os.path.join(os.environ["TMPDIR"], "rt.mid")
        events = [
            MetaEvent(0, 0x03, "rt".encode()),
            ChannelEvent(0, CC, 0, 11, 70),
            ChannelEvent(480, NOTE_ON, 0, 60, 90),
            ChannelEvent(720, NOTE_ON, 0, 60, 0),   # 力度 0 当 note-off
            ChannelEvent(960, NOTE_ON, 1, 64, 80),
            ChannelEvent(1200, NOTE_OFF, 1, 64, 0),
            SysexEvent(600, bytes([0xF0, 0x7E, 0x7F, 0xF7])),
        ]
        self.midi = MidiFile(1, 480, [Track(events), Track([
            ChannelEvent(0, NOTE_ON, 9, 36, 110),
            ChannelEvent(20, NOTE_OFF, 9, 36, 0),
        ])])

    def test_roundtrip_preserves_events_and_division(self):
        write_midi(self.midi, self.path)
        loaded = read_midi(self.path)
        self.assertEqual(loaded.format_type, 1)
        self.assertEqual(loaded.division, 480)
        self.assertEqual(len(loaded.tracks), 2)
        a = loaded.tracks[0].events
        self.assertEqual(len(a), 8)  # 7 个原事件 + 重建的 EOT
        channel_events = [e for e in a if isinstance(e, ChannelEvent)]
        self.assertEqual(len(channel_events), 5)
        sysex = [e for e in a if isinstance(e, SysexEvent)][0]
        self.assertEqual(sysex.tick, 600)
        self.assertEqual(sysex.data, bytes([0xF0, 0x7E, 0x7F, 0xF7]))

    def test_single_end_of_track_at_final_tick(self):
        write_midi(self.midi, self.path)
        raw = _byte_level(self.path)
        # 每轨恰好一个 EOT（FF 2F 00）
        self.assertEqual(raw.count(b"\xff\x2f\x00"), 2)
        loaded = read_midi(self.path)
        eots = [
            next(e for e in tr.events
                 if isinstance(e, MetaEvent) and e.meta_type == 0x2F)
            for tr in loaded.tracks
        ]
        # 所有轨的 EOT 对齐全文件最大刻度
        global_end = max(
            e.tick for tr in loaded.tracks for e in tr.events)
        self.assertTrue(all(e.tick == global_end for e in eots))
        self.assertEqual(global_end, 1200)

    def test_short_track_eot_padded_to_global_end(self):
        midi = MidiFile(1, 480, [
            Track([ChannelEvent(0, NOTE_ON, 0, 60, 90),
                   ChannelEvent(100, NOTE_OFF, 0, 60, 0)]),
            Track([ChannelEvent(0, NOTE_ON, 9, 36, 110),
                   ChannelEvent(900, NOTE_OFF, 9, 36, 0)]),
        ])
        write_midi(midi, self.path)
        loaded = read_midi(self.path)
        eot_ticks = [
            max(e.tick for e in tr.events
                if isinstance(e, MetaEvent) and e.meta_type == 0x2F)
            for tr in loaded.tracks
        ]
        self.assertEqual(eot_ticks, [900, 900])

    def test_same_tick_note_off_before_note_on(self):
        midi = MidiFile(1, 480, [Track([
            ChannelEvent(480, NOTE_ON, 0, 60, 90, order=1),
            ChannelEvent(480, NOTE_OFF, 0, 60, 0, order=0),
            ChannelEvent(480, NOTE_ON, 0, 72, 80, order=2),
        ])])
        write_midi(midi, self.path)
        loaded = read_midi(self.path)
        evs = [e for e in loaded.tracks[0].events
               if isinstance(e, ChannelEvent)]
        self.assertEqual(evs[0].status_hi, NOTE_OFF)
        self.assertEqual(evs[1].status_hi, NOTE_ON)
        self.assertEqual(evs[1].data1, 60)
        self.assertEqual(evs[2].data1, 72)

    def test_meta_after_channel_events_same_tick(self):
        midi = MidiFile(1, 480, [Track([
            MetaEvent(0, 0x51, b"\x07\xa1\x20"),
            ChannelEvent(0, NOTE_ON, 0, 60, 90),
        ])])
        write_midi(midi, self.path)
        raw = _byte_level(self.path)
        # 找到轨体起点后，note-on (90 3C 5A) 必须出现在 tempo meta 之前
        track_pos = raw.index(b"MTrk")
        body = raw[track_pos + 8:]
        self.assertLess(body.index(b"\x90\x3c\x5a"),
                        body.index(b"\xff\x51\x03"))

    def test_type_zero_roundtrip(self):
        zero = MidiFile(0, 480, [Track([
            ChannelEvent(0, NOTE_ON, 0, 60, 90),
            ChannelEvent(100, NOTE_OFF, 0, 60, 0),
        ])])
        write_midi(zero, self.path)
        loaded = read_midi(self.path)
        self.assertEqual(loaded.format_type, 0)
        self.assertEqual(len(loaded.tracks), 1)

    def test_running_status_input(self):
        # 手工构造带 running status 的轨：90 3C 5A 3D 50（两个 note-on）
        body = bytearray()
        body += b"\x00\x90\x3c\x5a"      # tick 0 note-on 60
        body += b"\x60\x3d\x50"          # delta 96，running status，note-on 61
        body += b"\x60\x80\x3c\x00"      # note-off 60
        body += b"\x00\x3d\x00"          # running status note-off 61
        body += b"\x00\xff\x2f\x00"
        chunk = b"MTrk" + struct.pack(">I", len(body)) + bytes(body)
        header = b"MThd" + struct.pack(">IHHH", 6, 0, 1, 480)
        with open(self.path, "wb") as fh:
            fh.write(header + chunk)
        loaded = read_midi(self.path)
        notes = [e for e in loaded.tracks[0].events
                 if isinstance(e, ChannelEvent)]
        self.assertEqual(len(notes), 4)
        self.assertEqual(notes[1].tick, 96)
        self.assertEqual(notes[1].data1, 61)

    def test_reject_smpte_division(self):
        header = b"MThd" + struct.pack(">IHHH", 6, 0, 1, 0xE250)
        with open(self.path, "wb") as fh:
            fh.write(header + b"MTrk\x00\x00\x00\x04\x00\xff\x2f\x00")
        with self.assertRaises(MidiFormatError):
            read_midi(self.path)

    def test_reject_unknown_format(self):
        header = b"MThd" + struct.pack(">IHHH", 6, 2, 1, 480)
        with open(self.path, "wb") as fh:
            fh.write(header + b"MTrk\x00\x00\x00\x04\x00\xff\x2f\x00")
        with self.assertRaises(MidiFormatError):
            read_midi(self.path)


if __name__ == "__main__":
    unittest.main()
