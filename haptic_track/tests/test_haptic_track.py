"""haptic_track 的单元测试与端到端验证（纯标准库 unittest）。

运行（仓库根目录）：
    python3 -m unittest haptic_track.tests.test_haptic_track -v
"""

from __future__ import annotations

import csv
import math
import sys
import tempfile
import unittest
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from haptic_track.dsp import build_grid, extract_band_rms, map_intensity  # noqa: E402
from haptic_track.engine import TrackConfig, run_engine  # noqa: E402
from haptic_track.markers import load_markers  # noqa: E402
from haptic_track.pipeline import PipelineParams, run_pipeline  # noqa: E402
from haptic_track.synth import write_demo_inputs  # noqa: E402
from haptic_track.wavio import WavInfo, read_channel, write_stereo_pcm16  # noqa: E402


SR = 44100


def make_info(nframes: int, channels: int = 1) -> WavInfo:
    return WavInfo(path="<test>", sample_rate=SR, channels=channels,
                   sampwidth=2, nframes=nframes)


def grid_for_seconds(seconds: float, rate: float = 100.0, window_ms: float = 40.0):
    return build_grid(make_info(int(round(SR * seconds))), rate, window_ms)


def write_silence_wav(path: Path, seconds: float, sr: int = SR, channels: int = 1):
    n = int(sr * seconds)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(b"\x00\x00" * n * channels)


def write_markers(path: Path, rows: list[str], header: str | None = None):
    head = header or "time_ms,duration_ms,kind,intensity,label"
    path.write_text(head + "\n" + "\n".join(rows) + "\n", encoding="utf-8")


class GridMappingTests(unittest.TestCase):
    def test_anchor_sample_mapping_exact(self):
        g = grid_for_seconds(10.0, rate=100.0)
        self.assertEqual(g.frames, 1000)  # k=0..999；k=1000 的锚点 441000 == N
        for k in (0, 1, 410, 490, 999):
            self.assertEqual(g.anchors[k], k * 441)
            self.assertAlmostEqual(g.times_ms[k], k * 10.0)
        # 帧 -> ms 反查
        self.assertEqual(g.frame_at_ms(4100.0), 410)
        self.assertEqual(g.frame_at_ms(4900.0), 490)
        self.assertEqual(g.sample_at_ms(4400.0), 440 * 441)

    def test_bandpass_rejects_high_click_and_passes_bass(self):
        g = grid_for_seconds(2.0, rate=100.0)
        # 55Hz 连续低音
        bass = [0.9 * math.sin(2 * math.pi * 55 * i / SR) for i in range(SR * 2)]
        rms_bass = extract_band_rms(bass, g, 25.0, 120.0)
        self.assertGreater(max(rms_bass), 0.4)
        # 1500Hz 高频（含少量包络）
        click = [0.5 * math.sin(2 * math.pi * 1500 * i / SR)
                 * math.exp(-(i % (SR // 5)) / (SR * 0.003)) for i in range(SR * 2)]
        rms_click = extract_band_rms(click, g, 25.0, 120.0)
        self.assertLess(max(rms_click), 0.05)
        self.assertAlmostEqual(map_intensity(0.636, 0.05, 0.60), 1.0, places=2)
        self.assertEqual(map_intensity(0.01, 0.05, 0.60), 0.0)


class ChannelSelectionTests(unittest.TestCase):
    def test_stereo_channel_selection(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            n = SR
            low = [0.9 * math.sin(2 * math.pi * 55 * i / SR) for i in range(n)]
            high = [0.9 * math.sin(2 * math.pi * 1500 * i / SR) for i in range(n)]
            wav = td / "stereo.wav"
            write_stereo_pcm16(wav, SR, low, high)
            marks = td / "m.csv"
            write_markers(marks, [])  # 只有表头
            out = td / "out"
            rep0 = run_pipeline(PipelineParams(
                audio_path=str(wav), markers_path=str(marks), outdir=out / "ch0",
                channel="0", make_preview=False, attack_ms=0, release_ms=0))
            rep1 = run_pipeline(PipelineParams(
                audio_path=str(wav), markers_path=str(marks), outdir=out / "ch1",
                channel="1", make_preview=False, attack_ms=0, release_ms=0))
            # 左声道（低频）控制强度显著；右声道（高频）几乎无触发
            self.assertGreater(rep0["control_stats"]["max"], 0.8)
            self.assertLess(rep1["control_stats"]["max"], 0.1)
            with self.assertRaises(ValueError):
                run_pipeline(PipelineParams(
                    audio_path=str(wav), markers_path=str(marks), outdir=out / "bad",
                    channel="9", make_preview=False))


class WavIOTests(unittest.TestCase):
    def test_read_24bit_pcm(self):
        import struct
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "t24.wav"
            sr = 8000
            n = 1000
            vals = [0, (1 << 23) - 1, -(1 << 23), 1 << 22]  # 0 / 正满幅 / 负满幅 / 0.5
            frames = bytearray()
            for i in range(n):
                frames += struct.pack("<i", vals[i % 4])[:3]  # 取低 3 字节即小端 24-bit
            with wave.open(str(p), "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(3)
                w.setframerate(sr)
                w.writeframes(bytes(frames))
            info, ch = read_channel(p, 0)
            self.assertEqual(info.sampwidth, 3)
            self.assertEqual(len(ch), n)
            self.assertAlmostEqual(ch[0], 0.0, places=6)
            self.assertAlmostEqual(ch[1], 1.0, places=5)
            self.assertAlmostEqual(ch[2], -1.0, places=6)
            self.assertAlmostEqual(ch[3], 0.5, places=6)

    def test_cli_missing_audio_returns_1(self):
        from haptic_track.cli import main
        with tempfile.TemporaryDirectory() as td:
            rc = main(["generate", "--audio", str(Path(td) / "nope.wav"),
                       "--outdir", str(Path(td) / "out")])
            self.assertEqual(rc, 1)


class CombineAndForbidTests(unittest.TestCase):
    def _small_grid(self, seconds=0.2):
        return grid_for_seconds(seconds, rate=100.0)

    def test_max_combine_counts_once(self):
        g = self._small_grid(0.2)  # K=20
        from haptic_track.markers import MarkerTable, Pulse
        table = MarkerTable()
        table.pulses.append(Pulse(time_ms=40, duration_ms=30, intensity=0.5, row=2,
                                   label="p"))
        audio = [0.0] * g.frames
        for k in range(3, 7):
            audio[k] = 0.4
        cfg = TrackConfig(attack_ms=0.0, release_ms=0.0, strong_threshold=0.9)
        res = run_engine(audio, table, g, cfg)
        for k in range(g.frames):
            self.assertAlmostEqual(res.combined[k], max(audio[k], res.manual[k]), places=9)
        # 重叠帧 k=4,5,6：max(0.4,0.5)=0.5，而不是 0.9
        for k in (4, 5, 6):
            self.assertAlmostEqual(res.control[k], 0.5, places=6)
        self.assertLess(res.combined[4], audio[4] + res.manual[4])  # 绝非相加

    def test_forbid_priority_and_no_spill_across_zone(self):
        g = self._small_grid(0.2)  # 帧 0..19，时间 0..190ms
        from haptic_track.markers import MarkerTable, ForbidZone, Pulse
        table = MarkerTable()
        table.forbids.append(ForbidZone(start_ms=50, duration_ms=50, row=2,
                                        label="f"))  # 帧 [5,10)
        table.pulses.append(Pulse(time_ms=60, duration_ms=20, intensity=1.0, row=3,
                                  label="inside"))  # 帧 [6,8)
        audio = [0.9] * g.frames  # 全段强低频，但总长 < max_hold，不会停顿
        cfg = TrackConfig(attack_ms=20.0, release_ms=20.0,
                          max_hold_ms=10000, pause_ms=1000,
                          strong_threshold=0.7)
        res = run_engine(audio, table, g, cfg)
        # 禁止帧全部硬零
        for k in range(5, 10):
            self.assertTrue(res.forbidden[k])
            self.assertEqual(res.control[k], 0.0)
        # 手工脉冲被判定为完全压制
        ev = [e for e in res.pulse_evidence if e.label == "inside"][0]
        self.assertEqual(ev.classification, "suppressed_by_forbid")
        # 禁区结束后从 0 重新渐强：frame10 单帧最多升 10/20=0.5
        self.assertAlmostEqual(res.control[10], 0.5, places=6)
        self.assertAlmostEqual(res.control[11], 0.9, places=6)
        # 禁区前的高电平回落尾巴没有越过边界：frame4 仍高，frame5 直接为 0
        self.assertGreater(res.control[4], 0.8)
        self.assertEqual(res.control[5], 0.0)

    def test_duty_pause_then_retrigger(self):
        g = grid_for_seconds(3.0, rate=100.0)  # K=300
        from haptic_track.markers import MarkerTable
        table = MarkerTable()
        audio = [0.95] * g.frames
        cfg = TrackConfig(attack_ms=10.0, release_ms=50.0,
                          strong_threshold=0.7, max_hold_ms=300.0, pause_ms=200.0)
        res = run_engine(audio, table, g, cfg)
        self.assertGreaterEqual(len(res.duty_cycles), 2)
        c0 = res.duty_cycles[0]
        self.assertEqual((c0.start_frame, c0.end_frame), (30, 50))
        self.assertEqual(c0.start_sample, 30 * 441)
        self.assertEqual(c0.end_sample, 50 * 441)
        # 回落（每帧 -0.2）在停顿内归零并保持
        self.assertEqual(res.control[35], 0.0)
        for k in range(36, 50):
            self.assertEqual(res.control[k], 0.0)
        # 停顿结束后重新触发
        self.assertGreater(res.control[50], 0.9)
        # 时间表里有 pause 事件且采样号可查
        marks = [r for r in res.timeline_rows if r["category"] == "duty_limiter"]
        self.assertTrue(any(r["landmark"] == "pause_start" and r["source_sample"] == 30 * 441
                            for r in marks))


class MarkerParsingTests(unittest.TestCase):
    def test_chinese_headers_and_kinds(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "cn.csv"
            p.write_text(
                "时间ms,时长ms,类型,强度,标签\n"
                "100,200,脉冲,80,中文脉冲\n"
                "500,300,禁止,,中文禁区\n",
                encoding="utf-8",
            )
            t = load_markers(p, audio_duration_ms=5000)
            self.assertEqual(len(t.pulses), 1)
            self.assertAlmostEqual(t.pulses[0].intensity, 0.8)  # 80 -> 0.8
            self.assertEqual(t.pulses[0].label, "中文脉冲")
            self.assertEqual(len(t.forbids), 1)
            self.assertEqual(t.forbids[0].start_ms, 500)
            self.assertEqual(t.forbids[0].end_ms, 800)

    def test_out_of_range_marker_warns_and_clamps(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "bad.csv"
            write_markers(p, ["9000,1000,pulse,0.5,too_late"])
            t = load_markers(p, audio_duration_ms=1000.0)
            self.assertEqual(len(t.pulses), 0)  # 完全在音频外
            self.assertTrue(any("超出音频时长" in w or "音频之外" in w for w in t.warnings))


class EndToEndDemoTests(unittest.TestCase):
    def test_demo_pipeline_outputs_and_sample_lookup(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            audio, markers = write_demo_inputs(td / "inputs")
            out = td / "out"
            rep = run_pipeline(PipelineParams(
                audio_path=str(audio), markers_path=str(markers), outdir=out,
                channel="0", low_min_hz=25, low_max_hz=120, update_rate=100,
                window_ms=40, gate=0.05, full=0.60, trigger_threshold=0.20,
                attack_ms=50, release_ms=150, strong_threshold=0.70,
                max_hold_ms=900, pause_ms=700,
                preview_carrier_hz=100, preview_gain=0.75,
            ))

            # 产物齐全
            for name in ("control.csv", "timeline.csv", "report.json", "report.md",
                          "preview.wav"):
                self.assertTrue((out / name).exists(), name)

            # 报告分类
            cls = {m["label"]: m["classification"] for m in rep["manual_pulses"]}
            self.assertEqual(cls["manual_only_between_high_clicks"], "manual_only")
            self.assertEqual(cls["manual_pulse_inside_forbidden"], "suppressed_by_forbid")
            self.assertEqual(cls["manual_pulse_over_continuous_bass"], "audio+manual")
            self.assertEqual(rep["counts"]["forbidden_zones"], 1)
            z = rep["forbidden_zones"][0]
            self.assertEqual((z["start_frame"], z["end_frame"]), (410, 490))
            self.assertEqual((z["start_sample"], z["end_sample"]),
                             (410 * 441, 490 * 441))
            self.assertGreaterEqual(rep["counts"]["duty_cycles"], 1)

            # control.csv 行数 = 表头 + 1000 帧；每点 source_sample == frame*441
            with (out / "control.csv").open(encoding="utf-8") as fh:
                rows = list(csv.DictReader(fh))
            self.assertEqual(len(rows), 1000)
            for r in rows[::97]:
                k = int(r["frame"])
                self.assertEqual(int(r["source_sample"]), k * 441)
                self.assertGreaterEqual(float(r["control_value"]), 0.0)
                self.assertLessEqual(float(r["control_value"]), 1.0)
            # 高频点击时刻（200/550/900/1250/1600ms）音频强度不得越过触发门限
            for click_ms in (200, 550, 900, 1250, 1600):
                k = click_ms // 10
                self.assertLess(float(rows[k]["audio_intensity"]), 0.2,
                                f"高频点击在 {click_ms}ms 泄漏到低频触发")

            # 禁止区帧控制值必须全 0
            for k in range(410, 490):
                self.assertEqual(float(rows[k]["control_value"]), 0.0)
                self.assertEqual(rows[k]["forbidden"], "true")

            # 时间表：事件号唯一、采样号合法、含控制片段的四个地标
            with (out / "timeline.csv").open(encoding="utf-8") as fh:
                tl = list(csv.DictReader(fh))
            ids = [r["event_id"] for r in tl]
            self.assertEqual(len(ids), len(set(ids)))
            for r in tl:
                s = int(r["source_sample"])
                self.assertTrue(0 <= s <= SR * 10)
            land = {(r["category"], r["landmark"]) for r in tl}
            self.assertIn(("control_episode", "onset"), land)
            self.assertIn(("control_episode", "peak"), land)
            self.assertIn(("control_episode", "release_start"), land)
            self.assertIn(("control_episode", "release_end"), land)
            self.assertTrue(any(r["source"] == "manual_only"
                                and r["landmark"] == "no_audio_evidence" for r in tl))
            self.assertTrue(any(r["category"] == "forbid_suppression" for r in tl))

            # 预览 WAV 与源音频等采样数（等时长）
            with wave.open(str(out / "preview.wav"), "rb") as w:
                self.assertEqual(w.getframerate(), SR)
                self.assertEqual(w.getnframes(), SR * 10)
                self.assertEqual(w.getnchannels(), 1)

            # report.md 含来源表
            md = (out / "report.md").read_text(encoding="utf-8")
            self.assertIn("manual_only", md)
            self.assertIn("forbid_zone_mid_continuous_bass", md)

    def test_cli_demo_smoke(self):
        from haptic_track.cli import main
        with tempfile.TemporaryDirectory() as td:
            rc = main(["demo", "--outdir", str(Path(td) / "cli_demo")])
            self.assertEqual(rc, 0)
            self.assertTrue((Path(td) / "cli_demo" / "control.csv").exists())
            self.assertTrue((Path(td) / "cli_demo" / "demo_audio.wav").exists())
            self.assertTrue((Path(td) / "cli_demo" / "demo_markers.csv").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
