"""内置合成演示音频 + 毫秒标记表。

合成内容（10 秒、44.1 kHz、立体声双单声道）：
  * 0.20–1.60s  5 个 1.5kHz 高频点击（低频带通应几乎不响应）
  * 2.20–6.20s  连续 55Hz 强低音（触发持续强 -> 超时停顿；中间有禁止区）
  * 6.7–9.8s    三段断续 55Hz 低音（每段 < max_hold，不触发停顿）
标记表 demo_markers.csv：
  * M1 @0.70s 手工脉冲，落在高频点击之间、无低频证据 -> manual_only
  * F1 4.10–4.90s 连续低音中间的禁止区
  * M2 @4.40s 手工脉冲（强度 1.0）完全落在禁止区内 -> 被压制并报告
  * M3 @5.30s 手工脉冲叠在连续低音上 -> audio+manual，max 只算一次
"""

from __future__ import annotations

import math
from pathlib import Path

from .wavio import write_stereo_pcm16

DEMO_SR = 44100
DEMO_DURATION_S = 10.0

CLICK_TIMES_MS = [200, 550, 900, 1250, 1600]
CONT_BASS = (2200.0, 6200.0, 55.0, 0.9)          # start_ms, end_ms, freq, amp
INTERMITTENT_BASS = [(6700.0, 7400.0), (7900.0, 8600.0), (9100.0, 9800.0)]

DEMO_MARKER_CSV = """\
time_ms,duration_ms,kind,intensity,label
700,150,pulse,0.75,manual_only_between_high_clicks
4400,300,pulse,1.0,manual_pulse_inside_forbidden
5300,450,pulse,0.85,manual_pulse_over_continuous_bass
4100,800,forbid,,forbid_zone_mid_continuous_bass
"""


def _add_tone(buf, sr: int, t0_ms: float, t1_ms: float, freq: float,
              amp: float, fade_ms: float = 20.0, harmonic: float = 0.0) -> None:
    n = len(buf)
    i0 = max(0, int(round(t0_ms / 1000.0 * sr)))
    i1 = min(n, int(round(t1_ms / 1000.0 * sr)))
    fi = max(1, int(round(fade_ms / 1000.0 * sr)))
    for i in range(i0, i1):
        t = i / sr
        env = 1.0
        if i - i0 < fi:
            env *= (i - i0 + 1) / fi
        if i1 - i < fi:
            env *= (i1 - i) / fi
        v = amp * math.sin(2.0 * math.pi * freq * t)
        if harmonic:
            v += amp * harmonic * math.sin(2.0 * math.pi * freq * 2.0 * t)
        buf[i] += env * v


def _add_click(buf, sr: int, t_ms: float, freq: float = 1500.0,
               amp: float = 0.5, tau_ms: float = 3.0, length_ms: float = 14.0) -> None:
    n = len(buf)
    i0 = int(round(t_ms / 1000.0 * sr))
    length = int(round(length_ms / 1000.0 * sr))
    tau = tau_ms / 1000.0
    for j in range(length):
        i = i0 + j
        if i >= n:
            break
        t = i / sr
        env = math.exp(-(j / sr) / tau)
        buf[i] += amp * env * math.sin(2.0 * math.pi * freq * t)


def synthesize_demo(sr: int = DEMO_SR, duration_s: float = DEMO_DURATION_S):
    """返回 (left, right) 两个 list[float]，双单声道（内容相同）。"""
    n = int(round(sr * duration_s))
    left = [0.0] * n
    for t_ms in CLICK_TIMES_MS:
        _add_click(left, sr, float(t_ms))
    t0, t1, freq, amp = CONT_BASS
    _add_tone(left, sr, t0, t1, freq, amp, fade_ms=25.0, harmonic=0.18)
    for a, b in INTERMITTENT_BASS:
        _add_tone(left, sr, a, b, freq, 0.85, fade_ms=15.0, harmonic=0.12)
    right = list(left)  # 双单声道；声道选择能力由单元测试用独立立体声文件覆盖
    return left, right


def write_demo_inputs(outdir: str | Path, *, sr: int = DEMO_SR,
                      duration_s: float = DEMO_DURATION_S) -> tuple[Path, Path]:
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    audio_path = out / "demo_audio.wav"
    markers_path = out / "demo_markers.csv"
    left, right = synthesize_demo(sr=sr, duration_s=duration_s)
    write_stereo_pcm16(audio_path, sr, left, right)
    markers_path.write_text(DEMO_MARKER_CSV, encoding="utf-8")
    return audio_path, markers_path
