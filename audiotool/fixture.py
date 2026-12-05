"""生成自带的短测试 WAV：中置、仅左、非整窗反相、两路静音。

四段长度都刻意不整除默认分析窗（2048 样本），用于验证“非整窗”定位。
同时输出 JSON 侧车文件，记录每段边界与首末样本、折叠能量的理论值，
供测试与人工核对报告定位使用。
"""
from __future__ import annotations

import json
import math
import os
from array import array

from .wavio import WavData, write_wav

SAMPLE_RATE = 48000

# (名称, 样本数, 频率 Hz, 幅度, 类型)
SECTIONS = [
    ("center",        5000, 440.0, 0.5, "center"),       # 中置：L == R
    ("left_only",     3000, 660.0, 0.6, "left_only"),    # 只在左边：R == 0
    ("inverse",      19999, 880.0, 0.4, "inverse"),      # 全反相：R == -L，长度非整窗
    ("silence",       2500, 220.0, 0.0, "silence"),      # 两路静音
]
PHASE = math.pi / 4.0  # 让首样本非零，便于首末采样核对


def build_fixture() -> tuple[WavData, dict]:
    total = sum(s[1] for s in SECTIONS)
    left = array("d", [0.0]) * total
    right = array("d", [0.0]) * total

    meta = {"sample_rate": SAMPLE_RATE, "total_frames": total, "sections": []}
    cursor = 0
    for name, length, freq, amp, kind in SECTIONS:
        start, end = cursor, cursor + length
        for i in range(start, end):
            v = amp * math.sin(2.0 * math.pi * freq * (i / SAMPLE_RATE) + PHASE)
            if kind == "center":
                left[i] = right[i] = v
            elif kind == "left_only":
                left[i], right[i] = v, 0.0
            elif kind == "inverse":
                left[i], right[i] = v, -v
            else:  # silence
                left[i] = right[i] = 0.0

        # 理论首末样本与折叠能量（fold = (L+R)/2 的 RMS²）
        def tone_at(idx: int) -> float:
            return amp * math.sin(2.0 * math.pi * freq * (idx / SAMPLE_RATE) + PHASE)

        first_l, first_r = left[start], right[start]
        last_l, last_r = left[end - 1], right[end - 1]
        # 用实际离散样本计算精确能量（短正弦不满足整周期，连续近似 amp²/2 不成立）
        tone_power = sum(tone_at(i) ** 2 for i in range(start, end)) / length
        if kind == "center":       # fold = tone
            fold_power = tone_power
        elif kind == "left_only":  # fold = tone/2
            fold_power = tone_power / 4.0
        elif kind == "inverse":    # fold = 0
            fold_power = 0.0
        else:  # silence
            fold_power = 0.0
        fold_db = None if fold_power <= 0.0 else 10.0 * math.log10(fold_power)

        meta["sections"].append({
            "name": name, "kind": kind, "start": start, "end": end,
            "frames": length, "freq_hz": freq, "amplitude": amp,
            "first_sample": {"left": first_l, "right": first_r},
            "last_sample": {"left": last_l, "right": last_r},
            "expected_first_value": tone_at(start),
            "expected_last_value": tone_at(end - 1),
            "fold_power": fold_power,
            "fold_dbfs": fold_db,
            "aligns_to_window_2048": (length % 2048 == 0),
        })
        cursor = end

    wav = WavData(channels=[left, right], sample_rate=SAMPLE_RATE,
                  sample_width=2, is_float=False)
    return wav, meta


def write_fixture(out_dir: str) -> dict:
    os.makedirs(out_dir, exist_ok=True)
    wav, meta = build_fixture()
    wav_path = os.path.join(out_dir, "fixture_stereo.wav")
    info = write_wav(wav_path, wav)
    meta_path = os.path.join(out_dir, "fixture_stereo.meta.json")
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    return {"wav": wav_path, "meta": meta_path, "write_info": info, "meta_data": meta}
