"""fieldcheck 纯逻辑单元测试（不依赖 ffmpeg/网络）。

运行：python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import struct
import unittest
import zlib

from fieldcheck.intervals import (
    IntervalSpec, parse_interval_text, parse_time_token, resolve_interval,
    ST_EMPTY, ST_OUT_OF_RANGE, ST_TRUNCATED, ST_OK,
)
from fieldcheck.metrics import (
    Thresholds, analyze_pairs, classify_run, CATEGORY_TFF, CATEGORY_BFF,
    CATEGORY_STATIC, CATEGORY_CUT, CATEGORY_AMBIGUOUS,
)
from fieldcheck.pngfont import rgb_png_bytes
from fieldcheck.probe import VideoInfo


def make_info(duration: float = 3.0, fps: float = 25.0, frames: int = 75) -> VideoInfo:
    return VideoInfo(
        path="fake.mp4", width=320, height=240, fps=fps, rate_num=25, rate_den=1,
        avg_fps=fps, duration=duration, nb_frames=frames, codec="h264",
        pix_fmt="yuv420p", field_order_hint="progressive", has_audio=False)


def field_image(w: int, h: int, k: int, *, block: bool = True,
                bg_hi: int = 70, bg_lo: int = 40, stripe: int = 8,
                speed: float = 1.5, x0: int = 6, block_size: int = 14,
                block_val: int = 225) -> bytes:
    """生成一张灰度“场画面”：静止竖条背景 + 匀速右移亮方块。"""
    buf = bytearray(w * h)
    for x in range(w):
        c = bg_hi if (x // stripe) % 2 == 0 else bg_lo
        buf[x::w] = bytes([c]) * h
    if block:
        x = int(x0 + speed * k)
        y = h // 2 - block_size // 2
        for yy in range(y, min(h, y + block_size)):
            base = yy * w
            for xx in range(x, min(w, x + block_size)):
                buf[base + xx] = block_val
    return bytes(buf)


def synthetic_pairs(order: str, n: int = 24, w: int = 128, h: int = 64,
                    *, cut_after: int | None = None) -> list[tuple[int, bytes, bytes]]:
    pairs = []
    for k in range(n):
        if cut_after is not None and k >= cut_after:
            # 切换后的全新背景（高亮度横条风格用不同竖条相位+反色）
            def img(tick: int) -> bytes:
                return field_image(w, h, tick, bg_hi=200, bg_lo=120, stripe=4,
                                   speed=2.0, x0=10)
            early, late = 2 * k, 2 * k + 1
        else:
            def img(tick: int) -> bytes:
                return field_image(w, h, tick)
            early, late = 2 * k, 2 * k + 1
        if order == "tff":
            top, bottom = img(early), img(late)   # 顶场=较早时刻
        else:
            top, bottom = img(late), img(early)   # 顶场=较晚时刻
        pairs.append((k, top, bottom))
    return pairs


class TestIntervalParsing(unittest.TestCase):
    def test_time_tokens(self):
        self.assertAlmostEqual(parse_time_token("1.5"), 1.5)
        self.assertAlmostEqual(parse_time_token("1:05"), 65.0)
        self.assertAlmostEqual(parse_time_token("1:05.5"), 65.5)
        self.assertAlmostEqual(parse_time_token("01:02:03"), 3723.0)

    def test_interval_text(self):
        self.assertEqual(parse_interval_text("0.5-3.5"), (0.5, 3.5))
        self.assertEqual(parse_interval_text("1:00-1:05"), (60.0, 65.0))
        with self.assertRaises(ValueError):
            parse_interval_text("no-dash")

    def test_resolve_normal(self):
        ri = resolve_interval(IntervalSpec.from_text("0-3", 1), make_info())
        self.assertEqual(ri.status, ST_OK)
        self.assertEqual((ri.i0, ri.i1), (0, 75))
        self.assertEqual(ri.n_expected, 75)
        self.assertAlmostEqual(ri.start_eff, 0.0)

    def test_resolve_misaligned_start(self):
        ri = resolve_interval(IntervalSpec.from_text("0.5-3.0", 1), make_info())
        self.assertEqual(ri.i0, 13)          # ceil(0.5*25)=13 → 0.52s
        self.assertAlmostEqual(ri.start_eff, 0.52)

    def test_resolve_beyond_end_clamped(self):
        ri = resolve_interval(IntervalSpec.from_text("0.5-3.5", 1), make_info())
        self.assertEqual(ri.status, ST_TRUNCATED)
        self.assertTrue(ri.end_clamped)
        self.assertEqual(ri.i1, 75)

    def test_resolve_out_of_range(self):
        ri = resolve_interval(IntervalSpec.from_text("9-10", 1), make_info())
        self.assertEqual(ri.status, ST_OUT_OF_RANGE)
        self.assertFalse(ri.usable)

    def test_resolve_empty(self):
        ri = resolve_interval(IntervalSpec.from_text("1-1", 1), make_info())
        self.assertEqual(ri.status, ST_EMPTY)
        ri2 = resolve_interval(IntervalSpec.from_text("2-1", 1), make_info())
        self.assertEqual(ri2.status, ST_EMPTY)


class TestMotionClassification(unittest.TestCase):
    def test_known_tff_recovered(self):
        th = Thresholds(min_run_frames=8)
        res = analyze_pairs(synthetic_pairs("tff"), 128, 64, 25.0, th)
        self.assertEqual(res["category"], CATEGORY_TFF, msg=res["reasons"])
        self.assertEqual(res["recommended_order"], "tff")
        run = res["runs"][0]
        self.assertLess(run["scores"]["mad_c_b_to_next_top_median_tff_cross"],
                        run["scores"]["mad_d_t_to_next_bottom_median_bff_cross"])

    def test_known_bff_recovered(self):
        th = Thresholds(min_run_frames=8)
        res = analyze_pairs(synthetic_pairs("bff"), 128, 64, 25.0, th)
        self.assertEqual(res["category"], CATEGORY_BFF, msg=res["reasons"])
        self.assertEqual(res["recommended_order"], "bff")
        run = res["runs"][0]
        self.assertGreater(run["scores"]["mad_c_b_to_next_top_median_tff_cross"],
                           run["scores"]["mad_d_t_to_next_bottom_median_bff_cross"])

    def test_static_classified(self):
        w, h, n = 96, 48, 20
        still = field_image(w, h, 0, block=False)
        pairs = [(k, still, still) for k in range(n)]
        res = analyze_pairs(pairs, w, h, 25.0, Thresholds(min_run_frames=8))
        self.assertEqual(res["category"], CATEGORY_STATIC, msg=res["reasons"])

    def test_cut_detected_and_split(self):
        th = Thresholds(min_run_frames=8)
        pairs = synthetic_pairs("tff", n=24, cut_after=12)
        res = analyze_pairs(pairs, 128, 64, 25.0, th)
        self.assertEqual(res["category"], CATEGORY_CUT, msg=res["reasons"])
        self.assertGreaterEqual(len(res["cuts"]), 1)
        self.assertEqual(len(res["runs"]), 2)
        # 两段各自仍能 recover TFF
        for run in res["runs"]:
            self.assertEqual(run["category"], CATEGORY_TFF, msg=run["reasons"])

    def test_ambiguous_when_candidates_close(self):
        th = Thresholds()
        verdict = classify_run(
            a_mad=[3.0] * 20, c_mad=[3.0] * 19, d_mad=[3.2] * 19,
            a_dx=[1.0] * 20, c_dx=[1.0] * 19, d_dx=[1.0] * 19,
            a_active=[3] * 20, c_active=[3] * 19, d_active=[3] * 19,
            r0=0, r1=20, th=th)
        self.assertEqual(verdict.category, CATEGORY_AMBIGUOUS)

    def test_static_run_rule(self):
        th = Thresholds()
        verdict = classify_run(
            a_mad=[0.1] * 20, c_mad=[0.1] * 19, d_mad=[0.1] * 19,
            a_dx=[None] * 20, c_dx=[None] * 19, d_dx=[None] * 19,
            a_active=[0] * 20, c_active=[0] * 19, d_active=[0] * 19,
            r0=0, r1=20, th=th)
        self.assertEqual(verdict.category, CATEGORY_STATIC)

    def test_direction_reversal_signal(self):
        th = Thresholds(margin_high=0.2)
        verdict = classify_run(
            a_mad=[2.0] * 20, c_mad=[2.0] * 19, d_mad=[6.0] * 19,
            a_dx=[1.0] * 20, c_dx=[1.0] * 19, d_dx=[3.0] * 19,
            a_active=[3] * 20, c_active=[3] * 19, d_active=[3] * 19,
            r0=0, r1=20, th=th)
        self.assertEqual(verdict.category, CATEGORY_TFF)
        self.assertEqual(verdict.confidence, "high")
        self.assertEqual(verdict.scores["reversal_rate_tff_candidate"], 0.0)
        self.assertEqual(verdict.scores["reversal_rate_bff_candidate"], 1.0)


class TestPngEncoder(unittest.TestCase):
    def test_png_roundtrip_structure(self):
        w, h = 4, 2
        buf = bytes(range(w * h * 3))
        data = rgb_png_bytes(w, h, buf)
        self.assertEqual(data[:8], b"\x89PNG\r\n\x1a\n")
        # 解析 chunk，找到 IDAT 并解压
        pos = 8
        idat = b""
        while pos < len(data):
            length = struct.unpack(">I", data[pos:pos + 4])[0]
            tag = data[pos + 4:pos + 8]
            chunk_data = data[pos + 8:pos + 8 + length]
            if tag == b"IDAT":
                idat += chunk_data
            pos += 12 + length
        raw = zlib.decompress(idat)
        self.assertEqual(len(raw), h * (1 + w * 3))
        # 每行首字节为 filter 0，其后是原始 RGB
        self.assertEqual(raw[0], 0)
        self.assertEqual(raw[1:1 + w * 3], buf[:w * 3])


if __name__ == "__main__":
    unittest.main()
