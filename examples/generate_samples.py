#!/usr/bin/env python3
"""生成 looptuner 本地可复现样例 WAV(48kHz / 立体声 / 16-bit PCM)。

三类样例对应交付要求中的三种情形:
  1. phrase.wav   两声道相位不一致的重复乐句 —— 存在可循环接点,
                   且错误接点会暴露单声道不连续(一侧接坏无法被另一侧掩盖)。
  2. loud_tail.wav 尾部响度明显变化 —— 同窗口候选会被电平差门限拦为接近项。
  3. no_solution.wav 内容与窗口都无法满足给定目标时长 —— 触发"无解目标时长"报告。

生成过程只使用固定种子的确定性 PRNG,反复运行产出字节一致的文件。
"""

from __future__ import annotations

import argparse
import math
import os
import struct

FR = 48000


class Lcg:
    """固定种子线性同余,输出 [-1, 1) 浮点,保证跨机器可复现。"""

    def __init__(self, seed: int) -> None:
        self.state = seed & 0xFFFFFFFF

    def next(self) -> float:
        self.state = (self.state * 1664525 + 1013904223) & 0xFFFFFFFF
        return self.state / 2147483648.0 - 1.0


def sine(freq: float, n: int, phase: float = 0.0) -> list[float]:
    return [math.sin(2 * math.pi * freq * i / FR + phase) for i in range(n)]


def noise(n: int, rng: Lcg, amp: float) -> list[float]:
    # 一阶低通让噪声偏暖,避免纯白噪声在任何接点都"差不多"
    out, prev = [], 0.0
    for _ in range(n):
        prev = 0.75 * prev + 0.25 * rng.next()
        out.append(amp * prev)
    return out


def write_stereo_wav(path: str, left: list[float], right: list[float]) -> None:
    assert len(left) == len(right)
    n = len(left)
    import wave

    with wave.open(path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(FR)
        frames = bytearray()
        for i in range(n):
            frames += struct.pack("<hh",
                                  max(-32768, min(32767, round(left[i] * 32767))),
                                  max(-32768, min(32767, round(right[i] * 32767))))
        wf.writeframes(bytes(frames))


def gen_phrase(duration: float, out: str) -> None:
    """重复乐句:周期 period,左右声道相同材料但右声道相位偏移半个乐句。

    同相位接点对左声道干净;右声道因相位偏移在该点失配,
    而偏移半个周期的接点反之 —— 用来验证"各声道独立度量、取最差声道"。
    """

    rng = Lcg(45178)
    period = 0.8
    pframes = int(period * FR)
    n = int(duration * FR)
    base_tone = sine(220.0, pframes)
    base_harm = [0.35 * math.sin(2 * math.pi * 440.0 * i / FR) for i in range(pframes)]
    base_noise = noise(pframes, rng, 0.12)
    motif = [0.5 * (base_tone[i] + base_harm[i]) + base_noise[i] for i in range(pframes)]
    shift = pframes // 2
    left, right = [], []
    for i in range(n):
        left.append(motif[i % pframes])
        right.append(motif[(i + shift) % pframes])
    # 两端做极短淡入淡出,避免文件边界本身爆音(但不改变内部乐句周期)
    fade = FR // 200
    for i in range(fade):
        g = i / fade
        left[i] *= g
        right[i] *= g
        left[n - 1 - i] *= g
        right[n - 1 - i] *= g
    write_stereo_wav(out, left, right)


def gen_loud_tail(duration: float, out: str) -> None:
    """前半段平稳乐句,尾部 1.2s 整体响度翻倍,制造接缝前后电平突变。"""

    rng = Lcg(99173)
    n = int(duration * FR)
    period = 1.0
    pframes = int(period * FR)
    motif_l = [0.4 * math.sin(2 * math.pi * 174.0 * i / FR)
               + 0.1 * rng.next() for i in range(pframes)]
    motif_r = [0.4 * math.sin(2 * math.pi * 261.0 * i / FR)
               + 0.1 * rng.next() for i in range(pframes)]
    tail_start = n - int(1.2 * FR)
    left, right = [], []
    for i in range(n):
        gain = 2.0 if i >= tail_start else 1.0
        # 尾部增益 2.0 会产生越界样本,写 WAV 时被夹住,正好用于验证峰值溢出检查
        left.append(max(-1.0, min(1.0, gain * motif_l[i % pframes])))
        right.append(max(-1.0, min(1.0, gain * motif_r[i % pframes])))
    write_stereo_wav(out, left, right)


def gen_no_solution(duration: float, out: str) -> None:
    """非重复的滑音 + 扫频,任何重叠都失配;配合不可达目标时长使用。"""

    rng = Lcg(7051)
    n = int(duration * FR)
    left, right = [], []
    for i in range(n):
        f = 120.0 + 480.0 * (i / n)  # 单向滑音,周期处处不同
        env = 0.4 + 0.2 * math.sin(2 * math.pi * 0.7 * i / FR)
        left.append(env * math.sin(2 * math.pi * f * i / FR) + 0.05 * rng.next())
        right.append(env * math.sin(2 * math.pi * f * i / FR + 1.3) + 0.05 * rng.next())
    write_stereo_wav(out, left, right)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("-o", "--out-dir", default=os.path.join(os.path.dirname(__file__), "..", "samples", "generated"))
    ap.add_argument("--phrase-duration", type=float, default=6.4)
    ap.add_argument("--loud-duration", type=float, default=4.8)
    ap.add_argument("--nosolution-duration", type=float, default=2.0)
    args = ap.parse_args()
    out = os.path.abspath(args.out_dir)
    os.makedirs(out, exist_ok=True)
    jobs = [
        ("phrase.wav", gen_phrase, args.phrase_duration),
        ("loud_tail.wav", gen_loud_tail, args.loud_duration),
        ("no_solution.wav", gen_no_solution, args.nosolution_duration),
    ]
    for name, fn, dur in jobs:
        path = os.path.join(out, name)
        fn(dur, path)
        print(f"wrote {path} ({dur}s, {FR}Hz stereo 16-bit)")


if __name__ == "__main__":
    main()
