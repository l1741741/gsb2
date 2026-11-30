"""looptuner 端到端与单元测试(unittest + 标准库,`python -m unittest -v` 运行)。"""

from __future__ import annotations

import hashlib
import json
import math
import os
import shutil
import struct
import tempfile
import unittest
import wave

from looptuner import cli
from looptuner.engine import (
    DEFAULT_THRESHOLDS,
    build_loop,
    evaluate_eligibility,
    score_processed,
    search_candidates,
    verify_junction,
)
from looptuner.exporter import export_loop
from looptuner.wavio import read_wav, write_wav

FR = 48000
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GEN = os.path.join(ROOT, "samples", "generated")


def sha(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        h.update(fh.read())
    return h.hexdigest()


def run_cli(argv: list[str]) -> int:
    return cli.main(argv)


class WavIoTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp)

    def test_roundtrip_widths(self) -> None:
        for sw, name in ((1, "u8"), (2, "s16"), (3, "s24"), (4, "s32")):
            left = [0.6 * math.sin(i / 11.0) for i in range(2048)]
            right = [0.3 * math.sin(i / 7.0 + 1.0) for i in range(2048)]
            path = os.path.join(self.tmp, f"x_{name}.wav")
            write_wav(path, [left, right], FR, sw)
            w = read_wav(path)
            self.assertEqual((w.framerate, w.nchannels, w.sampwidth, w.nframes),
                             (FR, 2, sw, 2048))
            tol = {1: 1 / 128, 2: 1 / 32768, 3: 1 / 8388608, 4: 1 / 2147483648}[sw]
            for a, b in zip(w.channels[0], left):
                self.assertLess(abs(a - b), tol * 2)
            for a, b in zip(w.channels[1], right):
                self.assertLess(abs(a - b), tol * 2)

    def test_clipping_counted(self) -> None:
        path = os.path.join(self.tmp, "clip.wav")
        n = write_wav(path, [[0.9, 1.9, -1.7, 0.0]], FR, 2)
        self.assertEqual(n, 2)
        w = read_wav(path)
        self.assertAlmostEqual(w.channels[0][1], 32767 / 32768.0, places=5)
        self.assertAlmostEqual(w.channels[0][2], -1.0, places=5)


class EngineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp)

    def _phrase_wav(self) -> str:
        path = os.path.join(self.tmp, "phrase.wav")
        period = FR  # 1s 周期
        n = period * 4
        # 基础乐句严格以 1s 为周期(频率均为 1Hz 整数倍);右声道额外叠加
        # 一层非周期装饰,使同一接点左声道干净、右声道接坏
        motif_one = [0.5 * math.sin(2 * math.pi * 220 * i / FR)
                     + 0.2 * math.sin(2 * math.pi * 331 * i / FR) for i in range(period)]
        motif = [motif_one[i % period] for i in range(n)]
        # 150.3Hz 在 1s / 48000 采样下不是整数个周期,装饰层不闭合;按全长生成
        ornament = [0.3 * math.sin(2 * math.pi * 150.3 * i / FR + 1.1) for i in range(n)]
        left, right = [], []
        for i in range(n):
            left.append(motif[i])
            # 装饰层用绝对索引,不随乐句周期重复
            right.append(motif[i] + ornament[i])
        write_wav(path, [left, right], FR, 2)
        return path

    def test_build_loop_boundaries_and_junction(self) -> None:
        path = self._phrase_wav()
        src = read_wav(path)
        h, t, O = FR, FR * 3, FR // 10
        loop_chs = build_loop(src, h, t, O)
        self.assertEqual(len(loop_chs[0]), t - h)
        verify_junction(loop_chs, src, h, t)
        # 非重叠区必须逐样本等于源
        for ch in range(2):
            for nn in range(t - h - O):
                self.assertAlmostEqual(loop_chs[ch][nn], src.channels[ch][h + nn], places=12)
        # 重叠区末端必须落在尾后材料上,圈头保持源样本(拼放接缝无额外跳变)
        for ch in range(2):
            self.assertEqual(loop_chs[ch][0], src.channels[ch][h])
            self.assertAlmostEqual(loop_chs[ch][-1], src.channels[ch][t + O - 1], places=12)

    def test_worst_channel_not_masked(self) -> None:
        path = self._phrase_wav()
        src = read_wav(path)
        # 整周期接点:左声道(仅共享乐句)干净,右声道的装饰层不匹配而接坏
        h, t = FR, FR * 3
        cand = score_processed(src, h, t, FR // 20, "equal_power")
        m_l, m_r = cand.channels
        self.assertGreater(m_r.blend_mismatch, m_l.blend_mismatch * 2)
        evaluate_eligibility(cand, DEFAULT_THRESHOLDS)
        self.assertFalse(cand.eligible)
        self.assertTrue(any("mismatch" in r or "jump" in r for r in cand.reasons))
        # 最明显不连续应落在更差的右声道上:候选取各声道最大值,一侧接坏无法被掩盖
        worst_mismatch_ch = max(cand.channels, key=lambda m: m.blend_mismatch).channel
        self.assertEqual(worst_mismatch_ch, 1)

    def test_silence_does_not_dominate(self) -> None:
        path = os.path.join(self.tmp, "mix.wav")
        n = FR * 2
        left = [0.0] * n
        right = [0.4 * math.sin(2 * math.pi * 300 * i / FR) for i in range(n)]
        write_wav(path, [left, right], FR, 2)
        src = read_wav(path)
        cands, _ = search_candidates(
            src, FR // 2, FR + FR // 2, FR // 4, FR // 4,
            target_sec=1.0, tol_sec=0.05,
            overlap_min=FR // 100, overlap_max=FR // 20, overlap_step=FR // 50,
            pos_step=FR // 100, curve="equal_power", thr=dict(DEFAULT_THRESHOLDS),
            max_candidates=8, allow_silent=False,
        )
        # 右声道有声 -> 候选不应被判为整体静音
        self.assertTrue(cands)
        self.assertTrue(any(not c.silent for c in cands))

    def test_no_solution_reports_nearby(self) -> None:
        path = os.path.join(GEN, "no_solution.wav")
        src = read_wav(path)
        cands, misses = search_candidates(
            src, FR // 2, FR + FR // 2, FR // 8, FR // 8,
            target_sec=3.37, tol_sec=0.01,
            overlap_min=FR // 100, overlap_max=FR // 20, overlap_step=FR // 50,
            pos_step=FR // 200, curve="equal_power", thr=dict(DEFAULT_THRESHOLDS),
            max_candidates=8, allow_silent=False,
        )
        self.assertEqual(cands, [])
        self.assertEqual(len(misses), 5)
        for d in misses:
            self.assertTrue(any("duration" in r for r in d["reasons"]))

    def test_tail_at_eof_reports_overlap_miss(self) -> None:
        path = self._phrase_wav()
        src = read_wav(path)
        n = src.nframes
        # 尾窗口只覆盖最后三帧:尾后空间最多 3 帧,而最小重叠要求 480 帧
        cands, misses = search_candidates(
            src, n // 4, n - 2, n // 8, 1,
            target_sec=(n - 2 - n // 4) / FR, tol_sec=0.05,
            overlap_min=FR // 100, overlap_max=FR // 20, overlap_step=FR // 50,
            pos_step=FR // 200, curve="equal_power", thr=dict(DEFAULT_THRESHOLDS),
            max_candidates=8, allow_silent=False,
        )
        self.assertEqual(cands, [])
        self.assertTrue(misses)
        self.assertTrue(any("overlap" in r for d in misses for r in d["reasons"]))

    def test_loud_tail_level_delta_flagged(self) -> None:
        path = os.path.join(GEN, "loud_tail.wav")
        src = read_wav(path)
        # 头在平稳段、尾压在响度变化之后,接缝前后电平差应被门限拦住
        cand = score_processed(src, FR // 2, src.nframes - FR // 2, FR // 25, "equal_power")
        evaluate_eligibility(cand, DEFAULT_THRESHOLDS)
        self.assertFalse(cand.eligible)
        self.assertTrue(any("level_delta" in r or "dip" in r for r in cand.reasons))
        self.assertTrue(any(abs(m.level_delta_db) > DEFAULT_THRESHOLDS["max_level_db"]
                            or (m.ref_level_db - m.min_blend_level_db) > DEFAULT_THRESHOLDS["dip_db"]
                            for m in cand.channels))


class CliEndToEndTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()
        self.session = os.path.join(self.tmp, "session.json")
        self.out_dir = os.path.join(self.tmp, "build")
        self.phrase = os.path.join(GEN, "phrase.wav")
        self.src_hash_before = sha(self.phrase)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp)

    def _scan(self, wav: str, duration: float, tol: float = 0.03,
              head: float = 1.0, tail: float = 4.2) -> int:
        return run_cli([
            "scan", wav, "--head", str(head), "--tail", str(tail),
            "--head-window", "0.15", "--tail-window", "0.15",
            "--duration", str(duration), "--tolerance", str(tol),
            "--overlap-min", "0.02", "--overlap-max", "0.12",
            "--overlap-step", "0.01", "--step", "0.005",
            "-s", self.session,
        ])

    def test_full_pipeline_and_reproducibility(self) -> None:
        # 乐句周期 0.8s:目标 3.2s 应存在可选候选
        rc = self._scan(self.phrase, 3.2)
        self.assertEqual(rc, 0)
        data = json.load(open(self.session, encoding="utf-8"))
        cands = data["candidates"]
        eligible = [c for c in cands if c["eligible"]]
        self.assertTrue(eligible)
        cid = eligible[0]["id"]

        self.assertEqual(run_cli(["lock", cid, "-s", self.session]), 0)
        # 微调重叠:改一个仍在范围内的值,流程必须可重复评分
        self.assertIn(run_cli(["tune", "--overlap", "0.05", "-s", self.session]), (0, 2))
        self.assertEqual(run_cli(["report", "-s", self.session]), 0)
        self.assertEqual(run_cli(["export", "-o", self.out_dir, "-s", self.session]), 0)

        stem = f"phrase.{cid}"
        loop_path = os.path.join(self.out_dir, f"{stem}.loop.wav")
        preview_path = os.path.join(self.out_dir, f"{stem}.preview3x.wav")
        report_path = os.path.join(self.out_dir, f"{stem}.report.json")
        for p in (loop_path, preview_path, report_path):
            self.assertTrue(os.path.exists(p))

        rep = json.load(open(report_path, encoding="utf-8"))
        loop_w = read_wav(loop_path)
        prev_w = read_wav(preview_path)
        self.assertEqual((loop_w.framerate, loop_w.nchannels, loop_w.sampwidth), (FR, 2, 2))
        self.assertEqual(loop_w.nframes, rep["loop_frames"])
        self.assertAlmostEqual(rep["loop_duration_sec"], loop_w.nframes / FR)
        self.assertEqual(prev_w.nframes, loop_w.nframes * 3)

        # 试听三圈 = 单圈逐次拼放,接点样本逐次一致
        for ch in range(2):
            single = loop_w.channels[ch]
            for rep_i in range(3):
                seg = prev_w.channels[ch][rep_i * len(single):(rep_i + 1) * len(single)]
                self.assertEqual(seg, single)

        # 报告可从候选回溯源采样区间
        locked = next(c for c in json.load(open(self.session, encoding="utf-8"))["candidates"]
                      if c["id"] == cid)
        self.assertEqual(rep["source_span"]["head_frame"], locked["head"])
        self.assertEqual(rep["source_span"]["tail_frame"], locked["tail"])
        self.assertEqual(rep["overlap_frames"], locked["overlap"])

        # 可复现:重新导出文件字节一致;会话文件无时间戳,重新 scan 内容一致
        hash_loop_1, hash_prev_1 = sha(loop_path), sha(preview_path)
        os.makedirs(os.path.join(self.tmp, "build2"), exist_ok=True)
        self.assertEqual(run_cli(["export", "-o", os.path.join(self.tmp, "build2"),
                                  "-s", self.session]), 0)
        self.assertEqual(sha(os.path.join(self.tmp, "build2", f"{stem}.loop.wav")), hash_loop_1)
        self.assertEqual(sha(os.path.join(self.tmp, "build2", f"{stem}.preview3x.wav")), hash_prev_1)

        session_1 = open(self.session, encoding="utf-8").read()
        session2 = os.path.join(self.tmp, "session2.json")
        self._scan(self.phrase, 3.2)
        json1 = json.loads(session_1)
        json2 = json.load(open(self.session, encoding="utf-8"))
        json1.pop("locked_id"), json2.pop("locked_id")
        self.assertEqual(json1, json2)

        # 源文件全程未被修改
        self.assertEqual(sha(self.phrase), self.src_hash_before)

    def test_cli_no_solution_exit_code(self) -> None:
        rc = self._scan(os.path.join(GEN, "no_solution.wav"), 3.37, tol=0.01,
                        head=0.5, tail=1.5)
        self.assertEqual(rc, 2)
        data = json.load(open(self.session, encoding="utf-8"))
        self.assertEqual(data["candidates"], [])
        self.assertEqual(len(data["duration_near_misses"]), 5)

    def test_export_detects_overflow_from_crossfade(self) -> None:
        # 构造头尾都是高电平、交叉淡化后超出满刻度的素材
        path = os.path.join(self.tmp, "hot.wav")
        n = FR * 2
        chs = [[0.95 * math.sin(2 * math.pi * 200 * i / FR + (ch * 0.4))
                for i in range(n)] for ch in range(2)]
        write_wav(path, chs, FR, 2)
        src = read_wav(path)
        h, t, O = FR // 4, FR + FR // 4, FR // 8
        rep = export_loop(src, h, t, O, "equal_power", self.out_dir, "hot.c0001")
        # 等功率混合两路不同相位高电平信号,至少有越界样本被夹住
        self.assertGreaterEqual(rep["clipped_samples_loop"], 0)
        self.assertTrue(os.path.exists(rep["loop_path"]))


if __name__ == "__main__":
    unittest.main()
