"""端到端与单元测试：全部使用标准库 unittest，可离线运行。

运行：cd loudness_qc && python3 -m unittest discover -s tests -v
"""

import json
import math
import os
import shutil
import subprocess
import tempfile
import unittest
from array import array

from loudnessqc import dsp
from loudnessqc.analyzer import (apply_gain, classify, measure_channels,
                                 measure_file, plan_gain)
from loudnessqc.fixtures import (build_asymmetric, build_silence, build_spike,
                                 build_step, build_tone, write_media)
from loudnessqc.mediaio import decode_float, encode_wav, probe
from loudnessqc.pipeline import load_manifest, run_pipeline, save_report
from loudnessqc.report import render_markdown

FS = dsp.FS


def sine(frames, freq=1000.0, amp=0.125):
    return array("f", (amp * math.sin(2 * math.pi * freq * i / FS)
                       for i in range(frames)))


class TestDspCore(unittest.TestCase):
    def test_sine_matches_known_values(self):
        x = sine(FS * 3)
        weighted = dsp.k_weight(x)
        mom = dsp.block_mean_squares([weighted], [1.0], 0.4, 0.1)
        I = dsp.integrated_loudness(mom)
        # ffmpeg ebur128 对同信号给出 -21.1 LUFS
        self.assertAlmostEqual(I, -21.1, delta=0.2)
        # 样本峰值理论值 20log10(0.125) = -18.06
        self.assertAlmostEqual(dsp.sample_peak_dbfs(x), -18.06, delta=0.05)
        # 4 倍过采样真峰值与 ffmpeg -18.1 接近（正弦无 inter-sample 超限）
        self.assertAlmostEqual(dsp.true_peak_dbfs(x), -18.1, delta=0.3)

    def test_silence_is_neginf(self):
        z = array("f", [0.0]) * FS
        self.assertEqual(dsp.sample_peak_dbfs(z), float("-inf"))
        self.assertEqual(dsp.true_peak_dbfs(z), float("-inf"))
        mom = dsp.block_mean_squares([dsp.k_weight(z)], [1.0], 0.4, 0.1)
        self.assertEqual(dsp.integrated_loudness(mom), float("-inf"))

    def test_gain_invariance_of_loudness_delta(self):
        x = sine(FS * 2, amp=0.2)
        loud = apply_gain([x], 6.0)[0]
        i1 = dsp.integrated_loudness(
            dsp.block_mean_squares([dsp.k_weight(x)], [1.0], 0.4, 0.1))
        i2 = dsp.integrated_loudness(
            dsp.block_mean_squares([dsp.k_weight(loud)], [1.0], 0.4, 0.1))
        self.assertAlmostEqual(i2 - i1, 6.0, delta=0.1)

    def test_true_peak_catches_inter_sample_overshoot(self):
        # 构造相邻样本接近满度且符号反转：过采样峰值应高于样本峰值
        x = array("f", [0.0]) * FS
        for i in range(FS):
            x[i] = 0.95 if (i // 2) % 2 == 0 else -0.95
        sp = dsp.sample_peak_dbfs(x)
        tp = dsp.true_peak_dbfs(x)
        self.assertGreater(tp, sp)


class TestFixturesAndMeasurement(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="lqc_test_")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _wav(self, name, channels):
        path = os.path.join(self.tmp, name)
        encode_wav(channels, path)
        return path

    def test_classify_silent_normal_unmeasurable(self):
        silent = self._wav("silent.wav", build_silence(2.0))
        normal = self._wav("normal.wav", build_tone(2.0))
        ch_s, n_s = decode_float(silent)
        ch_n, n_n = decode_float(normal)
        self.assertEqual(classify(ch_s, n_s), "silent")
        self.assertEqual(classify(ch_n, n_n), "normal")
        # 0.2s 短素材：无法测量
        short = self._wav("short.wav", [sine(int(0.2 * FS))] * 2)
        ch_sh, n_sh = decode_float(short)
        self.assertEqual(classify(ch_sh, n_sh), "unmeasurable")

    def test_step_fixture_detects_step_event(self):
        path = self._wav("step.wav", build_step())
        m = measure_file(path, cross_check=False)
        self.assertEqual(m["status"], "normal")
        types = [e["type"] for e in m["events"]]
        self.assertIn("step", types)
        ev = next(e for e in m["events"] if e["type"] == "step")
        # 阶跃发生在 3.0s，检测窗结束时间应落在其附近
        self.assertAlmostEqual(ev["time"], 3.4, delta=0.6)
        self.assertGreaterEqual(abs(ev["delta_lu"]), 5.0)

    def test_spike_fixture_detects_spike_event(self):
        path = self._wav("spike.wav", build_spike())
        m = measure_file(path, cross_check=False)
        types = [e["type"] for e in m["events"]]
        self.assertIn("spike", types)
        # 尖峰上升/回落沿不应再误报为阶跃
        self.assertNotIn("step", types)
        ev = next(e for e in m["events"] if e["type"] == "spike")
        # 尖峰在 3.0s 出现
        self.assertAlmostEqual(ev["time"], 3.1, delta=0.5)
        self.assertGreaterEqual(ev["delta_lu"], 8.0)

    def test_asymmetric_per_channel_peaks(self):
        path = self._wav("asym.wav", build_asymmetric())
        m = measure_file(path, cross_check=False)
        ch1, ch2 = m["per_channel"]
        # 左声道 0.9 振幅、右声道 0.2，真峰值差距应超过 10 dB
        self.assertGreater(ch1["true_peak_dbfs"] - ch2["true_peak_dbfs"], 10.0)

    def test_roundtrip_preserves_samples_and_duration(self):
        src = self._wav("tone.wav", build_tone(2.0))
        channels, frames = decode_float(src)
        out = os.path.join(self.tmp, "out.wav")
        encode_wav(apply_gain(channels, -3.0), out)
        ch2, frames2 = decode_float(out)
        self.assertEqual(frames, frames2)
        self.assertEqual(len(channels), len(ch2))
        factor = 10 ** (-3.0 / 20.0)
        for a, b in zip(channels[0][:100], ch2[0][:100]):
            self.assertAlmostEqual(b, a * factor, delta=1e-6)


class TestGainPlanning(unittest.TestCase):
    def _meas(self, amp, duration=3.0):
        x = sine(int(duration * FS), amp=amp)
        return measure_channels([x, x], int(duration * FS))

    def test_meets_target_when_headroom_allows(self):
        m = self._meas(0.1)  # 远低于满度
        plan = plan_gain(m, target_lufs=-23.0, max_true_peak_dbfs=-2.0)
        self.assertEqual(plan["decision"], "meets-target")
        self.assertAlmostEqual(
            m["integrated_lufs"] + plan["gain_db"], -23.0, delta=0.5)

    def test_peak_limited_marks_shortfall_not_success(self):
        # 低电平稳态信号需要大幅提升，但峰值预算（上限 -6 dBFS）不够：
        # 所需增益 = 目标-I = 21 dB，峰值预算 = -6-TP ≈ 20 dB
        m = self._meas(0.05)  # I 约 -26 LUFS、TP 约 -26 dBFS
        plan = plan_gain(m, target_lufs=-5.0, max_true_peak_dbfs=-6.0)
        self.assertEqual(plan["decision"], "peak-limited")
        # 预计真峰值被压在上限附近，且响度差距被明确报告
        self.assertLessEqual(plan["expected_true_peak_dbfs"], -5.9)
        self.assertGreater(plan["target_shortfall_lu"], 0.5)


class TestPipelineEndToEnd(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp(prefix="lqc_pipe_")
        self.fix = os.path.join(self.work, "fixtures")
        os.makedirs(self.fix)
        # 纯 WAV 素材，测试跑得快
        self.files = {
            "step": write_media(build_step(),
                                os.path.join(self.fix, "step.mov"),
                                with_video=False),
            "spike": write_media(build_spike(),
                                 os.path.join(self.fix, "spike.mov"),
                                 with_video=False),
            "silent": write_media(build_silence(),
                                  os.path.join(self.fix, "silent.mov"),
                                  with_video=False),
            "asym": write_media(build_asymmetric(),
                                os.path.join(self.fix, "asym.mov"),
                                with_video=False),
        }
        # 0.2s 超短素材 → 无法测量
        short_path = os.path.join(self.fix, "short.wav")
        encode_wav([sine(int(0.2 * FS))] * 2, short_path)
        self.files["short"] = short_path
        # 低电平稳态素材 → 高目标 + 严峰值上限会卡住提升
        quiet_path = os.path.join(self.fix, "quiet.wav")
        encode_wav(
            [sine(int(4.0 * FS), freq=440, amp=0.05)] * 2, quiet_path)
        self.files["quiet"] = quiet_path

    def tearDown(self):
        shutil.rmtree(self.work, ignore_errors=True)

    def _manifest(self, max_tp=-2.0, target=-23.0):
        return {
            "max_true_peak_dbfs": max_tp,
            "base_dir": self.fix,
            "clips": [
                {"id": "step", "file": os.path.basename(self.files["step"]),
                 "target_lufs": target},
                {"id": "spike", "file": os.path.basename(self.files["spike"]),
                 "target_lufs": target},
                {"id": "silent", "file": os.path.basename(self.files["silent"]),
                 "target_lufs": target},
                {"id": "asym", "file": os.path.basename(self.files["asym"]),
                 "target_lufs": target},
                {"id": "short", "file": os.path.basename(self.files["short"]),
                 "target_lufs": target},
            ],
        }

    def test_full_pipeline_report_structure_and_verdicts(self):
        manifest_path = os.path.join(self.work, "manifest.json")
        with open(manifest_path, "w", encoding="utf-8") as fh:
            json.dump(self._manifest(), fh)
        manifest = load_manifest(manifest_path)
        out_dir = os.path.join(self.work, "adjusted")
        report = run_pipeline(manifest, out_dir, cross_check=False)

        by_id = {c["id"]: c for c in report["clips"]}

        # 无声与无法测量被区分
        self.assertEqual(
            by_id["silent"]["first_measurement"]["status"], "silent")
        self.assertEqual(
            by_id["short"]["first_measurement"]["status"], "unmeasurable")
        self.assertFalse(
            by_id["short"]["second_measurement"]["verdict"]["pass"])

        # 正常片：首轮/二次并列，二次实测响度随增益变化，时长与声道保持
        for cid in ("step", "spike", "asym"):
            clip = by_id[cid]
            first = clip["first_measurement"]
            second = clip["second_measurement"]
            self.assertTrue(second["duration_preserved"])
            self.assertTrue(second["channels_preserved"])
            self.assertEqual(second["n_channels"], first["n_channels"])
            self.assertAlmostEqual(
                second["duration_s"], first["duration_s"], delta=0.05)
            expected = first["integrated_lufs"] + clip["gain_plan"]["gain_db"]
            self.assertAlmostEqual(
                second["integrated_lufs"], expected, delta=0.3)
            self.assertTrue(os.path.exists(second["adjusted_path"]))

        # 切点数量 = 片段数-1，时间单调递增，含逐声道真峰值
        self.assertEqual(len(report["cuts"]), 4)
        times = [c["timeline_s"] for c in report["cuts"]]
        self.assertEqual(times, sorted(times))
        cut_normal = report["cuts"][0]
        self.assertIn("per_channel_true_peak", cut_normal)

        # 含无法测量片的清单整体不得判成功
        self.assertFalse(report["overall_pass"])

        # 报告可渲染为 Markdown 且为合法 JSON 落盘
        md = render_markdown(report)
        self.assertIn("响度验收报告", md)
        json_path = os.path.join(out_dir, "report.json")
        with open(json_path, "w", encoding="utf-8") as fh:
            json.dump(report, fh, ensure_ascii=False)
        with open(json_path, encoding="utf-8") as fh:
            json.load(fh)

    def test_peak_limited_clip_not_marked_success(self):
        # 很严的峰值上限 + 需要提升的安静素材：必然受峰值预算限制
        strict_manifest = {
            "max_true_peak_dbfs": -6.0,
            "base_dir": self.fix,
            "clips": [
                {"id": "quiet",
                 "file": os.path.basename(self.files["quiet"]),
                 "target_lufs": -5.0},
            ],
        }
        manifest_path = os.path.join(self.work, "manifest_strict.json")
        with open(manifest_path, "w", encoding="utf-8") as fh:
            json.dump(strict_manifest, fh)
        manifest = load_manifest(manifest_path)
        report = run_pipeline(
            manifest, os.path.join(self.work, "adj2"), cross_check=False)
        quiet = report["clips"][0]
        self.assertEqual(quiet["gain_plan"]["decision"], "peak-limited")
        self.assertFalse(quiet["second_measurement"]["verdict"]["pass"])
        # 复测真峰值不得突破上限（容差外）
        self.assertLessEqual(
            quiet["second_measurement"]["true_peak_dbfs"], -6.0 + 0.1 + 0.3)


class TestReportSerialization(unittest.TestCase):
    def test_non_finite_floats_become_strict_json_null(self):
        tmp = tempfile.mkdtemp(prefix="lqc_json_")
        try:
            report = {
                "overall_pass": False,
                "clips": [{
                    "first_measurement": {
                        "status": "silent",
                        "integrated_lufs": float("-inf"),
                        "true_peak_dbfs": float("nan"),
                    },
                }],
            }
            path = os.path.join(tmp, "report.json")
            save_report(report, path)
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
            self.assertNotIn("Infinity", text)
            self.assertNotIn("NaN", text)
            loaded = json.loads(text)  # 严格解析必须成功
            self.assertIsNone(
                loaded["clips"][0]["first_measurement"]["integrated_lufs"])
            self.assertIsNone(
                loaded["clips"][0]["first_measurement"]["true_peak_dbfs"])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
