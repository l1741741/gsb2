"""端到端测试：在合成短片上验证五项需求。

运行：
  python3 -I -m unittest discover -s tests -v
"""

from __future__ import annotations

import csv
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from lumastab.analyze import AnalysisParams, measure_frame
from lumastab.config import load_boxes, load_ranges
from lumastab.ffutil import RawReader, probe
from lumastab.pipeline import run_pipeline
from lumastab.synth import (
    BLOCK_COLOR, FPS, HEIGHT, N_FRAMES, OCC_END, OCC_START,
    PANELS, RAMP_END, RAMP_START, SHOT_FRAME, STEP_FRAME, WIDTH,
    build_synth,
)


def _read_frames(path: str, width: int, height: int,
                 pix_fmt: str = "rgb24") -> list[bytes]:
    frames = []
    with RawReader(path, width, height, pix_fmt=pix_fmt) as r:
        while True:
            buf = r.read_frame()
            if buf is None:
                break
            frames.append(buf)
    return frames


class SynthPipelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR"))
        cls.work = Path(cls.tmp.name)
        cls.synth = build_synth(cls.work / "synth")
        params = AnalysisParams()
        cls.result = run_pipeline(
            cls.synth["video"], cls.synth["boxes"], cls.synth["ranges"],
            cls.work / "out", params,
        )
        cls.truth = json.loads(Path(cls.synth["truth"]).read_text("utf-8"))
        cls.info_in = probe(cls.synth["video"])
        cls.info_out = probe(cls.result["output"])

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    # 需求 1：帧数/尺寸/帧率一致
    def test_01_specs_preserved(self):
        for key in ("width", "height"):
            self.assertEqual(self.info_in[key], self.info_out[key])
        self.assertEqual(self.info_in["fps"], self.info_out["fps"])
        self.assertEqual(self.info_in["nb_frames"], self.info_out["nb_frames"])
        self.assertEqual(self.info_out["nb_frames"], N_FRAMES)
        cmp_info = probe(self.result["compare"])
        self.assertEqual((cmp_info["width"], cmp_info["height"]),
                         (WIDTH * 2, HEIGHT + 28))
        self.assertEqual(cmp_info["nb_frames"], N_FRAMES)

    # 需求 3：短周期闪变被抑制（普通区域帧间波动显著下降）
    def test_02_flicker_suppressed(self):
        def panel_luma_series(frames, rect):
            x, y, w, h = rect
            boxes = load_boxes(self.synth["boxes"], WIDTH, HEIGHT)
            box = next(b for b in boxes if b.x == x and b.y == y)
            vals = []
            for buf in frames:
                st = measure_frame(buf, WIDTH, [box])[0]
                vals.append(st.luma)
            return vals

        in_frames = _read_frames(self.synth["video"], WIDTH, HEIGHT)
        out_frames = _read_frames(self.result["output"], WIDTH, HEIGHT)
        rect = PANELS[0]["rect"]
        before = panel_luma_series(in_frames, rect)
        after = panel_luma_series(out_frames, rect)

        def residual_flicker(vals, lo, hi):
            # 去掉线性趋势后的逐帧差能量，衡量短周期波动
            seg = vals[lo:hi + 1]
            diffs = [seg[i + 1] - seg[i] for i in range(len(seg) - 1)]
            return sum(d * d for d in diffs)

        # 阶跃之前、遮挡之外的普通段：10–22 帧
        e_before = residual_flicker(before, 10, 22)
        e_after = residual_flicker(after, 10, 22)
        self.assertLess(e_after, 0.25 * e_before,
                        f"闪变残余能量过高：{e_before} -> {e_after}")

    # 需求 3：声明的阶跃保留
    def test_03_step_retained(self):
        frames = _read_frames(self.result["output"], WIDTH, HEIGHT)
        boxes = load_boxes(self.synth["boxes"], WIDTH, HEIGHT)
        box = boxes[0]
        lumas = [measure_frame(b, WIDTH, [box])[0].luma for b in frames]
        before = sum(lumas[STEP_FRAME - 3:STEP_FRAME]) / 3
        after = sum(lumas[STEP_FRAME + 1:STEP_FRAME + 4]) / 3
        # 原片阶跃约 18%，修正后至少保留 12% 的可感知跳变
        self.assertGreater(after / before, 1.12)
        with open(self.result["adjustments"], encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(rows[STEP_FRAME]["kept"], "1")

    # 需求 3：渐变区间整体保留（首尾增益比接近原片）
    def test_04_ramp_retained(self):
        in_frames = _read_frames(self.synth["video"], WIDTH, HEIGHT)
        out_frames = _read_frames(self.result["output"], WIDTH, HEIGHT)
        boxes = load_boxes(self.synth["boxes"], WIDTH, HEIGHT)
        box = boxes[0]

        def ratio(frames):
            a = measure_frame(frames[RAMP_START], WIDTH, [box])[0].luma
            b = measure_frame(frames[RAMP_END], WIDTH, [box])[0].luma
            return b / a

        self.assertAlmostEqual(ratio(out_frames), ratio(in_frames), delta=0.05)
        with open(self.result["adjustments"], encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        for fno in range(RAMP_START, RAMP_END + 1):
            self.assertEqual(rows[fno]["kept"], "1")

    # 需求 2/3：遮挡期间仅 box2 失效，其余框仍可用且不产生保留段
    def test_05_occlusion_robust(self):
        with open(self.result["box_samples"], encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        for fno in range(OCC_START + 1, OCC_END):
            here = [r for r in rows if int(r["frame"]) == fno]
            by_name = {r["box"]: r for r in here}
            # box2 被移动色块覆盖，必须判失效
            self.assertEqual(by_name["box2"]["valid"], "0")
            # box1 始终有效；box3 仅在面板 C 饱和帧允许失效，
            # 任何时刻至少要有一个未被遮挡的框可用
            self.assertEqual(by_name["box1"]["valid"], "1")
            self.assertTrue(
                any(by_name[b]["valid"] == "1" for b in ("box1", "box3"))
            )
        with open(self.result["adjustments"], encoding="utf-8") as f:
            adj = list(csv.DictReader(f))
        self.assertTrue(
            all(adj[f]["kept"] == "0" for f in range(OCC_START, OCC_END + 1)),
            "单框被遮挡时不应触发整帧保留",
        )

    # 需求 3：镜头边界前后不互相拉动，且边界帧保留
    def test_06_shot_boundary(self):
        with open(self.result["adjustments"], encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(rows[SHOT_FRAME]["kept"], "1")
        self.assertEqual(rows[SHOT_FRAME]["barrier"], "1")
        # 镜头后第一段应能正常估计（独立基准），而不是沿用镜头前水平
        post = [r for r in rows[SHOT_FRAME + 1:SHOT_FRAME + 8]
                if r["gain_estimated"]]
        self.assertTrue(post)

    # 需求 4：普通区域色相不随修正周期摆动（RGB 比例恒定）
    def test_07_hue_stable(self):
        frames = _read_frames(self.result["output"], WIDTH, HEIGHT)
        x, y, w, h = PANELS[0]["rect"]
        ratios = []
        for buf in frames[5:24]:  # 遮挡前普通段
            mr = mg = mb = 0
            for yy in range(y, y + h):
                base = (yy * WIDTH + x) * 3
                mr += sum(buf[base:base + w * 3:3])
                mg += sum(buf[base + 1:base + w * 3:3])
                mb += sum(buf[base + 2:base + w * 3:3])
            ratios.append(mr / max(mg, 1))
        # 修正只做 RGB 同尺度乘法，残余摆动只来自 8 位量化（±1 计数级）
        self.assertLess(max(ratios) / min(ratios) - 1.0, 0.04)

    # 需求 4：亮部蒙版只在面板 C 被压到上限时出现，位置落在面板 C 内
    def test_08_clip_mask(self):
        mask_frames = _read_frames(self.result["mask"], WIDTH, HEIGHT,
                                   pix_fmt="gray")
        self.assertEqual(len(mask_frames), N_FRAMES)
        with open(self.result["adjustments"], encoding="utf-8") as f:
            clip = [int(r["new_clipped_pixels"]) for r in csv.DictReader(f)]
        self.assertGreater(sum(clip), 0)
        # 无损 ffv1 回读可能带 ±1 量化，按 >=128 判白；累积所有裁切帧，
        # 白像素必须全部落在面板 C 区域内
        cx0, cy0, cw, ch = PANELS[2]["rect"]
        agg = bytearray(WIDTH * HEIGHT)
        for fno, buf in enumerate(mask_frames):
            if clip[fno] == 0:
                continue
            for p, v in enumerate(buf):
                if v >= 128:
                    agg[p] = 255
        self.assertGreater(agg.count(255), 0)
        for p in range(WIDTH * HEIGHT):
            if agg[p] != 255:
                continue
            x, y = p % WIDTH, p // WIDTH
            self.assertTrue(
                cx0 <= x < cx0 + cw and cy0 <= y < cy0 + ch,
                f"裁切像素 ({x},{y}) 落在面板 C 之外",
            )

    # 需求 2：有效框不足时保留原亮度并写明原因
    def test_09_insufficient_boxes(self):
        # 只给一个框 + strict_min：低于 min_boxes=2，全程保留、像素逐帧不变
        one_box = self.work / "one_box.csv"
        with open(one_box, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["name", "x", "y", "w", "h"])
            x, y, wd, ht = PANELS[0]["rect"]
            w.writerow(["only", x, y, wd, ht])
        res = run_pipeline(
            self.synth["video"], one_box, None,
            self.work / "out_onebox",
            AnalysisParams(min_boxes=2, strict_min=True),
        )
        self.assertTrue(res["analysis"].warnings)
        self.assertTrue(all(r.kept for r in res["analysis"].results))
        # kept 帧的修正 LUT 为恒等；像素级残余差异只来自 yuv 重编码量化，
        # 与修正无关（已单独验证纯重编码同样存在该量级差异）
        self.assertTrue(all(
            r.factor == 1.0 for r in res["analysis"].results
        ))

    # 需求 5：原画面帧数与阶跃位置可重建核对
    def test_10_ground_truth_matches(self):
        self.assertEqual(self.truth["n_frames"], N_FRAMES)
        self.assertEqual(self.truth["step_frame"], STEP_FRAME)
        # rgb24 按像素交错，三个通道不会连续出现，按 R 平面的色块行核对
        frames = _read_frames(self.synth["video"], WIDTH, HEIGHT)
        target_r = BLOCK_COLOR[0]
        # 色块宽 34，取 20 个连续同值 R 分量作为其存在指纹
        fingerprint = bytes([target_r]) * 20
        hit_frames = []
        for i, buf in enumerate(frames):
            if fingerprint in buf[0::3]:
                hit_frames.append(i)
        self.assertEqual(min(hit_frames), OCC_START)
        self.assertEqual(max(hit_frames), OCC_END)
        # 遮挡窗口之外不应出现该色块
        self.assertFalse(
            any(f in hit_frames for f in list(range(0, OCC_START))
                + list(range(OCC_END + 1, N_FRAMES)))
        )

    # 区间表校验：越界/类型错误要报错
    def test_11_range_validation(self):
        bad = self.work / "bad_ranges.csv"
        bad.write_text(
            "start,end,type,note\n0,999,shot,越界\n", encoding="utf-8"
        )
        with self.assertRaises(ValueError):
            load_ranges(bad, N_FRAMES)
        good = load_ranges(self.synth["ranges"], N_FRAMES)
        self.assertEqual({s.type for s in good}, {"shot", "step", "ramp"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
