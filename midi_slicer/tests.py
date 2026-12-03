"""midi_slicer 测试套件 (纯标准库 unittest)。

从仓库根目录运行:
    python3 -m unittest midi_slicer.tests -v
"""

from __future__ import annotations

import hashlib
import os
import tempfile
import unittest

from . import cli, fixture as fx, verify
from .engine import SegmentSpec, analyze_bytes, analyze_file, cut_segment, run_cut
from .midi import (
    MidiParseError,
    UnsupportedTimingError,
    OutEvent,
    cc_body,
    load_midi,
    midi_bytes,
    note_off_body,
    note_on_body,
)


def _track(events, end_tick=1000):
    return [OutEvent(tick=t, body=b, order=i) for i, (t, b) in enumerate(events)], end_tick


def _write_tmp_midi(events_by_track, fmt=1, ppq=480):
    """events_by_track: list[list[(tick, body)]]; 返回 (bytes, end_ticks)。"""
    tracks, ends = [], []
    for evs in events_by_track:
        max_t = max((t for t, _ in evs), default=0)
        tracks.append([OutEvent(tick=t, body=b, order=i) for i, (t, b) in enumerate(evs)])
        ends.append(max_t)
    return midi_bytes(ppq, tracks, fmt=fmt, end_ticks=ends)


class VlqAndParseTests(unittest.TestCase):
    def test_vlq_roundtrip(self):
        from .midi import encode_vlq, read_vlq
        for n in [0, 1, 127, 128, 255, 8192, 0x0FFFFFFF, 480, 1920]:
            b = encode_vlq(n)
            v, pos = read_vlq(b, 0, len(b))
            self.assertEqual(v, n)
            self.assertEqual(pos, len(b))

    def test_fixture_parses(self):
        data = fx.build_type1_bytes()
        an = analyze_bytes(data, "fixture_type1.mid")
        self.assertEqual(an.mf.fmt, 1)
        self.assertEqual(an.ppq, 480)
        self.assertEqual(len(an.mf.tracks), 3)
        # conductor 写了 0 / 1920 / 2880 / 3840 共 4 个 tempo 事件
        self.assertEqual(len(an.tempo_events), 4)
        self.assertIn(0, an.channels_present)
        self.assertIn(1, an.channels_present)

    def test_type0_builds_and_cuts(self):
        data = fx.build_type0_bytes()
        mf = load_midi  # noqa: F841
        an = analyze_bytes(data, "fixture_type0.mid")
        self.assertEqual(an.mf.fmt, 0)
        self.assertEqual(len(an.mf.tracks), 1)
        with tempfile.TemporaryDirectory() as d:
            seg = cut_segment(an, SegmentSpec("t0", 0, 3840), d)
            sim = verify.simulate_output(os.path.join(d, seg["output_midi"]))
            self.assertEqual(sim["leftover_notes"], 0)
            self.assertEqual(sim["unmatched_off"], [])
            self.assertEqual(sim["pedal_down_at_end"], [])


class PairingTests(unittest.TestCase):
    def _cut(self, events_by_track, start, end, channels=None):
        data = _write_tmp_midi(events_by_track)
        an = analyze_bytes(data, "custom.mid")
        td = tempfile.TemporaryDirectory()
        seg = cut_segment(an, SegmentSpec("seg", start, end, channels), td.name)
        mid = os.path.join(td.name, seg["output_midi"])
        return seg, mid, td

    def test_fifo_same_pitch_repress_and_channels_isolated(self):
        # 声道 1 (0-based 0): 同音高重复按下, FIFO
        ch0 = [
            (0, note_on_body(0, 60, 90)),
            (100, note_on_body(0, 60, 100)),   # 未松键再按
            (200, note_off_body(0, 60, 60)),   # 闭合最早的 on@0
            (300, note_off_body(0, 60, 64)),    # 闭合 on@100
        ]
        # 声道 2 (0-based 1): 同音高 60, 独立一条
        ch1 = [
            (0, note_on_body(1, 60, 80)),
            (400, note_off_body(1, 60, 64)),
        ]
        seg, mid, _td = self._cut([ch0, ch1], 0, 500)
        sim = verify.simulate_output(mid)
        self.assertEqual(sim["leftover_notes"], 0)
        p0 = [(p["on_tick"], p["off_tick"]) for p in seg["pairings"] if p["channel"] == 1]
        p1 = [(p["on_tick"], p["off_tick"]) for p in seg["pairings"] if p["channel"] == 2]
        self.assertEqual(p0, [(0, 200), (100, 300)])
        self.assertEqual(p1, [(0, 400)])

    def test_fifo_across_start_boundary(self):
        # 切片起点 150 时 ch0 已有两个未闭合同音实例; 区间内两次结束应仍按 FIFO 配对
        ch0 = [
            (0, note_on_body(0, 60, 90)),
            (100, note_on_body(0, 60, 100)),
            (200, note_off_body(0, 60, 60)),
            (300, note_off_body(0, 60, 64)),
        ]
        seg, mid, _td = self._cut([ch0], 150, 450)
        sim = verify.simulate_output(mid)
        self.assertEqual(sim["leftover_notes"], 0, sim)
        # 两个恢复 On 都在输出 tick0; 源 off 平移到 50 / 150
        pairs = [(p["on_tick"], p["off_tick"], p["on_provenance"])
                 for p in seg["pairings"] if p["channel"] == 1]
        self.assertEqual(pairs, [(0, 50, "boundary"), (0, 150, "boundary")])
        # 开头应有两条恢复 note-on
        heads = [r for r in seg["events"] if r["reason"] == "head-restore-note"
                 and r["pitch"] == 60]
        self.assertEqual(len(heads), 2)


class PedalAndBoundaryTests(unittest.TestCase):
    def _cut(self, events_by_track, start, end):
        data = _write_tmp_midi(events_by_track)
        an = analyze_bytes(data, "custom.mid")
        td = tempfile.TemporaryDirectory()
        seg = cut_segment(an, SegmentSpec("seg", start, end), td.name)
        mid = os.path.join(td.name, seg["output_midi"])
        return seg, mid, td

    def test_cross_start_pedal_held_note(self):
        ch0 = [
            (0, note_on_body(0, 60, 92)),
            (100, cc_body(0, 64, 127)),     # 踏板踩下 (起点 A=300 之前)
            (200, note_off_body(0, 60, 64)),  # 松键但踏板保持
            (600, cc_body(0, 64, 0)),       # 踏板在区间内抬起
        ]
        seg, mid, _td = self._cut([ch0], 300, 800)
        sim = verify.simulate_output(mid)
        self.assertEqual(sim["leftover_notes"], 0)
        self.assertEqual(sim["pedal_down_at_end"], [])
        # 开头恢复踏板=127 与 C4 on+off
        self.assertTrue(any(r["reason"] == "head-state-cc" and r.get("cc") == 64
                            and r.get("value") == 127 and r["output_tick"] == 0
                            for r in seg["events"]))
        self.assertTrue(any(r["reason"] == "head-restore-note" and r["pitch"] == 60
                            for r in seg["events"]))
        self.assertTrue(any(r["reason"] == "head-key-release-while-pedal"
                            and r["pitch"] == 60 for r in seg["events"]))
        # 源踏板抬起平移 600-300=300
        self.assertTrue(any(r["provenance"] == "source" and r.get("cc") == 64
                            and r["output_tick"] == 300 and r.get("value") == 0
                            for r in seg["events"]))
        # 踏板在区间内已抬起, 片尾不应补 pedal-off
        self.assertFalse(any(t["type"] == "pedal-off" for t in seg["tail_closures"]))

    def test_pedal_still_down_at_end_gets_tail_off(self):
        ch0 = [
            (100, note_on_body(0, 64, 80)),
            (200, cc_body(0, 64, 127)),
            # 没有松键, 踏板一直踩着直到 B=500
        ]
        seg, mid, _td = self._cut([ch0], 0, 500)
        sim = verify.simulate_output(mid)
        self.assertEqual(sim["leftover_notes"], 0)
        self.assertEqual(sim["pedal_down_at_end"], [])  # 片尾补了 CC64=0
        self.assertTrue(any(t["type"] == "pedal-off" and t["tick"] == 500
                            for t in seg["tail_closures"]))
        self.assertTrue(any(t["type"] == "note-off" and t["tick"] == 500
                            and t["note"] == "E4" for t in seg["tail_closures"]))

    def test_noteoff_exactly_at_end_is_mirrored(self):
        ch0 = [
            (100, note_on_body(0, 65, 88)),
            (480, note_off_body(0, 65, 72)),   # 恰在 B
        ]
        seg, mid, _td = self._cut([ch0], 0, 480)
        tail = [r for r in seg["events"] if r["reason"] == "tail-close-note"]
        self.assertEqual(len(tail), 1)
        self.assertEqual((tail[0]["output_tick"], tail[0]["velocity"]), (480, 72))
        self.assertTrue(tail[0]["mirrors_source_event"])
        self.assertTrue(any(e["tick"] == 480 and "F4" in e["description"]
                            for e in seg["end_boundary_source_events"]))
        sim = verify.simulate_output(mid)
        self.assertEqual(sim["leftover_notes"], 0)


class DiagnosticsTests(unittest.TestCase):
    def test_unsupported_smpte_and_format2_and_truncated(self):
        with tempfile.TemporaryDirectory() as d:
            files = fx.build_diagnostic_files(d)
            by_name = {os.path.basename(p): p for p in files}
            with self.assertRaises(UnsupportedTimingError) as cm:
                analyze_file(by_name["bad_smpte.mid"])
            self.assertIn("SMPTE", str(cm.exception))
            with self.assertRaises(UnsupportedTimingError) as cm:
                analyze_file(by_name["bad_format2.mid"])
            self.assertIn("格式 2", str(cm.exception))
            with self.assertRaises(MidiParseError) as cm:
                analyze_file(by_name["bad_truncated.mid"])
            self.assertIn("不完整", str(cm.exception))

    def test_unmatched_release_warning_but_cut_succeeds(self):
        with tempfile.TemporaryDirectory() as d:
            files = fx.build_diagnostic_files(d)
            src = os.path.join(d, "unmatched_release.mid")
            an = analyze_file(src)
            codes = [x.code for x in an.diagnostics]
            self.assertIn("unmatched-release", codes)
            out = os.path.join(d, "out")
            report = run_cut(src, [SegmentSpec("u", 0, 960)], out)
            seg = report["segments"][0]
            # 孤立松键被如实保留在导出流中, 配对表/自检明确报出未匹配 (诊断不掩盖)
            self.assertEqual(len(seg["unmatched_output_releases"]), 1)
            self.assertFalse(all(c["ok"] for c in seg["self_checks"]
                                 if c["name"].startswith("输出所有 Note On")))
            # MIDI 与核对单仍正常导出, 核对单包含诊断代码
            self.assertTrue(os.path.isfile(os.path.join(out, seg["output_midi"])))
            md = open(os.path.join(out, seg["output_checklist"]), encoding="utf-8").read()
            self.assertIn("unmatched-release", md)
            # 源文件未被改动
            self.assertTrue(os.path.isfile(src))

    def test_interval_validation(self):
        data = fx.build_type1_bytes()
        an = analyze_bytes(data, "f.mid")
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(Exception):
                cut_segment(an, SegmentSpec("bad", 1000, 100), d)
            with self.assertRaises(Exception):
                cut_segment(an, SegmentSpec("bad", -1, 100), d)

    def test_source_never_modified_and_overwrite_guard(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "song.mid")
            with open(src, "wb") as f:
                f.write(fx.build_type1_bytes())
            before = hashlib.sha256(open(src, "rb").read()).hexdigest()
            out = os.path.join(d, "out")
            run_cut(src, [SegmentSpec("seg", 480, 2400)], out)
            after = hashlib.sha256(open(src, "rb").read()).hexdigest()
            self.assertEqual(before, after)
            # 输出目录若与源同目录且片段名与源同名, 必须拒绝覆盖
            with self.assertRaises(Exception):
                run_cut(src, [SegmentSpec("song", 0, 100)], d)


class EndToEndTests(unittest.TestCase):
    def test_fixture_plan_cli_and_verifier(self):
        with tempfile.TemporaryDirectory() as d:
            paths = fx.write_all(d)
            out = os.path.join(d, "output")
            rc = cli.main(["cut", paths["type1"], "--plan", paths["plan"],
                           "--outdir", out])
            self.assertEqual(rc, 0)
            self.assertTrue(os.path.isfile(os.path.join(out, "report.json")))
            for seg in fx.SEGMENTS:
                stem = seg["name"]
                self.assertTrue(os.path.isfile(os.path.join(out, stem + ".mid")))
                self.assertTrue(os.path.isfile(os.path.join(out, stem + ".checklist.md")))
            # 独立复核脚本必须全部通过
            rc2 = verify.main(["--output-dir", out])
            self.assertEqual(rc2, 0)

    def test_info_cli(self):
        with tempfile.TemporaryDirectory() as d:
            paths = fx.write_all(d)
            rc = cli.main(["info", paths["type1"]])
            self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
