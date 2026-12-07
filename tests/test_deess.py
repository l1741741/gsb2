"""deess 工具的标准库 unittest 测试。

运行：
    python3 -m unittest discover -s tests -v
或在仓库根目录：
    python3 -m unittest tests.test_deess -v
"""

from __future__ import annotations

import json
import math
import sys
import tempfile
import unittest
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from deess import cli, dsp  # noqa: E402
from deess.config import Config  # noqa: E402
from deess.detect import analyze, merge_candidates  # noqa: E402
from deess.process import (  # noqa: E402
    apply_reduction,
    build_reduction_curve,
    parse_clip_specs,
    plan_candidates,
    run_pipeline,
)
from deess.synth import generate_basic, generate_merge, render  # noqa: E402
from deess.verify import run_verify  # noqa: E402
from deess.wavio import WavError, read_wav, write_wav  # noqa: E402

SR = 44100


class TestWavIO(unittest.TestCase):
    def test_roundtrip_mono16(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "t.wav"
            n = SR
            samples = [0.3 * math.sin(2 * math.pi * 440 * i / SR) for i in range(n)]
            write_wav(p, samples, SR)
            x, sr, info = read_wav(p)
            self.assertEqual(sr, SR)
            self.assertEqual(info["channels"], 1)
            self.assertEqual(info["sampwidth"], 2)
            self.assertEqual(len(x), n)
            err = max(abs(a - b) for a, b in zip(x, samples))
            self.assertLess(err, 2.0 / 32768.0)

    def test_reject_stereo_and_24bit(self):
        with tempfile.TemporaryDirectory() as td:
            st = Path(td) / "stereo.wav"
            with wave.open(str(st), "wb") as w:
                w.setnchannels(2)
                w.setsampwidth(2)
                w.setframerate(SR)
                w.writeframes(b"\x00\x00" * 100)
            with self.assertRaises(WavError):
                read_wav(st)

            b24 = Path(td) / "b24.wav"
            with wave.open(str(b24), "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(3)
                w.setframerate(SR)
                w.writeframes(b"\x00\x00\x00" * 100)
            with self.assertRaises(WavError):
                read_wav(b24)


class TestDsp(unittest.TestCase):
    def test_fft_locates_tone(self):
        n = 1024
        tone = [math.sin(2 * math.pi * 7000 * i / SR) for i in range(n)]
        spec = dsp.fft_radix2([complex(v, 0.0) for v in tone])
        power = [abs(spec[k]) ** 2 for k in range(n // 2 + 1)]
        peak_bin = max(range(len(power)), key=lambda k: power[k])
        self.assertAlmostEqual(peak_bin * SR / n, 7000, delta=60)

    def test_zero_phase_bandpass_selectivity(self):
        n = SR  # 1 秒
        t = [i / SR for i in range(n)]
        tone7k = [0.5 * math.sin(2 * math.pi * 7000 * v) for v in t]
        tone1k5 = [0.5 * math.sin(2 * math.pi * 1500 * v) for v in t]
        b7 = dsp.zero_phase_bandpass(tone7k, 5200, 9000, SR, order=4)
        b15 = dsp.zero_phase_bandpass(tone1k5, 5200, 9000, SR, order=4)
        r7 = dsp.rms_range(b7, int(0.2 * SR), int(0.8 * SR))
        r15 = dsp.rms_range(b15, int(0.2 * SR), int(0.8 * SR))
        self.assertGreater(r7 / (0.5 / math.sqrt(2)), 0.82)   # 带内基本平坦通过
        self.assertLess(20 * math.log10(r15 / (0.5 / math.sqrt(2))), -40)  # 低频强抑制

    def test_cosine_ramp_endpoints(self):
        self.assertEqual(dsp.cosine_ramp(0.0), 0.0)
        self.assertEqual(dsp.cosine_ramp(1.0), 1.0)
        self.assertAlmostEqual(dsp.cosine_ramp(0.5), 0.5, places=6)


class TestEnvelopeAndPlan(unittest.TestCase):
    def _cand(self, cid="C01", score=9.3, start=1000, end=20000, depth=6.0):
        return {
            "cid": cid, "start_sample": start, "end_sample": end,
            "duration_ms": (end - start) / SR * 1000,
            "peak_score_db": score, "loc_db": 8.0, "peak_exc_sib_db": 20.0,
            "merged_from": ["E01"], "raw_events": [],
            "applied_peak_reduction_db": depth,
        }

    def test_envelope_shape_and_endpoints(self):
        cfg = Config()
        n = SR
        red = build_reduction_curve(n, [self._cand()], SR, cfg)
        self.assertEqual(red[0], 0.0)
        self.assertEqual(red[-1], 0.0)
        # 保持段中部达到峰深
        mid = (1000 + 20000) // 2
        self.assertAlmostEqual(red[mid], 6.0, places=6)
        # 包络永不超过峰深
        self.assertLessEqual(max(red), 6.0 + 1e-9)

    def test_plan_strength_and_cap_warning(self):
        cfg = Config()  # sensitivity 5, strong_margin 4 -> score 9.3 拿满
        planned, warnings = plan_candidates([self._cand(score=9.3)], cfg)
        self.assertAlmostEqual(planned[0]["strength"], 1.0, places=3)
        self.assertAlmostEqual(planned[0]["applied_peak_reduction_db"], 6.0, places=3)
        self.assertFalse(planned[0]["at_cap"])
        self.assertEqual(warnings, [])

        cfg_cap = Config(reduction_db=8.0, max_reduction_db=3.0)
        planned, warnings = plan_candidates([self._cand(score=20.0)], cfg_cap)
        self.assertTrue(planned[0]["at_cap"])
        self.assertEqual(planned[0]["applied_peak_reduction_db"], 3.0)
        self.assertEqual(len(warnings), 1)
        self.assertEqual(warnings[0]["code"], "max_reduction_reached")

    def test_clip_spec_parsing(self):
        cfg = Config()
        planned = [self._cand()]
        n = 3 * SR
        clips = parse_clip_specs(["1.5-2.0"], planned, SR, n, cfg)
        self.assertEqual(len(clips), 1)
        self.assertEqual((clips[0].start_sample, clips[0].end_sample),
                         (int(1.5 * SR), int(2.0 * SR)))
        clips2 = parse_clip_specs(["cand:C01"], planned, SR, n, cfg)
        pad = int(round(cfg.clip_pad_ms / 1000 * SR))
        # 候选起点 1000 减去余量为负，裁切时夹到 0；终点加余量
        self.assertEqual(clips2[0].start_sample, 0)
        self.assertEqual(clips2[0].end_sample, 20000 + pad)
        with self.assertRaises(ValueError):
            parse_clip_specs(["cand:NOPE"], planned, SR, n, cfg)


class TestSyntheticDetection(unittest.TestCase):
    def test_basic_profile_classification(self):
        mix, gt = generate_basic()
        det = analyze(mix, SR, Config())
        cands = [e for e in det.raw_events if e.decision == "candidate"]
        self.assertEqual(len(cands), 1, [e.reason for e in det.raw_events])
        c = cands[0]
        hf = next(c_ for c_ in gt["components"] if c_["id"] == "hf_low")["hf"]
        target_center_ms = (hf["start_sample"] + hf["end_sample"]) / 2 / SR * 1000
        cand_center_ms = (c.start_sample + c.end_sample) / 2 / SR * 1000
        self.assertLess(abs(cand_center_ms - target_center_ms), 90)
        bb = next(e for e in det.raw_events if e.reason == "broadband_co_rise")
        self.assertTrue(bb.reason_detail)
        # 持续底声区域应覆盖绝大部分时间轴（事件间隙已桥接）
        total_cov = sum(p.end_sample - p.start_sample for p in det.persistent_regions)
        self.assertGreater(total_cov / len(mix), 0.9)

    def test_merge_profile_merges_close_pair(self):
        mix, _gt = generate_merge()
        det = analyze(mix, SR, Config())
        merged = merge_candidates(det.raw_events, SR, Config())
        self.assertEqual(len(merged), 2, [m["cid"] for m in merged])
        pair = max(merged, key=lambda m: len(m["merged_from"]))
        self.assertEqual(len(pair["merged_from"]), 2)

    def test_pipeline_reduces_high_and_keeps_low(self):
        mix, _ = generate_basic()
        res = run_pipeline(mix, SR, Config(), clip_specs=[])
        self.assertEqual(len(res["processed"]), len(mix))
        c = res["candidates"][0]
        m = c["measurements"]
        self.assertLess(m["high_change_db"], -2.5)          # 处理支能量：高频确实被压
        self.assertLess(m["high_audio_change_db"], -1.5)    # 成品音频 STFT 同向且明显
        self.assertLess(abs(m["low_change_db"]), 0.5)       # 175Hz 低音保留
        # 零衰减时逐样本恒等
        zero = [0.0] * len(mix)
        y0, d0 = apply_reduction(mix, SR, Config(), zero)
        self.assertTrue(all(abs(a - b) < 1e-12 for a, b in zip(y0, mix)))
        self.assertTrue(all(abs(v) < 1e-12 for v in d0))


class TestEndToEndCLI(unittest.TestCase):
    def test_synth_process_verify_cli(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            wav_path, gt_path, gt = render(td / "src", profile="basic", seed=48971)
            out = td / "out"
            rc = cli.main([
                "process", str(wav_path), "--outdir", str(out),
                "--clip", "1.55-2.15", "--clip", "3.70-4.35",
            ])
            self.assertEqual(rc, 0)
            self.assertTrue((out / "processed_full.wav").exists())
            self.assertTrue((out / "original_full.wav").exists())
            self.assertTrue((out / "diff_full.wav").exists())
            self.assertTrue((out / "report.json").exists())
            self.assertTrue((out / "report.md").exists())
            self.assertTrue((out / "audition.html").exists())
            self.assertTrue((out / "audition-data.js").exists())
            for suffix in ("orig", "processed", "diff"):
                self.assertTrue((out / "clips" / f"K01_{suffix}.wav").exists())
            result = run_verify(out, gt_path=gt_path)
            failed = [c for c in result["checks"] if not c["ok"]]
            self.assertTrue(result["ok"],
                            "核对失败项：\n" + "\n".join(
                                f"  {c['name']} —— {c['detail']}" for c in failed))
            # report.json 可被重新解析且 GT 与文件记录一致
            report = json.loads((out / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["summary"]["candidate_count"], gt["expectations"]["candidate_count"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
