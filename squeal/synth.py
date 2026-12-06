"""合成带标注的测试录音。

生成一段双声道 16 位 WAV,固定包含四类声纹,与需求 6 对应:

1. 带谐波的键盘长音(基频 + 2/3 次谐波,双声道,稳定);
2. 一左一右时间错开的缓慢漂频尖声(单声道各自出现);
3. 两次频率接近但间隔较长的尖声(应被拆成两条声纹);
4. 低电平背景噪声与偶发宽带瞬态,保证门限不是在静音上空跑。

随机源固定种子,重复运行样本完全一致,便于验收比对。
"""

from __future__ import annotations

import math
import random
from dataclasses import dataclass

from .wavio import write_wav


@dataclass(frozen=True)
class GroundTruth:
    """合成录音里每个事件的已知答案(验收比对用)。"""

    name: str
    start: float
    end: float
    channels: tuple[int, ...]
    freq_min: float
    freq_max: float
    expect_labels: tuple[str, ...]


def _ramp(n: int, sr: int, ramp_ms: float = 10.0) -> list[float]:
    ramp = max(1, int(sr * ramp_ms / 1000.0))
    env = [1.0] * n
    for i in range(min(ramp, n)):
        env[i] = i / ramp
        env[n - 1 - i] = min(env[n - 1 - i], i / ramp)
    return env


def _tone(sr: int, start: float, dur: float, freq_fn, amp: float) -> list[float]:
    n = int(sr * dur)
    env = _ramp(n, sr)
    out = [0.0] * n
    phase = 0.0
    for i in range(n):
        t = i / sr
        freq = freq_fn(t)
        phase += 2.0 * math.pi * freq / sr
        out[i] = amp * env[i] * math.sin(phase)
    return out


def _add(dst: list[float], src: list[float], offset: int) -> None:
    for i, v in enumerate(src):
        pos = offset + i
        if 0 <= pos < len(dst):
            dst[pos] += v


def _quantize(channel: list[float]) -> list[int]:
    out = [0] * len(channel)
    for i, v in enumerate(channel):
        v = max(-1.0, min(1.0, v))
        out[i] = int(round(v * 32767))
    return out


def build_demo_signals(sr: int = 48000) -> tuple[tuple[list[int], list[int]], list[GroundTruth]]:
    """返回 (双声道 16 位整数数据, 已知答案列表)。总时长约 14 秒。"""
    total = 14.0
    n = int(sr * total)
    left = [0.0] * n
    right = [0.0] * n
    rng = random.Random(48600)

    # 背景: 低电平白噪声 + 缓慢起伏,模拟排练底噪。
    for i in range(n):
        wobble = 0.6 + 0.4 * math.sin(2 * math.pi * 0.7 * i / sr)
        noise = rng.uniform(-1.0, 1.0) * 0.008 * wobble
        left[i] += noise
        right[i] += noise

    # 三个宽带瞬态(鼓点式),验证窄带门限不会把它们框进来。
    for hit_t in (1.2, 6.8, 10.9):
        start = int(hit_t * sr)
        length = int(0.04 * sr)
        for i in range(length):
            decay = math.exp(-i / (sr * 0.008))
            v = 0.35 * decay * rng.uniform(-1.0, 1.0)
            _add(left, [v], start + i)
            _add(right, [v], start + i)

    truth: list[GroundTruth] = []

    # 1) 谐波长音 2.0-4.6s,基频 880,双声道。
    h_start, h_dur = 2.0, 2.6
    for amp, mult in ((0.22, 1.0), (0.11, 2.0), (0.06, 3.0)):
        part = _tone(sr, h_start, h_dur, lambda t, m=mult: 880.0 * m, amp)
        _add(left, part, int(h_start * sr))
        _add(right, part, int(h_start * sr))
    truth.append(
        GroundTruth("harmonic-long-tone", h_start, h_start + h_dur, (0, 1),
                    880.0, 880.0, ("harmonic", "steady"))
    )

    # 2a) 左声道漂频尖声 5.6-7.6s,2200 -> 2650 Hz。
    l_start, l_dur = 5.6, 2.0
    glide_l = _tone(
        sr, l_start, l_dur,
        lambda t: 2200.0 + 450.0 * (t / l_dur), 0.18,
    )
    _add(left, glide_l, int(l_start * sr))
    truth.append(
        GroundTruth("left-drifting-squeal", l_start, l_start + l_dur, (0,),
                    2200.0, 2650.0, ("drifting",))
    )

    # 2b) 右声道漂频尖声 8.3-10.3s,2650 -> 2200 Hz,与左声错开。
    r_start, r_dur = 8.3, 2.0
    glide_r = _tone(
        sr, r_start, r_dur,
        lambda t: 2650.0 - 450.0 * (t / r_dur), 0.18,
    )
    _add(right, glide_r, int(r_start * sr))
    truth.append(
        GroundTruth("right-drifting-squeal", r_start, r_start + r_dur, (1,),
                    2200.0, 2650.0, ("drifting",))
    )

    # 3) 两次同频、间隔 0.9s 的尖声(间隔远超 max_gap,必须拆开)。
    for k, s_start in enumerate((11.2, 12.8)):
        s_dur = 0.55
        part = _tone(sr, s_start, s_dur, lambda t: 3300.0, 0.16)
        _add(left, part, int(s_start * sr))
        _add(right, part, int(s_start * sr))
        truth.append(
            GroundTruth(f"close-pair-{k + 1}", s_start, s_start + s_dur, (0, 1),
                        3300.0, 3300.0, ("steady",))
        )

    data = (_quantize(left), _quantize(right))
    return data, truth


def write_demo_wav(path: str, sr: int = 48000) -> list[GroundTruth]:
    """生成样例 WAV 并落盘,返回已知答案。"""
    (left, right), truth = build_demo_signals(sr)
    write_wav(path, sr, (left, right))
    return truth


def demo_reference_text() -> str:
    """与样例配套的乐器试音参考(把谐波长音标成键盘试音)。"""
    return (
        "# 乐器试音参考: 起点(s) 终点(s) 下限(Hz) 上限(Hz) 说明\n"
        "2.0 4.6 700 3000 键盘试音-长音\n"
    )
