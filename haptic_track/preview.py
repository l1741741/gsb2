"""音响预览模拟音轨：把归一化控制值调制成可听的低频载波 WAV。

预览轨与源音频**等采样率、等采样数（等时长）**，可与原声同时回放对拍。
控制网格点在源采样域做线性插值；首尾加 5ms 淡入淡出避免切削爆音
（仅影响预览音轨，不影响 control.csv 的数值）。
流式生成 16-bit PCM，不在内存里保留整轨浮点列表。
"""

from __future__ import annotations

import array
import math
import wave
from pathlib import Path


def render_preview_wav(
    path: str | Path,
    *,
    sample_rate: int,
    n_samples: int,
    anchors: list[int],
    control: list[float],
    carrier_hz: float = 100.0,
    gain: float = 0.75,
    fade_ms: float = 5.0,
) -> Path:
    if carrier_hz <= 0 or carrier_hz >= sample_rate / 2:
        raise ValueError(f"载波频率无效: {carrier_hz} Hz（需 0 < f < {sample_rate / 2}）")
    k_n = len(control)
    if k_n != len(anchors):
        raise ValueError("anchors 与 control 长度不一致")

    path = Path(path)
    phase_inc = 2.0 * math.pi * carrier_hz / sample_rate
    fade_n = min(n_samples // 2, max(1, int(round(fade_ms * sample_rate / 1000.0))))

    pcm = array.array("h")
    append = pcm.append
    ptr = 0
    phase = 0.0
    last_anchor = anchors[-1]

    for i in range(n_samples):
        while ptr + 1 < k_n and anchors[ptr + 1] <= i:
            ptr += 1
        if i >= last_anchor or ptr >= k_n - 1:
            c = control[-1]
        else:
            a0 = anchors[ptr]
            a1 = anchors[ptr + 1]
            frac = (i - a0) / (a1 - a0) if a1 > a0 else 0.0
            c = control[ptr] * (1.0 - frac) + control[ptr + 1] * frac

        env = c * gain
        if i < fade_n:
            env *= (i + 1) / fade_n
        elif i >= n_samples - fade_n:
            env *= (n_samples - i) / fade_n

        v = env * math.sin(phase)
        if v > 1.0:
            v = 1.0
        elif v < -1.0:
            v = -1.0
        append(int(round(v * 32767.0)))

        phase += phase_inc
        if phase >= 2.0 * math.pi:
            phase -= 2.0 * math.pi

    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm.tobytes())
    return path
