"""生成题目要求的三段式 24 位立体声自检样片。

时间结构（默认 48 kHz，总时长 4.6 s，共 220800 帧）：

1. ``tail``   [0, 2.0s)  衰减正弦 440 Hz，左右完全相同（双单声道）。
   振幅以 16 位 LSB 为单位从 8 LSB 指数衰减到约 0.4 LSB
   （``A(t)=8·exp(-3t/T)``），会在约 1.39 s 处穿过 1 LSB。
   直接截位/舍入时尾部出现可见（可听）阶梯；左右输入相同，
   可用来核对「无抖动时左右误差相关≈1，独立抖动时≈0」。
2. ``silence`` [2.0s, 2.6s)  双声道精确静音（全零），用于核对底噪与
   零输入行为：round/trunc 输出全零；TPDF 在静音上产生 ±1 LSB 抖动。
3. ``right_full`` [2.6s, 4.6s)  仅右声道 50 Hz 满幅正弦（峰值贴近
   24 位正满幅码 2^23-1），左声道保持零。低频保证每个周期的采样峰
   足够接近真实峰值，从而在 16 位转换时产生确定的正幅饱和计数；
   左声道削顶数恒为 0。改变前置增益后右声道削顶数显著增加。

同时写出 ``<out>.sections.json`` 记录各段精确帧范围，方便用
``--window`` 按同一采样窗回查统计与误差 WAV。
"""
from __future__ import annotations

import json
import math
import os

from .wavio import write_s24_wav

TAIL_SECONDS = 2.0
SILENCE_SECONDS = 0.6
RIGHT_SECONDS = 2.0
TAIL_FREQ_HZ = 440.0
RIGHT_FREQ_HZ = 50.0
TAIL_START_LSB16 = 8.0
TAIL_DECAY_RATE = 3.0  # A = A0 * exp(-decay * t / T)
S24_MAX_POS = (1 << 23) - 1
S24_MIN_NEG = -(1 << 23)


def section_ranges(sample_rate: int) -> dict:
    n_tail = int(round(TAIL_SECONDS * sample_rate))
    n_sil = int(round(SILENCE_SECONDS * sample_rate))
    n_right = int(round(RIGHT_SECONDS * sample_rate))
    return {
        "tail": {
            "start_frame": 0,
            "end_frame": n_tail,
            "start_sec": 0.0,
            "end_sec": TAIL_SECONDS,
            "description": "440Hz 衰减正弦，左右相同，振幅 8→约0.4 个 16 位 LSB",
        },
        "silence": {
            "start_frame": n_tail,
            "end_frame": n_tail + n_sil,
            "start_sec": TAIL_SECONDS,
            "end_sec": TAIL_SECONDS + SILENCE_SECONDS,
            "description": "双声道精确静音",
        },
        "right_full": {
            "start_frame": n_tail + n_sil,
            "end_frame": n_tail + n_sil + n_right,
            "start_sec": TAIL_SECONDS + SILENCE_SECONDS,
            "end_sec": TAIL_SECONDS + SILENCE_SECONDS + RIGHT_SECONDS,
            "description": "仅右声道 50Hz 近满幅正弦，左声道静音",
        },
        "total_frames": n_tail + n_sil + n_right,
    }


def build_fixture_interleaved(sample_rate: int = 48000) -> list[int]:
    ranges = section_ranges(sample_rate)
    n = ranges["total_frames"]
    left = [0] * n
    right = [0] * n

    # 段 1：衰减正弦（左右相同）。码域振幅 A_lsb（16 位 LSB）换算到
    # 24 位整数码：x24 = A_lsb * 2^23 / 2^15 = A_lsb * 256。
    tail_end = ranges["tail"]["end_frame"]
    for k in range(tail_end):
        t = k / sample_rate
        amp_lsb = TAIL_START_LSB16 * math.exp(-TAIL_DECAY_RATE * (t / TAIL_SECONDS))
        v = amp_lsb * 256.0 * math.sin(2.0 * math.pi * TAIL_FREQ_HZ * t)
        code = int(round(v))
        if code > S24_MAX_POS:
            code = S24_MAX_POS
        elif code < S24_MIN_NEG:
            code = S24_MIN_NEG
        left[k] = code
        right[k] = code

    # 段 2 保持全零。

    # 段 3：仅右声道近满幅 50 Hz 正弦；峰值按 2^23 归一化并钳到
    # 24 位有符号范围（正峰可能取到 8388607）。
    rf = ranges["right_full"]
    for k in range(rf["start_frame"], rf["end_frame"]):
        t = (k - rf["start_frame"]) / sample_rate
        v = (1 << 23) * math.sin(2.0 * math.pi * RIGHT_FREQ_HZ * t)
        code = int(round(v))
        if code > S24_MAX_POS:
            code = S24_MAX_POS
        elif code < S24_MIN_NEG:
            code = S24_MIN_NEG
        right[k] = code

    interleaved: list[int] = []
    for i in range(n):
        interleaved.append(left[i])
        interleaved.append(right[i])
    return interleaved


def write_fixture(out_path: str, sample_rate: int = 48000) -> dict:
    """生成样片 WAV 与同名 .sections.json 段表，返回段表。"""
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    samples = build_fixture_interleaved(sample_rate)
    write_s24_wav(out_path, sample_rate, 2, samples)

    ranges = section_ranges(sample_rate)
    sidecar = {
        "tool": "dither16.make-fixture",
        "wav": os.path.basename(out_path),
        "sample_rate": sample_rate,
        "channels": 2,
        "sampwidth": 3,
        "channel_order": ["left", "right"],
        "sections": ranges,
        "checks": {
            "cross_block": "对该 WAV 用 convert --block-size 1/7/4096 转换，输出应逐样本一致",
            "lr_correlation": "在 tail 窗(0:tail.end)内，round 误差左右相关≈1；tpdf/efb 独立种子序列相关≈0",
            "clip_counts": "全片 round 0dB 时左声道削顶=0，右声道>0；--gain-db +12 右声道削顶显著增多",
        },
    }
    sidecar_path = out_path + ".sections.json"
    with open(sidecar_path, "w", encoding="utf-8") as f:
        json.dump(sidecar, f, ensure_ascii=False, indent=2)
    return sidecar
