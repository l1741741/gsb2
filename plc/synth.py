"""确定性合成测试信号。

三类样例均无随机源，重复运行逐样本一致，便于把同一份丢包记录
复用到两种策略上做严格比较：

- :func:`pulse_signal`      孤立强脉冲 + 周期音，用来暴露很响的短声；
- :func:`periodic_signal`   连续周期声（带轻微颤音/抖幅）；
- :func:`speech_like_signal` 有停顿和强弱变化的类语音音节串。
"""

from __future__ import annotations

import math

from .wavio import SUPPORTED_RATES


def _check_rate(frame_rate: int) -> None:
    if frame_rate not in SUPPORTED_RATES:
        raise ValueError(
            f"frame_rate 须为 {SUPPORTED_RATES} 之一，实际为 {frame_rate}"
        )


def pulse_signal(
    frame_rate: int = 16000,
    duration_s: float = 2.4,
    base_freq: float = 300.0,
    pulse_period_s: float = 0.3,
) -> list[int]:
    """300 Hz 连续音上每 0.3 s 叠一个单样本强脉冲。

    单样本脉冲是“很响的短声”的最坏情况：若补音边界处理不当，
    会在缺口边缘重新制造出类似的大幅跳变。
    """
    _check_rate(frame_rate)
    n = int(frame_rate * duration_s)
    out = [0] * n
    pulse_every = int(frame_rate * pulse_period_s)
    pulse_index = pulse_every // 2
    for i in range(n):
        tone = 8000.0 * math.sin(2.0 * math.pi * base_freq * i / frame_rate)
        impulse = 30000.0 if i % pulse_every == pulse_index else 0.0
        value = tone + impulse
        out[i] = _clamp16(value)
    return out


def periodic_signal(
    frame_rate: int = 16000,
    duration_s: float = 2.4,
    base_freq: float = 220.0,
) -> list[int]:
    """连续周期声：220 Hz 正弦 + 4.5 Hz 颤音与 7 Hz 抖幅。"""
    _check_rate(frame_rate)
    n = int(frame_rate * duration_s)
    out = [0] * n
    phase = 0.0
    for i in range(n):
        t = i / frame_rate
        instant_freq = base_freq + 6.0 * math.sin(2.0 * math.pi * 4.5 * t)
        if i > 0:
            phase += 2.0 * math.pi * instant_freq / frame_rate
        amplitude = 12000.0 * (1.0 + 0.12 * math.sin(2.0 * math.pi * 7.0 * t))
        out[i] = _clamp16(amplitude * math.sin(phase))
    return out


def speech_like_signal(
    frame_rate: int = 16000, duration_s: float = 2.4
) -> list[int]:
    """类语音：周期性音节串，音节间有停顿、音节内有强弱起伏。

    每个 0.25 s 的音节由基频（110~155 Hz 随音节抬升）和二次谐波组成，
    包络为快起慢落；每 4 个音节后插入一个 0.2 s 停顿。
    """
    _check_rate(frame_rate)
    n = int(frame_rate * duration_s)
    out = [0] * n
    syllable_len = int(frame_rate * 0.25)
    pause_len = int(frame_rate * 0.2)
    cycle_len = 4 * syllable_len + pause_len

    for i in range(n):
        position = i % cycle_len
        syllable_index = position // syllable_len
        if syllable_index >= 4:
            out[i] = 0  # 停顿段
            continue

        within = position % syllable_len
        u = within / syllable_len
        # 快起慢落包络
        envelope = math.sin(math.pi * (u ** 0.7))
        # 音节级强弱变化
        stress = (0.75, 1.0, 0.85, 0.95)[syllable_index]

        t = i / frame_rate
        fundamental = 110.0 + 45.0 * (syllable_index / 3.0)
        phase = 2.0 * math.pi * fundamental * t
        voiced = math.sin(phase) + 0.35 * math.sin(2.0 * phase)
        out[i] = _clamp16(14000.0 * stress * envelope * voiced)
    return out


def _clamp16(value: float) -> int:
    if value >= 32767.0:
        return 32767
    if value <= -32768.0:
        return -32768
    return int(value + 0.5) if value >= 0 else int(value - 0.5)
