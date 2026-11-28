#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_redact.py — 遮盖工具测试（python3 -m unittest 直接运行，无第三方依赖）

覆盖：
  1. 区间包含：普通区间落在文件内部；
  2. 边缘：贴起点/贴终点/完全越界/部分越界裁剪/无效标记；
  3. 重叠合并与模式冲突裁决；
  4. 双声道同时替换（静音与提示音分别逐采样校验）；
  5. 未标记部分逐字节不变、时间轴帧数不变；
  6. 试听版下混帧数与遮盖规则；
  7. 边界试听片段完全不含原声；
  8. 外扩取整与 24-bit 单声道通路。
"""

import json
import math
import os
import struct
import subprocess
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import make_samples  # noqa: E402
import redact  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def read_wav_frames(path):
    with wave.open(path, "rb") as wf:
        return wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.getnframes(), wf.readframes(wf.getnframes())


def write_markers(tmpdir, markers, name="markers.json"):
    p = os.path.join(tmpdir, name)
    with open(p, "w", encoding="utf-8") as f:
        json.dump({"markers": markers}, f)
    return p


def stereo16_source(tmpdir):
    p = os.path.join(tmpdir, "stereo.wav")
    make_samples.make_stereo_16bit(p, duration_s=2.0, framerate=48000)
    return p


class PlanningTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.src = stereo16_source(self.tmp)
        self.params, _ = redact.read_wav(self.src)  # 96000 帧 / 48000Hz -> 2000ms

    def test_invalid_markers_are_separated(self):
        markers = [
            {"id": "bad-end", "start_ms": 100, "end_ms": 100},               # 零时长
            {"id": "bad-order", "start_ms": 500, "end_ms": 400},             # 反向
            {"id": "bad-fields"},                                              # 缺字段
            {"id": "bad-mode", "start_ms": 10, "end_ms": 20, "mode": "noise"},
            {"id": "ok", "start_ms": 100, "end_ms": 200},
        ]
        accepted, rejected = redact.plan_segments(markers, self.params)
        self.assertEqual([m["id"] for m in accepted], ["ok"])
        self.assertEqual(
            {r["id"]: r["reason"] for r in rejected},
            {"bad-end": "non_positive_duration",
             "bad-order": "non_positive_duration",
             "bad-fields": "invalid_fields",
             "bad-mode": "unknown_mode"})

    def test_boundary_classification_and_clamp(self):
        markers = [
            {"id": "touch-start", "start_ms": 0, "end_ms": 50},
            {"id": "touch-end", "start_ms": 1950, "end_ms": 2000},
            {"id": "overflow", "start_ms": 1980, "end_ms": 2500},             # 部分越界
            {"id": "before", "start_ms": -500, "end_ms": -100},               # 完全越界
            {"id": "after", "start_ms": 2000, "end_ms": 3000},                # 完全越界
        ]
        accepted, rejected = redact.plan_segments(markers, self.params)
        by_id = {m["id"]: m for m in accepted}
        self.assertEqual(by_id["touch-start"]["boundary_touch"], ["start"])
        self.assertEqual(by_id["touch-end"]["boundary_touch"], ["end"])
        self.assertTrue(by_id["overflow"]["clipped"])
        self.assertEqual(by_id["overflow"]["end_sample"], self.params.nframes)
        self.assertEqual({r["id"] for r in rejected}, {"before", "after"})
        for r in rejected:
            self.assertEqual(r["reason"], "fully_outside_bounds")

    def test_outward_rounding_covers_requested_span(self):
        # 24000Hz：1ms = 24 帧；起止都不落在帧网格上时验证外扩
        params = redact.WavParams(2, 2, 24000, 48000)
        s, e = redact.ms_to_samples_outward(10.05, 20.05, 24000)
        self.assertLessEqual(s / 24000 * 1000, 10.05)   # 起点不晚于请求
        self.assertGreaterEqual(e / 24000 * 1000, 20.05)  # 终点不早于请求
        self.assertEqual(s, math.floor(10.05 / 1000 * 24000))
        self.assertEqual(e, math.ceil(20.05 / 1000 * 24000))

    def test_overlap_merge_and_mode_conflict(self):
        markers = [
            {"id": "a", "start_ms": 100, "end_ms": 300, "mode": "silence"},
            {"id": "b", "start_ms": 200, "end_ms": 400, "mode": "beep"},      # 重叠且冲突
            {"id": "c", "start_ms": 400, "end_ms": 500, "mode": "beep"},      # 仅相邻不合并
        ]
        accepted, _ = redact.plan_segments(markers, self.params)
        segments = redact.merge_segments(accepted)
        self.assertEqual(len(segments), 2)
        merged, adjacent = segments
        self.assertEqual(merged["source_markers"], ["a", "b"])
        self.assertEqual(merged["mode"], "silence")  # 最早起始的 a 裁决
        self.assertEqual(merged["mode_conflicts"][0]["marker_id"], "b")
        self.assertEqual(merged["mode_conflicts"][0]["kept_mode"], "silence")
        self.assertEqual(adjacent["source_markers"], ["c"])
        self.assertEqual(merged["end_sample"], redact.ms_to_samples_outward(200, 400, 48000)[1])


class EndToEndTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.src = stereo16_source(self.tmp)
        self.params, self.src_frames = redact.read_wav(self.src)

    def _run(self, markers):
        mp = write_markers(self.tmp, markers)
        out_dir = os.path.join(self.tmp, "out")
        report, _ = redact.run(self.src, mp, out_dir, 1000.0, 0.3, 150.0)
        return report, out_dir

    def test_silence_replaces_both_channels_and_gaps_untouched(self):
        markers = [{"id": "inner", "start_ms": 500, "end_ms": 700, "mode": "silence"}]
        report, out_dir = self._run(markers)
        self.assertTrue(report["verification"]["passed"])
        seg = report["segments"][0]
        s, e = seg["start_sample"], seg["end_sample"]

        nch, width, rate, nframes, red = read_wav_frames(
            os.path.join(out_dir, "stereo.redacted.wav"))
        self.assertEqual(nframes, self.params.nframes)          # 时间轴不变
        vals = redact.decode_samples(red, nch, width)

        # 遮盖区内双声道全部为静音零值
        for f in range(s, e):
            self.assertEqual(vals[f * 2], 0)
            self.assertEqual(vals[f * 2 + 1], 0)
        # 遮盖区外与原版逐字节一致
        frame_size = nch * width
        self.assertEqual(red[:s * frame_size], self.src_frames[:s * frame_size])
        self.assertEqual(red[e * frame_size:], self.src_frames[e * frame_size:])

    def test_beep_replaces_both_channels_with_identical_tone(self):
        markers = [{"id": "tone", "start_ms": 300, "end_ms": 900, "mode": "beep"}]
        report, out_dir = self._run(markers)
        self.assertTrue(report["verification"]["passed"])
        seg = report["segments"][0]
        _, _, _, _, red = read_wav_frames(os.path.join(out_dir, "stereo.redacted.wav"))
        vals = redact.decode_samples(red, 2, 2)
        for f in range(seg["start_sample"], seg["end_sample"]):
            expected = redact.beep_value(f, 48000, 1000.0, 0.3, 2)
            self.assertEqual(vals[f * 2], expected)       # 左
            self.assertEqual(vals[f * 2 + 1], expected)   # 右：双声道同时替换

    def test_preview_is_downmixed_with_same_timeline(self):
        markers = [{"id": "x", "start_ms": 100, "end_ms": 800, "mode": "beep"}]
        report, out_dir = self._run(markers)
        pch, pwidth, prate, pnframes, pframes = read_wav_frames(
            os.path.join(out_dir, "stereo.preview.wav"))
        self.assertEqual((pch, prate, pnframes), (1, 48000, self.params.nframes))
        # 非遮盖帧应为左右声道均值（取整一致）
        src_vals = redact.decode_samples(self.src_frames, 2, 2)
        mono = redact.decode_samples(pframes, 1, 2)
        f = 10  # 落在遮盖区外
        self.assertEqual(mono[f], int(round((src_vals[f * 2] + src_vals[f * 2 + 1]) / 2)))

    def test_boundary_clips_contain_no_original_audio(self):
        markers = [{"id": "long", "start_ms": 200, "end_ms": 1200, "mode": "silence"},
                   {"id": "short", "start_ms": 1500, "end_ms": 1550, "mode": "beep"}]
        report, out_dir = self._run(markers)
        _, _, _, _, red = read_wav_frames(os.path.join(out_dir, "stereo.redacted.wav"))
        red_vals = redact.decode_samples(red, 2, 2)
        for clip in report["boundary_clips"]:
            nch, width, rate, nframes, cframes = read_wav_frames(
                os.path.join(out_dir, clip["file"]))
            cvals = redact.decode_samples(cframes, nch, width)
            self.assertEqual(nframes, clip["end_sample"] - clip["start_sample"])
            # 窗口完全位于合并后的遮盖区间内部 -> 几何上不可能含原声
            containing = next(s for s in report["segments"] if s["id"] == clip["segment_id"])
            self.assertGreaterEqual(clip["start_sample"], containing["start_sample"])
            self.assertLessEqual(clip["end_sample"], containing["end_sample"])
            # 内容必须与成品遮盖区对应切片完全一致（而非从原版切出）
            fs = nch * width
            a = clip["start_sample"] * fs
            self.assertEqual(cframes, red[a:a + nframes * fs])
            # 逐采样满足替换规则：静音全零；提示音等于本地生成波形
            for i, v in enumerate(cvals):
                frame = clip["start_sample"] + i // nch
                if containing["mode"] == "silence":
                    self.assertEqual(v, 0)
                else:
                    self.assertEqual(v, redact.beep_value(frame, 48000, 1000.0, 0.3, width))
        labels = {c["label"] for c in report["boundary_clips"]}
        self.assertIn("head", labels)
        self.assertIn("tail", labels)
        self.assertIn("full", labels)  # 短区间走整段导出

    def test_report_records_effective_positions_and_conflicts(self):
        markers = [
            {"id": "a", "start_ms": 100, "end_ms": 300},
            {"id": "b", "start_ms": 250, "end_ms": 260, "mode": "beep"},
        ]
        report, _ = self._run(markers)
        self.assertEqual(report["summary"]["input_markers"], 2)
        self.assertEqual(report["summary"]["merged_segments"], 1)
        self.assertEqual(report["summary"]["mode_conflicts"], 1)
        m = next(m for m in report["markers"] if m["id"] == "a")
        self.assertTrue(m["mode_defaulted"])  # 缺省 silence
        seg = report["segments"][0]
        self.assertEqual(seg["mode"], "silence")
        # 每个接受标记都有最终采样位置
        for m in report["markers"]:
            self.assertIn("start_sample", m)
            self.assertIn("end_sample", m)
            self.assertIn("effective_start_ms", m)


class Mono24BitTests(unittest.TestCase):
    def test_24bit_mono_pathway(self):
        tmp = tempfile.mkdtemp()
        src = os.path.join(tmp, "mono24.wav")
        make_samples.make_mono_24bit(src)
        mp = write_markers(tmp, [{"id": "z", "start_ms": 100, "end_ms": 400, "mode": "beep"}])
        out_dir = os.path.join(tmp, "out")
        report, _ = redact.run(src, mp, out_dir, 880.0, 0.25, 100.0)
        self.assertTrue(report["verification"]["passed"])
        nch, width, rate, nframes, _ = read_wav_frames(
            os.path.join(out_dir, "mono24.redacted.wav"))
        self.assertEqual((nch, width), (1, 3))
        pch, pwidth, _, pn, _ = read_wav_frames(os.path.join(out_dir, "mono24.preview.wav"))
        self.assertEqual((pch, pwidth, pn), (1, 3, nframes))  # 单声道试听版帧数一致


class CliSmokeTest(unittest.TestCase):
    def test_cli_end_to_end(self):
        tmp = tempfile.mkdtemp()
        src = stereo16_source(tmp)
        mp = write_markers(tmp, [{"id": "x", "start_ms": 100, "end_ms": 300}])
        out_dir = os.path.join(tmp, "cli_out")
        proc = subprocess.run(
            [sys.executable, os.path.join(ROOT, "redact.py"), src, mp,
             "--out-dir", out_dir, "--clip-ms", "120"],
            capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("校验：通过", proc.stdout)
        for name in ("stereo.redacted.wav", "stereo.preview.wav", "stereo.report.json"):
            self.assertTrue(os.path.isfile(os.path.join(out_dir, name)))


if __name__ == "__main__":
    unittest.main(verbosity=2)
