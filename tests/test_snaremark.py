"""snaremark 端到端与单元测试（python -m unittest discover -s tests）。

运行: .venv/bin/python -m unittest discover -s tests -v
"""
from __future__ import annotations

import csv
import json
import os
import sys
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from snaremark.detect import DetectParams, run_detection, load_refs_for_detect
from snaremark.evaluate import evaluate
from snaremark.pipeline import analyze, write_run
from snaremark.query import query_manifest
from snaremark.synthesize import TAKE_SPECS, generate_samples
from snaremark.wavfile import (WavFormatError, read_wav, write_wav,
                               float_to_int16)

REPO = Path(__file__).resolve().parents[1]


def _read_csv(path: Path) -> list[dict]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


class TestWavIO(unittest.TestCase):
    def test_roundtrip_48k_mono_16bit(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "x.wav"
            pcm = np.array([0, 1234, -5678, 32767, -32768], dtype="<i2")
            write_wav(p, pcm, 48000)
            audio = read_wav(p)
            self.assertEqual(audio.sample_rate, 48000)
            self.assertEqual(audio.pcm.dtype, np.int16)
            self.assertTrue(np.array_equal(audio.pcm, pcm))
            with wave.open(str(p), "rb") as wf:
                self.assertEqual(wf.getnchannels(), 1)
                self.assertEqual(wf.getsampwidth(), 2)

    def test_reject_unsupported_formats(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            # 8-bit / 22050 Hz
            p8 = td / "8bit.wav"
            with wave.open(str(p8), "wb") as wf:
                wf.setnchannels(1); wf.setsampwidth(1); wf.setframerate(44100)
                wf.writeframes(bytes([128, 130, 126]))
            with self.assertRaises(WavFormatError):
                read_wav(p8)
            # 立体声
            ps = td / "stereo.wav"
            with wave.open(str(ps), "wb") as wf:
                wf.setnchannels(2); wf.setsampwidth(2); wf.setframerate(44100)
                wf.writeframes(np.zeros(8, dtype="<i2").tobytes())
            with self.assertRaises(WavFormatError):
                read_wav(ps)
            # 22050 Hz
            pr = td / "rate.wav"
            write_wav(pr, np.zeros(100, dtype="<i2"), 22050)
            with self.assertRaises(WavFormatError):
                read_wav(pr)

    def test_float_to_int16_hard_clip(self):
        pcm = float_to_int16(np.array([0.0, 2.0, -2.0]))
        self.assertEqual(int(pcm[0]), 0)
        self.assertEqual(int(pcm[1]), 32767)
        # 本工具按对称满量程 ±32767 映射，超出部分硬削波
        self.assertEqual(int(pcm[2]), -32767)
        self.assertTrue(np.all(np.abs(pcm) <= 32767))


class TestSampleGenerator(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.out = Path(cls.tmp.name) / "samples"
        cls.manifest = generate_samples(cls.out)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_files_and_manifest(self):
        for spec in TAKE_SPECS:
            self.assertTrue((self.out / f"{spec.stem}.wav").is_file())
            self.assertTrue((self.out / f"{spec.stem}.truth.csv").is_file())
            truth = _read_csv(self.out / f"{spec.stem}.truth.csv")
            self.assertTrue(any(t["kind"] == "snare_weak" for t in truth))
        for sr in (44100, 48000):
            for tag in ("a", "b", "c"):
                self.assertTrue((self.out / "refs" / f"snare_ref_{sr}_{tag}.wav").is_file())
            self.assertTrue((self.out / "refs" / f"hat_ref_{sr}.wav").is_file())
        self.assertTrue((self.out / "SAMPLE_MANIFEST.json").is_file())

    def test_required_scenarios_present(self):
        # B 轨含相隔很近的强弱两击（< 0.16s）
        b_truth = _read_csv(self.out / "takeB_closepair_48k.truth.csv")
        strong = [float(t["time_s"]) for t in b_truth if t["kind"] == "snare_strong"]
        weak = [float(t["time_s"]) for t in b_truth if t["kind"] == "snare_weak"]
        self.assertTrue(any(0.05 < abs(w - s) < 0.16 for w in weak for s in strong))
        # C 轨存在力度 >1 的强镲（写盘后接近/硬削波）且镲整体比军鼓响
        c_audio = read_wav(self.out / "takeC_loudhat_44k.wav")
        c_truth = _read_csv(self.out / "takeC_loudhat_44k.truth.csv")
        hot = [t for t in c_truth if t["kind"] == "hat" and float(t["velocity"]) >= 1.0]
        self.assertGreaterEqual(len(hot), 1)
        self.assertGreater(int(np.sum(np.abs(c_audio.pcm) >= 32767)), 0)


class TestEndToEndOnSamples(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.work = Path(cls.tmp.name)
        cls.samples = cls.work / "samples"
        generate_samples(cls.samples)
        cls.runs = {}
        cls.evals = {}
        for spec in TAKE_SPECS:
            sr = spec.sr
            wav = cls.samples / f"{spec.stem}.wav"
            pos = [cls.samples / "refs" / f"snare_ref_{sr}_{t}.wav" for t in ("a", "b", "c")]
            neg = [cls.samples / "refs" / f"hat_ref_{sr}.wav"]
            params = DetectParams(threshold=spec.threshold, min_gap=spec.min_gap,
                                   start=spec.start, end=spec.end)
            result = analyze(wav, [str(p) for p in pos], [str(n) for n in neg], params)
            run_dir = cls.work / "runs" / spec.stem
            outputs = write_run(run_dir, result,
                                compare_thresholds=(spec.compare_low, spec.compare_high),
                                write_html=True)
            ev = evaluate(outputs.hits_csv, cls.samples / f"{spec.stem}.truth.csv",
                          tolerance_ms=40.0)
            qr = query_manifest(outputs.manifest, window=(spec.start, spec.end))
            cls.runs[spec.stem] = {"result": result, "outputs": outputs,
                                   "dir": run_dir}
            cls.evals[spec.stem] = ev
            cls.query_aligned = getattr(cls, "query_aligned", {})
            cls.query_aligned[spec.stem] = qr.aligned

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_a_ghost_hits_all_recalled(self):
        ev = self.evals["takeA_ghost_44k"]
        self.assertGreaterEqual(ev.recall, 0.95, msg=str(ev.to_dict()))
        self.assertEqual(ev.hat_leak_hits, 0)

    def test_b_close_strong_weak_pairs_both_reported(self):
        ev = self.evals["takeB_closepair_48k"]
        self.assertGreaterEqual(ev.recall, 0.95, msg=str(ev.to_dict()))
        hits = _read_csv(self.runs["takeB_closepair_48k"]["outputs"].hits_csv)
        times = sorted(float(h["onset_time_s"]) for h in hits)
        # 第 4 组近距对：强 8.20 / 弱 8.28（允许 60ms 定位误差）
        near_strong = [t for t in times if abs(t - 8.20) < 0.06]
        near_weak = [t for t in times if abs(t - 8.28) < 0.06]
        self.assertTrue(near_strong, f"缺少 8.20 强击: {times}")
        self.assertTrue(near_weak, f"缺少 8.28 弱击: {times}")
        self.assertLess(abs(near_weak[0] - near_strong[0]), 0.2)
        # 近距片段范围必须各自保留并注明重叠
        overlap_rows = [h for h in hits if h["overlap_with"]]
        self.assertGreaterEqual(len(overlap_rows), 2)
        self.assertTrue(any("H00" in h["overlap_detail"] and "samples" in h["overlap_detail"]
                             for h in overlap_rows))
        # 每个被引用的重叠片段文件都存在
        for h in hits:
            if h["overlap_with"]:
                self.assertTrue((self.runs["takeB_closepair_48k"]["dir"] /
                                  h["clip_file"]).is_file())

    def test_c_louder_hats_rejected_and_clip_tagged(self):
        ev = self.evals["takeC_loudhat_44k"]
        self.assertEqual(ev.matched_snare, ev.snare_truth, msg=str(ev.to_dict()))
        self.assertEqual(ev.hat_leak_hits, 0)
        cand = _read_csv(self.runs["takeC_loudhat_44k"]["outputs"].candidates_csv)
        # 强削波镲候选保留在 candidates.csv 并带 review_clip 标签供人工回听
        clip_tagged = [c for c in cand if "review_clip" in c["tags"]]
        self.assertGreaterEqual(len(clip_tagged), 1)
        # 被接受的军鼓点不应包含镲真值附近的额外打点
        self.assertEqual(ev.extra_hits, 0)

    def test_csv_boundaries_match_clip_wavs(self):
        for stem, bundle in self.runs.items():
            run_dir = bundle["dir"]
            hits = _read_csv(bundle["outputs"].hits_csv)
            self.assertTrue(hits)
            for h in hits:
                clip_path = run_dir / h["clip_file"]
                self.assertTrue(clip_path.is_file(), msg=f"{stem} {h['clip_file']}")
                with wave.open(str(clip_path), "rb") as wf:
                    self.assertEqual(wf.getframerate(),
                                     bundle["result"].audio.sample_rate)
                    self.assertEqual(wf.getnchannels(), 1)
                    self.assertEqual(wf.getsampwidth(), 2)
                    self.assertEqual(wf.getnframes(),
                                     int(h["clip_end_sample"]) - int(h["clip_start_sample"]))
                # 起点落在导出范围内；文件名含绝对起始采样号
                self.assertGreaterEqual(int(h["onset_sample"]), int(h["clip_start_sample"]))
                self.assertLessEqual(int(h["onset_sample"]), int(h["clip_end_sample"]))
                self.assertIn(f"_{int(h['onset_sample']):08d}.wav", h["clip_file"])

    def test_threshold_compare_shows_filtered(self):
        for stem, bundle in self.runs.items():
            cmp_path = bundle["outputs"].compare_csv
            self.assertIsNotNone(cmp_path)
            rows = _read_csv(cmp_path)
            cols = rows[0].keys()
            self.assertIn("filtered_when_raising", cols)
            total_filtered = sum(int(r["filtered_when_raising"]) for r in rows)
            # 演示对照区间对 A/B/C 都应能体现“抬阈值过滤候选”
            self.assertGreaterEqual(total_filtered, 1, msg=stem)

    def test_query_windows_map_to_full_timeline_and_align(self):
        for stem, bundle in self.runs.items():
            self.assertTrue(self.query_aligned[stem], msg=stem)
            qr = query_manifest(bundle["outputs"].manifest,
                                window_samples=(0, bundle["result"].audio.n_samples))
            self.assertTrue(qr.aligned)
            self.assertEqual(qr.window_samples[0], 0)
            self.assertEqual(qr.window_samples[1], bundle["result"].audio.n_samples)
            # 全片查询应覆盖全部接受打点
            self.assertEqual(len(qr.rows), len(bundle["result"].accepted))

    def test_manifest_json_schema(self):
        manifest = json.loads(self.runs["takeA_ghost_44k"]["outputs"].manifest.read_text("utf-8"))
        self.assertEqual(manifest["source"]["sample_rate"], 44100)
        self.assertEqual(manifest["source"]["channels"], 1)
        self.assertEqual(manifest["source"]["sample_width_bits"], 16)
        self.assertIn("params", manifest)
        self.assertIn("clips", manifest)
        self.assertIn("overlaps", manifest)
        self.assertEqual(manifest["summary"]["clips_exported"],
                         len(self.runs["takeA_ghost_44k"]["result"].accepted))

    def test_html_audio_src_paths_resolve(self):
        # 单轨 report.html 内嵌数据里的音频地址必须指向真实存在的 clip 文件
        for stem, bundle in self.runs.items():
            html = bundle["outputs"].report_html.read_text(encoding="utf-8")
            line = next((ln for ln in html.splitlines()
                         if ln.startswith("const REPORT = ")), None)
            self.assertIsNotNone(line, msg=stem)
            payload = line[len("const REPORT = "):].strip().rstrip(";")
            data = json.loads(payload)
            self.assertEqual(len(data["views"]), 1)
            view = data["views"][0]
            run_dir = bundle["dir"]
            checked = 0
            for c in view["candidates"]:
                if c.get("clip_file"):
                    src = run_dir / view.get("clip_prefix", "") / c["clip_file"]
                    self.assertTrue(src.is_file(), msg=f"{stem}: {src}")
                    checked += 1
            self.assertGreater(checked, 0, msg=stem)


class TestSimilarReferencesWarning(unittest.TestCase):
    def test_identical_pos_neg_refs_triggers_review_tag(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            samples = td / "samples"
            generate_samples(samples)
            wav = samples / "takeC_loudhat_44k.wav"
            hat_ref = samples / "refs" / "hat_ref_44100.wav"
            audio = read_wav(wav)
            params = DetectParams(threshold=0.0, start=0.6, end=11.0)
            # 把同一枚参考同时当作正参考与负参考 -> 两种参考完全相像
            pos, neg = load_refs_for_detect(audio, [str(hat_ref)], [str(hat_ref)], params)
            result = run_detection(audio, pos, neg, params)
            self.assertIn("refs_pos_neg_similar", result.reference_tags)
            self.assertTrue(any("review_refs_similar" in c.tags for c in result.candidates))


if __name__ == "__main__":
    unittest.main(verbosity=2)
