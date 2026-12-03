"""animframe 单元测试（纯标准库 unittest）。

运行：
    python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from fractions import Fraction
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from animframe import cli, load_source, render_all, render_at  # noqa: E402
from animframe.apngcodec import write_apng  # noqa: E402
from animframe.gifcodec import lzw_decode, lzw_encode, write_gif  # noqa: E402
from animframe.model import Blend, Disposal, RawFrame, Source  # noqa: E402
from animframe.pngcodec import decode_png_bytes, encode_png_rgba  # noqa: E402
from animframe.schedule import build_schedule  # noqa: E402


def make_raw_frame(index, *, x=0, y=0, w=1, h=1, rgba=b"\x00\x00\x00\x00",
                   delay_ms=Fraction(100), disposal=Disposal.LEAVE,
                   blend=Blend.OVER, background_fill=None):
    return RawFrame(
        index=index, x=x, y=y, w=w, h=h, rgba=rgba,
        delay_ms=delay_ms, raw_delay_ms=delay_ms, zero_delay=False,
        disposal=disposal, blend=blend, disposal_code=int(disposal),
        blend_code=int(blend), delay_raw_desc="test",
        background_fill=background_fill,
    )


def make_source(frames, width=4, height=4):
    return Source(path="test", fmt="gif", width=width, height=height, frames=frames)


def px(state, w, x, y):
    i = (y * w + x) * 4
    return tuple(state[i : i + 4])


class TestPngCodec(unittest.TestCase):
    def test_rgba_roundtrip(self):
        w, h = 5, 3
        buf = bytearray(w * h * 4)
        for i in range(w * h):
            buf[4 * i : 4 * i + 4] = bytes((i * 7 % 256, i * 13 % 256, i * 29 % 256, i % 256))
        png = encode_png_rgba(bytes(buf), w, h)
        w2, h2, out = decode_png_bytes(png)
        self.assertEqual((w2, h2), (w, h))
        self.assertEqual(out, bytes(buf))
    # 各种 PNG 滤波/位深/Adam7 的解码由 samples/verify_samples.py 对照 ffmpeg 与
    # 小样资产覆盖；这里保留 RGBA 往返的快速冒烟。

class TestLzw(unittest.TestCase):
    def test_roundtrip_boundaries(self):
        import random
        rnd = random.Random(7)
        for mcs in (2, 3, 4, 8):
            alpha = 1 << mcs
            cases = [
                bytes(i % alpha for i in range(400)),
                bytes(rnd.randrange(alpha) for _ in range(3000)),
                bytes([0]) * 1500,
            ]
            for seq in cases:
                enc = lzw_encode(seq, mcs)
                dec = lzw_decode(enc, mcs)
                self.assertEqual(bytes(dec), seq, f"mcs={mcs} len={len(seq)}")


class TestCompositorStateMachine(unittest.TestCase):
    def test_opaque_over_and_source_replace(self):
        w = h = 4
        red = bytes((220, 40, 40, 255)) * (w * h)
        green = bytes((0, 255, 0, 128)) * 4  # 2x2
        purple = bytes((128, 0, 255, 128)) * 4
        frames = [
            make_raw_frame(0, w=w, h=h, rgba=red, blend=Blend.OVER),
            make_raw_frame(1, x=1, y=1, w=2, h=2, rgba=green, blend=Blend.OVER),
            make_raw_frame(2, x=0, y=0, w=2, h=2, rgba=purple, blend=Blend.SOURCE),
        ]
        src = make_source(frames, w, h)
        states = render_all(src)
        # f0 全红
        self.assertEqual(px(states[0], w, 0, 0), (220, 40, 40, 255))
        # f1 半透明绿 over 红：独立整数公式核对 (1,1)
        got = px(states[1], w, 1, 1)
        sa = 128
        oa = sa + (255 * (255 - sa)) // 255
        self.assertEqual(got[3], oa)
        # f2 SOURCE 整区替换：(0,0) 必须原样为半透明紫（不与红混合）
        self.assertEqual(px(states[2], w, 0, 0), (128, 0, 255, 128))
        self.assertEqual(px(states[2], w, 1, 1), (128, 0, 255, 128))
        # SOURCE 区域外仍是 f1/f0 合成结果
        self.assertEqual(px(states[2], w, 3, 3), px(states[1], w, 3, 3))

    def test_dispose_previous_restores_state(self):
        w = h = 4
        red = bytes((255, 0, 0, 255)) * 16
        blue = bytes((0, 0, 255, 255)) * 4  # 2x2 at (0,0)
        green = bytes((0, 255, 0, 255)) * 1  # 1x1 at (0,0)
        frames = [
            make_raw_frame(0, w=w, h=h, rgba=red),
            make_raw_frame(1, w=2, h=2, rgba=blue, disposal=Disposal.PREVIOUS),
            make_raw_frame(2, w=1, h=1, rgba=green),
        ]
        src = make_source(frames, w, h)
        states = render_all(src)
        self.assertEqual(px(states[1], w, 0, 0), (0, 0, 255, 255))   # f1 显示蓝
        self.assertEqual(px(states[2], w, 0, 0), (0, 255, 0, 255))   # f2 绿
        self.assertEqual(px(states[2], w, 1, 0), (255, 0, 0, 255))   # f1 结束后还原红
        self.assertEqual(px(states[2], w, 0, 1), (255, 0, 0, 255))

    def test_dispose_background_clear_transparent_or_fill(self):
        w = h = 4
        red = bytes((255, 0, 0, 255)) * 16
        blue = bytes((0, 0, 255, 255)) * 4
        white = bytes((255, 255, 255, 255)) * 1
        frames = [
            make_raw_frame(0, w=w, h=h, rgba=red),
            make_raw_frame(1, w=2, h=2, rgba=blue, disposal=Disposal.BACKGROUND),
            make_raw_frame(2, w=1, h=1, rgba=white),
        ]
        src = make_source(frames, w, h)
        states = render_all(src)
        # 默认恢复为透明
        self.assertEqual(px(states[2], w, 1, 0), (0, 0, 0, 0))
        self.assertEqual(px(states[2], w, 0, 1), (0, 0, 0, 0))
        self.assertEqual(px(states[2], w, 0, 0), (255, 255, 255, 255))  # f2 白块

        # 指定不透明背景填充（全不透明 GIF 的规范路径）
        frames2 = [
            make_raw_frame(0, w=w, h=h, rgba=red),
            make_raw_frame(1, w=2, h=2, rgba=blue, disposal=Disposal.BACKGROUND,
                           background_fill=(0, 0, 0, 255)),
            make_raw_frame(2, w=1, h=1, rgba=white),
        ]
        states2 = render_all(make_source(frames2, w, h))
        self.assertEqual(px(states2[2], w, 1, 0), (0, 0, 0, 255))

    def test_blend_partial_over_partial_no_overflow(self):
        """半透明帧叠在半透明画布上：结果必须合法且接近独立浮点参考。"""
        import random
        rnd = random.Random(1)

        def ref_over(cs, sa, cd, da):
            As, Ad = sa / 255.0, da / 255.0
            Ao = As + Ad * (1.0 - As)
            co = (cs * As + cd * Ad * (1.0 - As)) / Ao if Ao > 0 else 0.0
            return int(co + 0.5), int(Ao * 255 + 0.5)

        for _ in range(300):
            a0 = rnd.randrange(1, 255)  # 底层红的 alpha
            a1 = rnd.randrange(1, 255)  # 上层蓝的 alpha
            frames = [
                make_raw_frame(0, w=1, h=1, rgba=bytes((255, 0, 0, a0))),
                make_raw_frame(1, w=1, h=1, rgba=bytes((0, 0, 255, a1))),
            ]
            got = px(render_all(make_source(frames, 1, 1))[1], 1, 0, 0)
            self.assertTrue(all(0 <= v <= 255 for v in got), got)
            er, oa = ref_over(0, a1, 255, a0)   # R: 蓝(0) over 红(255)
            eg, _ = ref_over(0, a1, 0, a0)      # G: 蓝(0) over 红 G=0
            eb, _ = ref_over(255, a1, 0, a0)    # B: 蓝(255) over 红 B=0
            exp = (er, eg, eb, oa)
            for c in range(4):
                self.assertLessEqual(abs(got[c] - exp[c]), 1,
                                     f"got={got} exp={exp} a0={a0} a1={a1}")

    def test_direct_locate_matches_sequential(self):
        w = h = 8
        frames = []
        for i in range(6):
            color = bytes((i * 40 % 256, 100, 200, 255)) * (w * h)
            frames.append(make_raw_frame(i, w=w, h=h, rgba=color))
        src = make_source(frames, w, h)
        seq = render_all(src)
        for k in range(len(frames)):
            self.assertEqual(render_at(src, k), seq[k])


class TestSchedule(unittest.TestCase):
    def _alpha_like_source(self):
        delays = [Fraction(100), Fraction(250), Fraction(100, 3), Fraction(100), Fraction(120)]
        frames = [make_raw_frame(i, delay_ms=d) for i, d in enumerate(delays)]
        return make_source(frames, 1, 1)

    def test_boundary_switch_point_enters_next_frame(self):
        src = self._alpha_like_source()
        states = [b"\x00\x00\x00\x00"] * 5
        rows, slots, meta = build_schedule(src, states, start_ms="100", end_ms="350")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].sources[0].source_index, 1)
        self.assertEqual(rows[0].duration_ms, Fraction(250))

    def test_tail_partial_keeps_intersection_only(self):
        src = self._alpha_like_source()
        states = [b"\x00\x00\x00\x00"] * 5
        rows, _, _ = build_schedule(src, states, start_ms="570")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].sources[0].source_index, 4)
        self.assertEqual(rows[0].duration_ms, Fraction(100, 3))

    def test_end_midframe_partial_duration(self):
        src = self._alpha_like_source()
        states = [b"\x00\x00\x00\x00"] * 5
        rows, _, _ = build_schedule(src, states, end_ms="300")
        self.assertEqual([r.duration_ms for r in rows], [Fraction(100), Fraction(200)])

    def test_plays_expansion_and_boundary(self):
        src = self._alpha_like_source()
        states = [b"\x00\x00\x00\x00"] * 5
        rows, slots, meta = build_schedule(src, states, plays=2)
        self.assertEqual(len(slots), 10)
        self.assertEqual(len(rows), 10)
        self.assertEqual([s.loop for s in slots[:5]], [0] * 5)
        self.assertEqual([s.loop for s in slots[5:]], [1] * 5)
        self.assertEqual(rows[4].t1_ms, Fraction(1810, 3))
        self.assertEqual(rows[5].t0_ms, Fraction(1810, 3))

    def test_merge_identical_consecutive(self):
        src = self._alpha_like_source()
        # 前两帧画面相同，其余不同
        img_a = b"\x01\x02\x03\xFF"
        img_b = b"\x04\x05\x06\xFF"
        states = [img_a, img_a, img_b, img_b, img_b]
        rows, slots, _ = build_schedule(src, states, merge_same=True)
        self.assertEqual(len(slots), 5)  # 来源片段不丢
        self.assertEqual(len(rows), 2)    # 合并成两张 PNG
        self.assertEqual([s.source_index for s in rows[0].sources], [0, 1])
        self.assertEqual([s.source_index for s in rows[1].sources], [2, 3, 4])
        self.assertEqual(rows[0].duration_ms, Fraction(350))  # 100+250
        self.assertEqual(rows[0].file, "0001.png")
        self.assertEqual(rows[1].file, "0002.png")

    def test_invalid_ranges(self):
        src = self._alpha_like_source()
        states = [b"\x00\x00\x00\x00"] * 5
        with self.assertRaises(Exception):
            build_schedule(src, states, start_ms="99999")
        with self.assertRaises(Exception):
            build_schedule(src, states, start_ms="300", end_ms="100")
        with self.assertRaises(Exception):
            build_schedule(src, states, plays=0)


class TestCodecsAndCli(unittest.TestCase):
    def test_gif_writer_reader_roundtrip_and_disposal(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "t.gif"
            w = h = 8
            f0 = bytes((255, 0, 0, 255)) * (w * h)
            # 局部蓝块 + disposal previous；帧缓冲含透明边
            region = bytearray(4 * 4 * 4)
            for y in range(1, 3):
                for x in range(1, 3):
                    i = (y * 4 + x) * 4
                    region[i : i + 4] = bytes((0, 0, 255, 255))
            write_gif(str(path), w, h, [
                {"x": 0, "y": 0, "w": w, "h": h, "rgba": f0, "delay_cs": 10, "disposal": 0},
                {"x": 2, "y": 2, "w": 4, "h": 4, "rgba": bytes(region), "delay_cs": 5, "disposal": 3},
            ], loop_count=0)
            src = load_source(path.read_bytes(), path=str(path))
            self.assertEqual(src.fmt, "gif")
            self.assertEqual(len(src.frames), 2)
            self.assertTrue(src.has_transparency)
            self.assertEqual(src.loop_count, 0)
            states = render_all(src)
            self.assertEqual(px(states[0], w, 0, 0), (255, 0, 0, 255))
            # 蓝色内块在局部 (1,1)..(2,2) -> 画布 (3,3)..(4,4)
            self.assertEqual(px(states[1], w, 3, 3), (0, 0, 255, 255))
            self.assertEqual(px(states[1], w, 4, 4), (0, 0, 255, 255))
            # 帧矩形左上角 (2,2) 是透明边距：不覆盖红底
            self.assertEqual(px(states[1], w, 2, 2), (255, 0, 0, 255))
            # f1 disposal=previous 后再直接定位结果一致
            self.assertEqual(render_at(src, 1), states[1])

    def test_apng_writer_reader_alpha_source(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "t.apng"
            rgba = bytes((150, 0, 200, 128)) * (4 * 4)
            write_apng(str(path), 4, 4, [
                {"x": 0, "y": 0, "w": 4, "h": 4, "rgba": rgba,
                 "delay_num": 0, "delay_den": 100,
                 "disposal": Disposal.LEAVE, "blend": Blend.SOURCE},
            ], loop_count=0)
            src = load_source(path.read_bytes(), path=str(path))
            self.assertEqual(src.fmt, "apng")
            self.assertTrue(src.frames[0].zero_delay)
            self.assertEqual(src.frames[0].delay_ms, Fraction(100))  # 零延时固定规则
            states = render_all(src)
            self.assertEqual(px(states[0], 4, 2, 2), (150, 0, 200, 128))

    def test_plain_png_accepted_as_single_frame(self):
        png = encode_png_rgba(bytes((10, 20, 30, 255)) * 4, 2, 2)
        src = load_source(png, path="x.png")
        self.assertEqual(src.fmt, "png")
        self.assertEqual(len(src.frames), 1)
        self.assertEqual(tuple(render_all(src)[0][:4]), (10, 20, 30, 255))

    def test_cli_success_and_corrupt_safety(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            gif = td / "in.gif"
            w = h = 6
            write_gif(str(gif), w, h, [
                {"x": 0, "y": 0, "w": w, "h": h,
                 "rgba": bytes((1, 2, 3, 255)) * (w * h), "delay_cs": 10},
            ])
            out = td / "out"
            rc = cli.main([str(gif), "-o", str(out)])
            self.assertEqual(rc, 0)
            self.assertTrue((out / "0001.png").exists())
            tl = json.loads((out / "timeline.json").read_text(encoding="utf-8"))
            self.assertEqual(tl["counts"]["output_pngs"], 1)

            before = {p.name: p.read_bytes() for p in out.iterdir() if p.is_file()}
            bad = td / "bad.gif"
            bad.write_bytes(b"GIF89a" + b"\x00" * 40)
            rc = cli.main([str(bad), "-o", str(out)])
            self.assertEqual(rc, 2)
            after = {p.name: p.read_bytes() for p in out.iterdir() if p.is_file()}
            self.assertEqual(before, after)  # 旧成品原样保留
            self.assertEqual(bad.read_bytes(), b"GIF89a" + b"\x00" * 40)  # 原片未动

    def test_unrecognized_format_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "x.bin"
            bad.write_bytes(b"not an image at all")
            rc = cli.main([str(bad), "-o", str(Path(td) / "out")])
            self.assertEqual(rc, 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
