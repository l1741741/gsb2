"""arender 的单元测试，全部使用标准库（python -m unittest 或直接运行）。"""

from __future__ import annotations

import json
import math
import os
import struct
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from arender.config import load_config
from arender.engine import render, ClippingError
from arender.errors import (
    ConfigError, TruncatedWavError, WavFormatError,
)
from arender.fft import fft, rfft, irfft, OverlapAdd, next_power_of_two
from arender.samples import make_samples, IR_SHAPES, ROUTES
from arender.wavio import WavReader, StereoWriter


# --------------------------------------------------------------------- helpers
def write_wav(path, channels, framerate, frames, width=2):
    """frames: 单声道 list[float] 或立体声 list[(l, r)]。"""
    with wave.open(path, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(width)
        wf.setframerate(framerate)
        if channels == 1:
            wf.writeframes(b"".join(
                struct.pack("<h", max(-32768, min(32767, int(round(v * 32768)))))
                for v in frames
            ))
        else:
            wf.writeframes(b"".join(
                struct.pack("<hh",
                            max(-32768, min(32767, int(round(l * 32768)))),
                            max(-32768, min(32767, int(round(r * 32768)))))
                for l, r in frames
            ))


def read_wav(path):
    with WavReader(path) as rr:
        data = rr.read_frames(rr.info.n_frames)
        info = rr.info
    return info, data


def write_config(directory, payload, name="config.json"):
    path = os.path.join(directory, name)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh)
    return path


def base_config(directory, in_name="in.wav", out_name="out.rendered.wav", **kw):
    routes = kw.pop("routes", None)
    if routes is None:
        routes = [
            {"name": n, "input_channel": i, "output_channel": o, "response": ir}
            for n, i, o, ir in ROUTES
        ]
    cfg = {
        "input": in_name,
        "output": out_name,
        "block_size": kw.pop("block_size", 64),
        "tail_mode": kw.pop("tail_mode", "full"),
        "on_clip": kw.pop("on_clip", "error"),
        "routes": routes,
    }
    cfg.update(kw)
    return write_config(directory, cfg)


def naive_convolution(a, b):
    out = [0.0] * (len(a) + len(b) - 1)
    for i, x in enumerate(a):
        if x == 0.0:
            continue
        for j, y in enumerate(b):
            out[i + j] += x * y
    return out


def overlap_add_stream(ir, signal, chunk_sizes):
    """测试辅助：按引擎同样的 overlap-save 方式驱动无状态卷积原语。

    chunk_sizes 模拟外部 I/O 块长（任意大小），内部再按 hop 切分。
    """
    conv = OverlapAdd(ir)
    n, hop = conv.n, conv.hop
    carry_len = n - hop
    carry = [0.0] * carry_len
    out: list[float] = []
    pending: list[float] = []
    i, idx = 0, 0
    while i < len(signal):
        s = min(chunk_sizes[idx % len(chunk_sizes)], len(signal) - i)
        pending.extend(signal[i:i + s])
        i += s
        idx += 1
        while len(pending) >= hop:
            block = pending[:hop]
            del pending[:hop]
            buf = list(carry) + [0.0] * (n - carry_len)
            part = conv.convolve_block(block)
            for k, v in enumerate(part):
                buf[k] += v
            out.extend(buf[:hop])
            carry = buf[hop:]
    # 末块（可能为空）连同 carry 一次出清
    buf = list(carry) + [0.0] * (n - carry_len)
    if pending:
        part = conv.convolve_block(pending)
        for k, v in enumerate(part):
            buf[k] += v
    out.extend(buf)
    return out[:len(signal) + len(ir) - 1]


# --------------------------------------------------------------------- FFT
class FftTests(unittest.TestCase):
    def test_fft_matches_naive_dft(self):
        for n in (2, 4, 8, 16, 64):
            signal = [math.sin(0.7 * k) * ((-1) ** k) for k in range(n)]
            got = fft([complex(v, 0) for v in signal])
            for k in range(n):
                want = sum(
                    complex(signal[j])
                    * math.e ** (-2j * math.pi * k * j / n)
                    for j in range(n)
                )
                self.assertAlmostEqual(got[k].real, want.real, places=9)
                self.assertAlmostEqual(got[k].imag, want.imag, places=9)

    def test_rfft_irfft_roundtrip(self):
        for n in (2, 4, 8, 32, 128, 256):
            signal = [math.cos(0.31 * k) + 0.25 * ((-1) ** k)
                      for k in range(n)]
            back = irfft(rfft(signal), n)
            self.assertEqual(len(back), n)
            self.assertTrue(max(abs(a - b) for a, b in zip(signal, back))
                            < 1e-12)

    def test_rfft_matches_complex_fft(self):
        n = 32
        signal = [((k * 37) % 11) / 11.0 - 0.5 for k in range(n)]
        ref = fft([complex(v, 0) for v in signal])
        got = rfft(signal)
        for k in range(n // 2 + 1):
            self.assertAlmostEqual(got[k].real, ref[k].real, places=10)
            self.assertAlmostEqual(got[k].imag, ref[k].imag, places=10)

    def test_next_power_of_two(self):
        self.assertEqual(next_power_of_two(1), 1)
        self.assertEqual(next_power_of_two(2), 2)
        self.assertEqual(next_power_of_two(5), 8)
        self.assertEqual(next_power_of_two(8), 8)
        self.assertEqual(next_power_of_two(9), 16)


# ------------------------------------------------------------- convolution
class ConvolverTests(unittest.TestCase):
    def test_convolve_block_matches_naive_for_short_input(self):
        ir = [0.5, -0.3, 0.2, -0.1]
        conv = OverlapAdd(ir)
        signal = [0.7, -0.4, 0.2]  # 短于 hop，零填充卷积等于线性卷积
        out = conv.convolve_block(signal)
        want = naive_convolution(signal, ir)
        for a, b in zip(out[:len(want)], want):
            self.assertAlmostEqual(a, b, places=12)

    def test_overlap_add_stream_equals_naive(self):
        ir = [0.5, -0.3, 0.2, -0.1]
        signal = [math.sin(k * 0.9) for k in range(200)]
        # 故意用奇怪的喂入长度，验证结果与 I/O 分块无关
        out = overlap_add_stream(ir, signal, [1, 1, 2, 3, 5, 8, 13])
        want = naive_convolution(signal, ir)
        self.assertEqual(len(out), len(want))
        self.assertTrue(max(abs(a - b) for a, b in zip(out, want)) < 1e-12)

    def test_tail_survives_block_boundary(self):
        # 响应尾巴必须跨越多个块仍然完整（含负值与零值）
        ir = [0.9, 0.0, -0.7, 0.0, 0.4]
        out = overlap_add_stream(ir, [1.0], [1])  # 单脉冲
        self.assertEqual(len(out), len(ir))
        for a, b in zip(out, ir):
            self.assertAlmostEqual(a, b, places=12)

    def test_deterministic_regardless_of_push_sizes(self):
        ir = [0.4, -0.2, 0.15, -0.1, 0.05]
        signal = [((k * 13) % 17) / 17.0 - 0.5 for k in range(150)]
        runs = [
            overlap_add_stream(ir, signal, [150]),
            overlap_add_stream(ir, signal, [1]),
            overlap_add_stream(ir, signal, [7]),
            overlap_add_stream(ir, signal, [33, 17, 50, 50]),
        ]
        for other in runs[1:]:
            self.assertEqual(len(other), len(runs[0]))
            for a, b in zip(runs[0], other):
                self.assertAlmostEqual(a, b, places=12)

    def test_shared_fft_size_accommodates_shorter_irs(self):
        # 引擎做法：按最长响应选 N/hop，短响应也用同一组参数
        long_ir = [0.1] * 12
        short_ir = [0.5, -0.25]
        n = max(2, next_power_of_two(len(long_ir) * 2))
        hop = n - len(long_ir) + 1
        conv_long = OverlapAdd(long_ir, fft_size=n, hop=hop)
        conv_short = OverlapAdd(short_ir, fft_size=n, hop=hop)
        signal = [((k * 7) % 13) / 13.0 - 0.5 for k in range(90)]
        out_long = overlap_add_stream(long_ir, signal, [hop])
        out_short = overlap_add_stream(short_ir, signal, [hop])
        self.assertTrue(all(
            abs(a - b) < 1e-12
            for a, b in zip(out_long, naive_convolution(signal, long_ir))
        ))
        self.assertTrue(all(
            abs(a - b) < 1e-12
            for a, b in zip(out_short, naive_convolution(signal, short_ir))
        ))
        self.assertEqual(conv_long.n, conv_short.n)


# ------------------------------------------------------------- wav io
class WavIoTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name

    def tearDown(self):
        self._tmp.cleanup()

    def _write_raw(self, name, channels, width, framerate, payload):
        with wave.open(os.path.join(self.dir, name), "wb") as wf:
            wf.setnchannels(channels)
            wf.setsampwidth(width)
            wf.setframerate(framerate)
            wf.writeframes(payload)

    def test_all_integer_widths_decode(self):
        rate = 16000
        vals = [20000, -16000, 12000, -4000, 0]
        # 16-bit
        self._write_raw("s16.wav", 1, 2, rate,
                        b"".join(struct.pack("<h", v) for v in vals))
        # 32-bit
        self._write_raw("s32.wav", 1, 4, rate,
                        b"".join(struct.pack("<i", v * 65536) for v in vals))
        # 24-bit（手工小端补码）
        buf = bytearray()
        for v in vals:
            x = (v * 256) & 0xFFFFFF
            buf += bytes((x & 255, (x >> 8) & 255, (x >> 16) & 255))
        self._write_raw("s24.wav", 1, 3, rate, bytes(buf))
        # 8-bit 无符号
        self._write_raw("s8.wav", 1, 1, rate,
                        bytes(max(0, min(255, v // 256 + 128)) for v in vals))

        # 各码宽的“有符号整数量化电平 / 满量程”就是解码期望值，
        # 解码应精确还原（误差只来自格式本身的量化）
        cases = (
            ("s8.wav", [v // 256 for v in vals], 128.0),
            ("s16.wav", vals, 32768.0),
            ("s24.wav", [v * 256 for v in vals], 8388608.0),
            ("s32.wav", [v * 65536 for v in vals], 2147483648.0),
        )
        for name, signed, full_scale in cases:
            with WavReader(os.path.join(self.dir, name)) as rr:
                data = rr.read_all_mono()
            for got, q in zip(data, signed):
                self.assertAlmostEqual(got, q / full_scale, places=6)

    def test_truncated_frame_raises(self):
        good = os.path.join(self.dir, "good.wav")
        with wave.open(good, "wb") as wf:
            wf.setnchannels(2); wf.setsampwidth(2); wf.setframerate(8000)
            wf.writeframes(b"".join(struct.pack("<hh", 1, 2) for _ in range(6)))
        raw = open(good, "rb").read()
        broken = os.path.join(self.dir, "broken.wav")
        open(broken, "wb").write(raw[:-3])  # 砍掉最后一帧的部分字节
        with WavReader(broken) as rr:
            with self.assertRaises(TruncatedWavError):
                rr.read_frames(100)


# ------------------------------------------------------------- end to end
class RenderTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.rate = 8000
        # 四条响应，形状与样例一致但更短节奏，方便手算
        self.irs = {
            "ir_ll.wav": [0.8, -0.3, 0.2],
            "ir_lr.wav": [0.3, 0.18],
            "ir_rl.wav": [-0.25, 0.15],
            "ir_rr.wav": [0.7, 0.3, -0.22],
        }
        for name, ir in self.irs.items():
            write_wav(os.path.join(self.dir, name), 1, self.rate, ir)

    def tearDown(self):
        self._tmp.cleanup()

    def _render(self, frames, block_sizes=(64,), **cfg_kw):
        in_path = os.path.join(self.dir, "in.wav")
        write_wav(in_path, 2, self.rate, frames)
        results = []
        for bs in block_sizes:
            out_name = f"out.{bs}.wav"
            cfg_path = base_config(self.dir, block_size=bs,
                                   out_name=out_name, **cfg_kw)
            cfg = load_config(cfg_path)
            cfg.output_path = os.path.join(self.dir, out_name)
            results.append(render(cfg))
        return results

    def test_impulse_routing_separately_identifies_each_path(self):
        # 左脉冲、右脉冲分别输入，每个输出样本都能对应到具体路由
        n = 64
        left_frames = [(0.9 if i == 10 else 0.0, 0.0) for i in range(n)]
        right_frames = [(0.0, 0.9 if i == 10 else 0.0) for i in range(n)]

        for frames, tag in ((left_frames, "L"), (right_frames, "R")):
            res = self._render(frames, block_sizes=(7,))[0]
            info, data = read_wav(res.output_path)
            self.assertEqual(info.frame_rate, self.rate)
            self.assertEqual(info.channels, 2)
            # 左脉冲: L 输出 = 0.9*ir_ll, R 输出 = 0.9*ir_lr
            # （输出是 16-bit 量化值，按 PCM 整数比较，容差 1 LSB）
            if tag == "L":
                for k, v in enumerate(self.irs["ir_ll.wav"]):
                    got = int(round(data[0][10 + k] * 32768))
                    self.assertLessEqual(abs(got - round(0.9 * v * 32768)), 1)
                for k, v in enumerate(self.irs["ir_lr.wav"]):
                    got = int(round(data[1][10 + k] * 32768))
                    self.assertLessEqual(abs(got - round(0.9 * v * 32768)), 1)
            else:
                for k, v in enumerate(self.irs["ir_rl.wav"]):
                    got = int(round(data[0][10 + k] * 32768))
                    self.assertLessEqual(abs(got - round(0.9 * v * 32768)), 1)
                for k, v in enumerate(self.irs["ir_rr.wav"]):
                    got = int(round(data[1][10 + k] * 32768))
                    self.assertLessEqual(abs(got - round(0.9 * v * 32768)), 1)

    def test_simultaneous_inputs_sum_with_signs_and_timing(self):
        n = 64
        frames = [(0.9 if i == 10 else 0.0, 0.9 if i == 10 else 0.0)
                  for i in range(n)]
        res = self._render(frames, block_sizes=(3,))[0]
        _, both = read_wav(res.output_path)

        # 参考：分别渲染单路脉冲，再在浮点域相加
        ref_l = self._render(
            [(0.9 if i == 10 else 0.0, 0.0) for i in range(n)],
            block_sizes=(5,),
        )[0]
        ref_r = self._render(
            [(0.0, 0.9 if i == 10 else 0.0) for i in range(n)],
            block_sizes=(11,),
        )[0]
        _, dl = read_wav(ref_l.output_path)
        _, dr = read_wav(ref_r.output_path)

        # 同一时刻交叉路由与直达路由相加：R 输出采样 10 = .9*.3 + .9*.7 = .9
        self.assertLessEqual(
            abs(int(round(both[1][10] * 32768)) - round(0.9 * 32768)), 1
        )
        # 含负号的叠加：L 输出采样 11 = .9*(-.3) + .9*(.15)
        self.assertLessEqual(
            abs(int(round(both[0][11] * 32768)) - round(0.9 * -0.15 * 32768)),
            1,
        )
        for ch in (0, 1):
            for i in range(len(both[ch])):
                # 量化后与“分别渲染再相加（同样量化路径）”相差不超过 1 LSB
                a = int(round(both[ch][i] * 32768))
                b = int(round((dl[ch][i] + dr[ch][i]) * 32768))
                self.assertLessEqual(abs(a - b), 1,
                                     f"声道{ch} 采样{i}: {a} vs {b}")

    def test_block_size_invariance_within_one_lsb(self):
        # 长素材 + 随机化内容，多个块长（含不能整除 hop 的值）
        n = 500
        frames = [
            (0.6 * math.sin(i * 0.37), 0.5 * math.cos(i * 0.21) + 0.2)
            for i in range(n)
        ]
        results = self._render(frames, block_sizes=(1, 3, 17, 64, 200))
        ref_info, ref = read_wav(results[0].output_path)
        for res in results[1:]:
            info, data = read_wav(res.output_path)
            self.assertEqual(info.n_frames, ref_info.n_frames)
            for ch in (0, 1):
                diff = max(
                    abs(int(round(a * 32768)) - int(round(b * 32768)))
                    for a, b in zip(ref[ch], data[ch])
                )
                self.assertLessEqual(diff, 1)

    def test_full_tail_vs_original_length(self):
        n = 40
        frames = [(0.5, 0.4) for _ in range(n)]
        full = self._render(frames, block_sizes=(9,), tail_mode="full")[0]
        orig = self._render(frames, block_sizes=(9,), tail_mode="original")[0]
        self.assertEqual(orig.output_frames, n)
        # full 模式比原片多出 max(IR+delay-1) 的尾部
        self.assertEqual(full.output_frames, n + 3 - 1)
        # 两种模式在原片长度内完全一致
        _, df = read_wav(full.output_path)
        _, do = read_wav(orig.output_path)
        for ch in (0, 1):
            self.assertEqual(
                [int(round(v * 32768)) for v in df[ch][:n]],
                [int(round(v * 32768)) for v in do[ch]],
            )

    def test_tail_not_dropped_across_blocks(self):
        # 输入只在第一块有一个脉冲，尾部跨多个块输出
        n = 80
        frames = [(1.0 if i == 0 else 0.0, 0.0) for i in range(n)]
        res = self._render(frames, block_sizes=(5,))[0]
        _, data = read_wav(res.output_path)
        # 最后一个非零采样对应 ir_ll 的最后一个系数（位置 2）
        nonzero = [i for i, v in enumerate(data[0]) if abs(v) > 1e-9]
        self.assertEqual(nonzero[-1], 2)

    def test_delay_and_gain(self):
        routes = [
            {"name": "L->L", "input_channel": "L", "output_channel": "L",
             "response": "ir_ll.wav", "delay_samples": 4, "gain": 0.5},
        ]
        n = 32
        frames = [(1.0 if i == 6 else 0.0, 0.0) for i in range(n)]
        res = self._render(frames, block_sizes=(10,), routes=routes)[0]
        _, data = read_wav(res.output_path)
        for k, v in enumerate(self.irs["ir_ll.wav"]):
            got = int(round(data[0][6 + 4 + k] * 32768))
            self.assertLessEqual(abs(got - round(0.5 * v * 32768)), 1)
        # 报告里记账正确
        report = json.load(open(res.report_path, encoding="utf-8"))
        rr = report["routes"][0]
        self.assertEqual(rr["delay_samples"], 4)
        self.assertAlmostEqual(rr["gain_linear"], 0.5)
        self.assertEqual(rr["effective_ir_length"], 4 + 3)

    def test_gain_db_and_skip_route(self):
        routes = [
            {"name": "L->L", "input_channel": "L", "output_channel": "L",
             "response": "ir_ll.wav", "gain_db": -6.0206},
            {"name": "R->R", "enabled": False},
        ]
        n = 16
        frames = [(1.0 if i == 2 else 0.0, 1.0 if i == 2 else 0.0)
                  for i in range(n)]
        res = self._render(frames, block_sizes=(8,), routes=routes)[0]
        _, data = read_wav(res.output_path)
        self.assertAlmostEqual(data[0][2], 0.8 * 0.5, places=3)
        self.assertTrue(all(v == 0.0 for v in data[1]))  # 跳过的右路静音
        report = json.load(open(res.report_path, encoding="utf-8"))
        self.assertFalse(report["routes"][1]["enabled"])

    def test_clipping_error_reports_positions_and_no_output(self):
        n = 16
        # R 输出首采样 = 1.0*.3 + 1.0*.7 = 1.0，必然超 int16 满刻度
        frames = [(1.0, 1.0) for _ in range(n)]
        in_path = os.path.join(self.dir, "in.wav")
        write_wav(in_path, 2, self.rate, frames)
        out_name = "clip.wav"
        cfg_path = base_config(self.dir, out_name=out_name,
                               block_size=5, on_clip="error")
        cfg = load_config(cfg_path)
        cfg.output_path = os.path.join(self.dir, out_name)
        with self.assertRaises(ClippingError) as ctx:
            render(cfg)
        self.assertFalse(os.path.exists(cfg.output_path))
        self.assertFalse(os.path.exists(cfg.output_path + ".tmp.wav"))
        stats = ctx.exception.stats
        self.assertTrue(stats["R"].clip_count > 0)
        self.assertEqual(stats["R"].first_clip_at, 0)
        self.assertEqual(len(stats["R"].clip_positions),
                         min(stats["R"].clip_count, 1000))
        self.assertEqual(stats["L"].clip_count, 0)  # L 峰值 0.55，不超限

    def test_clipping_attenuate_keels_lr_ratio(self):
        n = 24
        # 左输入满幅：R 输出含 L->R(0.3)+R->R(0.7*.5=.35)=0.65 等；
        # 左声道 L->L 首项 0.8 与交叉叠加后 R 声道出现 >1 的峰值
        frames = [
            (1.0, 1.0) if i < 8 else (0.0, 0.0)
            for i in range(n)
        ]
        res = self._render(frames, block_sizes=(7,),
                           on_clip="attenuate")[0]
        self.assertLess(res.attenuation_factor, 1.0)
        report = json.load(open(res.report_path, encoding="utf-8"))
        self.assertEqual(report["channels"]["L"]["clip_count"], 0)
        self.assertEqual(report["channels"]["R"]["clip_count"], 0)
        # 左右峰值比例与浮点域参考比例一致（同一系数缩放，不压平比例）
        ratio = (report["channels"]["L"]["float_peak"]
                 / report["channels"]["R"]["float_peak"])
        l_peak = max(abs(v) for v in self._reference_channel(frames, 0))
        r_peak = max(abs(v) for v in self._reference_channel(frames, 1))
        self.assertAlmostEqual(ratio, l_peak / r_peak, places=4)
        # 报告里记录的衰减系数确实让最坏声道回到阈值以下
        self.assertLessEqual(
            max(report["channels"][c]["float_peak"] for c in ("L", "R")),
            32766.5 / 32768.0 + 1e-12,
        )
        # attenuate 的第二遍渲染不能让路由记账翻倍
        for r in report["routes"]:
            if r["enabled"]:
                self.assertEqual(r["input_frames_consumed"], n)

    def _reference_channel(self, frames, out_ch):
        names = (("ir_ll.wav", "ir_rl.wav"), ("ir_lr.wav", "ir_rr.wav"))
        total = [0.0] * (len(frames) + 2)
        for in_ch in (0, 1):
            sig = [f[in_ch] for f in frames]
            ir = self.irs[names[out_ch][in_ch]]
            conv = naive_convolution(sig, ir)
            for i, v in enumerate(conv):
                total[i] += v
        return total

    def test_empty_routes_produce_silence_of_input_length(self):
        routes = [
            {"name": "L->L", "enabled": False},
            {"name": "R->R", "enabled": False},
        ]
        n = 20
        frames = [(0.7, 0.3) for _ in range(n)]
        res = self._render(frames, block_sizes=(6,), routes=routes,
                           tail_mode="original")[0]
        _, data = read_wav(res.output_path)
        self.assertEqual(len(data[0]), n)
        self.assertTrue(all(v == 0.0 for v in data[0] + data[1]))

    def test_no_playable_samples(self):
        in_path = os.path.join(self.dir, "empty.wav")
        write_wav(in_path, 2, self.rate, [])
        # original 模式：输出 0 帧
        out_name = "empty.original.wav"
        cfg_path = base_config(self.dir, in_name="empty.wav",
                               out_name=out_name, block_size=4,
                               tail_mode="original")
        cfg = load_config(cfg_path)
        cfg.output_path = os.path.join(self.dir, out_name)
        res = render(cfg)
        self.assertEqual(res.output_frames, 0)
        info, data = read_wav(res.output_path)
        self.assertEqual(info.n_frames, 0)
        self.assertEqual(data, [[], []])

        # full 模式：没有输入可卷积，输出同样为 0 帧（不凭空生成响应尾巴）
        out_name2 = "empty.full.wav"
        cfg_path2 = base_config(self.dir, in_name="empty.wav",
                                out_name=out_name2, block_size=4,
                                tail_mode="full")
        cfg2 = load_config(cfg_path2)
        cfg2.output_path = os.path.join(self.dir, out_name2)
        res2 = render(cfg2)
        self.assertEqual(res2.output_frames, 0)
        info2, data2 = read_wav(res2.output_path)
        self.assertEqual(info2.n_frames, 0)
        self.assertEqual(data2, [[], []])

    def test_truncated_wav_detected(self):
        good = os.path.join(self.dir, "in.wav")
        write_wav(good, 2, self.rate, [(0.1, 0.2)] * 10)
        raw = open(good, "rb").read()
        # 砍掉数据区末尾 3 字节（破坏最后一帧）
        broken = os.path.join(self.dir, "broken.wav")
        with open(broken, "wb") as fh:
            fh.write(raw[:-3])
        cfg_path = base_config(self.dir, in_name="broken.wav",
                               out_name="x.wav")
        cfg = load_config(cfg_path)
        with self.assertRaises(TruncatedWavError):
            render(cfg)

    def test_sample_rate_mismatch_names_route(self):
        write_wav(os.path.join(self.dir, "in.wav"), 2, self.rate,
                  [(0.1, 0.1)] * 8)
        other = os.path.join(self.dir, "wrong_rate.wav")
        write_wav(other, 1, self.rate // 2, [0.1, 0.2])
        routes = [
            {"name": "坏路由", "input_channel": "L", "output_channel": "L",
             "response": "wrong_rate.wav"},
        ]
        cfg_path = base_config(self.dir, routes=routes)
        cfg = load_config(cfg_path)
        with self.assertRaises(ConfigError) as ctx:
            render(cfg)
        self.assertIn("坏路由", str(ctx.exception))
        self.assertIn("采样率", str(ctx.exception))

    def test_response_must_be_mono(self):
        write_wav(os.path.join(self.dir, "in.wav"), 2, self.rate,
                  [(0.1, 0.1)] * 8)
        stereo = os.path.join(self.dir, "stereo_ir.wav")
        write_wav(stereo, 2, self.rate, [(0.1, 0.2)])
        routes = [
            {"name": "L->L", "input_channel": "L", "output_channel": "L",
             "response": "stereo_ir.wav"},
        ]
        cfg_path = base_config(self.dir, routes=routes)
        cfg = load_config(cfg_path)
        with self.assertRaises(WavFormatError):
            render(cfg)

    def test_output_cannot_overwrite_input(self):
        cfg_path = base_config(self.dir, in_name="in.wav", out_name="in.wav")
        with self.assertRaises(ConfigError):
            load_config(cfg_path)

    def test_report_readback_matches_written_file(self):
        n = 30
        frames = [(0.6, -0.4) for _ in range(n)]
        res = self._render(frames, block_sizes=(13,))[0]
        report = json.load(open(res.report_path, encoding="utf-8"))
        _, data = read_wav(res.output_path)
        for ch, label in ((0, "L"), (1, "R")):
            ints = [int(round(v * 32768)) for v in data[ch]]
            peak = max(abs(v) for v in ints)
            self.assertEqual(
                report["output"]["readback_int16_peak"][label]["abs_sample"],
                peak,
            )
        # 每条路由都有独立读回字段
        self.assertEqual(len(report["routes"]), 4)
        self.assertTrue(all(
            "contribution_peak" in r and "input_frames_consumed" in r
            for r in report["routes"]
        ))


# ------------------------------------------------------------- sample bundle
class SampleBundleTests(unittest.TestCase):
    def test_generated_bundle_renders_and_sums(self):
        with tempfile.TemporaryDirectory() as d:
            bundle = os.path.join(d, "bundle")
            paths = make_samples(bundle)
            cfg = load_config(paths["config.json"])
            result = render(cfg)
            self.assertTrue(os.path.exists(result.output_path))
            self.assertTrue(os.path.exists(result.report_path))
            _, data = read_wav(result.output_path)

            # 采样 100：左右同时脉冲。R 输出首项 = .9*.3 (L->R) + .9*.7 (R->R)
            self.assertLessEqual(
                abs(int(round(data[1][100] * 32768)) - round(0.9 * 32768)), 1
            )
            # 线性验证：把 pulses_both 按声道拆成“只有左”和“只有右”两个
            # 互补输入（脉冲时刻与 pulses_both 完全相同），两者输出之和
            # 应与 pulses_both 的输出逐采样相等（1 LSB 内）。
            info_both, chans = read_wav(paths["pulses_both.wav"])
            n_frames = info_both.n_frames
            write_wav(os.path.join(bundle, "split_left.wav"), 2,
                      info_both.frame_rate,
                      [(chans[0][i], 0.0) for i in range(n_frames)])
            write_wav(os.path.join(bundle, "split_right.wav"), 2,
                      info_both.frame_rate,
                      [(0.0, chans[1][i]) for i in range(n_frames)])
            common_routes = [
                {"name": n, "input_channel": i, "output_channel": o,
                 "response": ir}
                for n, i, o, ir in ROUTES
            ]
            left_cfg = write_config(bundle, {
                "input": "split_left.wav", "output": "split.left.out.wav",
                "block_size": 128, "tail_mode": "full", "on_clip": "error",
                "routes": common_routes,
            }, name="cfg_split_left.json")
            right_cfg = write_config(bundle, {
                "input": "split_right.wav", "output": "split.right.out.wav",
                "block_size": 257, "tail_mode": "full", "on_clip": "error",
                "routes": common_routes,
            }, name="cfg_split_right.json")
            r_left = render(load_config(left_cfg))
            r_right = render(load_config(right_cfg))
            _, dl = read_wav(r_left.output_path)
            _, dr = read_wav(r_right.output_path)
            for ch in (0, 1):
                for i in range(min(len(data[ch]), len(dl[ch]), len(dr[ch]))):
                    a = int(round(data[ch][i] * 32768))
                    b = int(round((dl[ch][i] + dr[ch][i]) * 32768))
                    self.assertLessEqual(abs(a - b), 1)

    def test_sample_dir_refuses_nonempty(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "x"), "w") as fh:
                fh.write("data")
            with self.assertRaises(Exception):
                make_samples(d)


if __name__ == "__main__":
    unittest.main(verbosity=2)
