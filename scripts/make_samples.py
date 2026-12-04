#!/usr/bin/env python3
"""生成 duckmix 演示/验证用的小样 WAV（纯标准库，确定性合成）。

运行:  python3 scripts/make_samples.py

产物（全部 44.1 kHz / 16-bit PCM）:
  samples/ambient.wav         立体声底声：稳态环境床 + 两个提示音（免压低候选）
  samples/dialogue_neg.wav    开头有会被负偏移裁掉的标记音，后接主语段
  samples/dialogue_pause.wav  一个长语段中间夹 0.12s 短停顿（< 保持时长）
  samples/dialogue_resume.wav 两段话，间隔足以解除保持，但第二段在回升途中进入
  samples/dialogue_cross.wav  一个长语段跨过两个提示音区间
  samples/dialogue_hot.wav    接近满幅的对白，用于验证混音削波计数与饱和不回绕

时间设计与 scripts/verify_samples.py 的用例参数对应（见该文件 CASES）。
"""

from __future__ import annotations

import array
import math
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from duckmix.wavio import write_wav  # noqa: E402

SR = 44100
OUT_DIR = os.path.join(ROOT, "samples")


def zero_ch(n: int) -> "array.array":
    return array.array("d", [0.0]) * n


def add_tone(
    ch: "array.array",
    sr: int,
    start_sec: float,
    dur_sec: float,
    freq: float,
    amp: float,
    *,
    fade_sec: float = 0.015,
    phase: float = 0.0,
) -> None:
    """在单声道数组的 [start, start+dur) 上叠加带淡入淡出的正弦音。"""
    n = len(ch)
    i0 = max(0, int(round(start_sec * sr)))
    i1 = min(n, int(round((start_sec + dur_sec) * sr)))
    fade = max(1, int(round(fade_sec * sr)))
    for i in range(i0, i1):
        u = i - i0
        env = 1.0
        if u < fade:
            env = u / fade
        elif i1 - i - 1 < fade:
            env = (i1 - i - 1) / fade
        t = i / sr
        ch[i] += amp * env * math.sin(2.0 * math.pi * freq * t + phase)


def speech_like(
    n: int,
    sr: int,
    *,
    f0: float = 170.0,
    mod_hz: float = 5.0,
    amp: float = 0.5,
    start_sec: float = 0.0,
    dur_sec: float | None = None,
    fade_sec: float = 0.02,
) -> "array.array":
    """生成类似语音节奏的调幅谐波音（确定性，无外部素材）。"""
    ch = zero_ch(n)
    if dur_sec is None:
        dur_sec = n / sr - start_sec
    i0 = max(0, int(round(start_sec * sr)))
    i1 = min(n, int(round((start_sec + dur_sec) * sr)))
    fade = max(1, int(round(fade_sec * sr)))
    for i in range(i0, i1):
        u = i - i0
        env = 1.0
        if u < fade:
            env = u / fade
        elif i1 - i - 1 < fade:
            env = (i1 - i - 1) / fade
        t = i / sr
        # 基频 + 二次谐波，慢速调幅模拟音节起伏；调幅谷值仍高于进入阈值裕量
        syll = 0.72 + 0.28 * math.sin(2.0 * math.pi * mod_hz * t + 0.6)
        carrier = 0.8 * math.sin(2.0 * math.pi * f0 * t) + \
            0.2 * math.sin(2.0 * math.pi * 2.0 * f0 * t + 0.4)
        ch[i] = amp * env * syll * carrier
    return ch


def build_ambient() -> None:
    n = int(6.5 * SR)
    left = zero_ch(n)
    right = zero_ch(n)

    # 确定性 LCG 白噪声 -> 棕噪声环境床，左右略有差异；加 55/110Hz 低频嗡声
    seed = 20261205
    last_l = 0.0
    last_r = 0.0
    for i in range(n):
        seed = (1103515245 * seed + 12345) & 0x7FFFFFFF
        white = (seed / 0x7FFFFFFF) * 2.0 - 1.0
        last_l = 0.995 * last_l + 0.05 * white
        last_r = 0.994 * last_r + 0.052 * white
        t = i / SR
        hum = 0.05 * math.sin(2 * math.pi * 55 * t) + \
            0.022 * math.sin(2 * math.pi * 110 * t + 0.7)
        drift_l = 0.012 * math.sin(2 * math.pi * 0.7 * t)
        drift_r = 0.012 * math.sin(2 * math.pi * 0.9 * t + 1.3)
        left[i] = 0.10 * last_l + hum + drift_l
        right[i] = 0.10 * last_r + hum + drift_r

    # 两个必须原样听到的提示音（免压低区间围绕它们标注）
    add_tone(left, SR, 3.00, 0.80, 1320.0, 0.45, fade_sec=0.015)
    add_tone(right, SR, 3.00, 0.80, 1320.0, 0.45, fade_sec=0.015, phase=0.1)
    add_tone(left, SR, 4.70, 0.40, 1568.0, 0.45, fade_sec=0.015)
    add_tone(right, SR, 4.70, 0.40, 1568.0, 0.45, fade_sec=0.015, phase=0.1)

    write_wav(os.path.join(OUT_DIR, "ambient.wav"), SR, [left, right])
    print("wrote samples/ambient.wav  (stereo, 6.50s, bed + cues @3.00-3.80 / 4.70-5.10)")


def build_dialogue_neg() -> None:
    n = int(2.5 * SR)
    ch = zero_ch(n)
    # 头部标记音 [0, 0.25]：offset=-0.9 时整体落到输出坐标 [-0.9,-0.65]，被裁掉
    add_tone(ch, SR, 0.00, 0.25, 880.0, 0.5, fade_sec=0.005)
    # 主语段 [0.90, 2.30]：offset=-0.9 后位于输出 [0.00, 1.40]
    main = speech_like(n, SR, f0=170.0, mod_hz=5.0, amp=0.5,
                       start_sec=0.90, dur_sec=1.40, fade_sec=0.02)
    for i, v in enumerate(main):
        ch[i] += v
    write_wav(os.path.join(OUT_DIR, "dialogue_neg.wav"), SR, [ch])
    print("wrote samples/dialogue_neg.wav  (mono 2.50s; head marker 0-0.25, main 0.90-2.30)")


def build_dialogue_pause() -> None:
    n = int(4.0 * SR)
    ch = zero_ch(n)
    a = speech_like(n, SR, f0=170.0, mod_hz=5.0, amp=0.5,
                    start_sec=0.60, dur_sec=1.20, fade_sec=0.012)   # [0.60,1.80]
    b = speech_like(n, SR, f0=190.0, mod_hz=5.5, amp=0.5,
                    start_sec=1.92, dur_sec=1.48, fade_sec=0.012)   # [1.92,3.40]
    for i in range(n):
        ch[i] = a[i] + b[i]
    write_wav(os.path.join(OUT_DIR, "dialogue_pause.wav"), SR, [ch])
    print("wrote samples/dialogue_pause.wav  (mono 4.00s; short pause 1.80-1.92 = 0.12s)")


def build_dialogue_resume() -> None:
    n = int(5.0 * SR)
    ch = zero_ch(n)
    a = speech_like(n, SR, f0=170.0, mod_hz=5.0, amp=0.5,
                    start_sec=0.80, dur_sec=1.20, fade_sec=0.015)   # [0.80,2.00]
    b = speech_like(n, SR, f0=200.0, mod_hz=6.0, amp=0.5,
                    start_sec=2.75, dur_sec=1.85, fade_sec=0.015)   # [2.75,4.60]
    for i in range(n):
        ch[i] = a[i] + b[i]
    write_wav(os.path.join(OUT_DIR, "dialogue_resume.wav"), SR, [ch])
    print("wrote samples/dialogue_resume.wav  (mono 5.00s; gap 2.00-2.75, resume mid-release)")


def build_dialogue_cross() -> None:
    n = int(6.0 * SR)
    ch = speech_like(n, SR, f0=165.0, mod_hz=4.2, amp=0.5,
                     start_sec=0.80, dur_sec=4.60, fade_sec=0.02)  # [0.80,5.40]
    write_wav(os.path.join(OUT_DIR, "dialogue_cross.wav"), SR, [ch])
    print("wrote samples/dialogue_cross.wav  (mono 6.00s; speech 0.80-5.40 crosses both cues)")


def build_dialogue_hot() -> None:
    """削波夹具：满幅低频音，周期 400 样本（110.25Hz），峰值恰好落在整数样本 ±1。

    源文件自身的峰值会被 16-bit 写出饱和到轨；与底声相加后混音必然大量超限，
    用于验证管线的削波计数与「饱和而非整数回绕」。
    """
    n = int(3.0 * SR)
    ch = zero_ch(n)
    i0 = int(0.50 * SR)
    i1 = int(2.50 * SR)
    period = 400  # 44100/400 = 110.25 Hz；i=100+400k 处 sin 恰为 ±1
    fade = max(1, int(0.02 * SR))
    for i in range(i0, i1):
        u = i - i0
        env = 1.0
        if u < fade:
            env = u / fade
        elif i1 - i - 1 < fade:
            env = (i1 - i - 1) / fade
        ch[i] = env * math.sin(2.0 * math.pi * i / period)
    write_wav(os.path.join(OUT_DIR, "dialogue_hot.wav"), SR, [ch])
    print("wrote samples/dialogue_hot.wav  (mono 3.00s; full-scale 110.25Hz tone 0.50-2.50)")


def main() -> int:
    os.makedirs(OUT_DIR, exist_ok=True)
    build_ambient()
    build_dialogue_neg()
    build_dialogue_pause()
    build_dialogue_resume()
    build_dialogue_cross()
    build_dialogue_hot()
    print(f"\n小样已生成到 {OUT_DIR}")
    print("下一步: python3 scripts/verify_samples.py")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
