#!/usr/bin/env python3
"""make_demo — 生成可重建的双声道测试样本与配套选区文件.

样本内容(确定性, 固定随机种子, 重复运行逐样本一致):
  * 贯穿全片的持续音: 220Hz + 550Hz 正弦(两个声道都有)
  * 窄带短响(模拟拖椅子): 1800-2600Hz 带通噪声, 两段
      - 0.00-0.25s  触及文件起点, 验证边界选区
      - 1.15-1.45s  中段, L 声道更响
用法: python make_demo.py [输出目录]
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from scipy import signal
from scipy.io import wavfile

SR = 44100
DURATION = 4.0
BURST_LO, BURST_HI = 1800.0, 2600.0  # 窄带短响落在两个频点之间


def band_noise(rng: np.random.Generator, n: int, lo: float, hi: float) -> np.ndarray:
    """lo-hi Hz 的带通噪声."""
    white = rng.standard_normal(n)
    sos = signal.butter(6, [lo, hi], btype="bandpass", fs=SR, output="sos")
    out = signal.sosfilt(sos, white)
    return out / np.max(np.abs(out))


def apply_edges(x: np.ndarray, sr: int, edge_s: float = 0.005) -> np.ndarray:
    """首尾 5ms 升余弦, 避免爆点."""
    m = int(edge_s * sr)
    env = np.ones(len(x))
    r = 0.5 - 0.5 * np.cos(np.pi * np.arange(m) / m)
    env[:m] = r
    env[-m:] = r[::-1]
    return x * env


def build() -> np.ndarray:
    n = int(SR * DURATION)
    t = np.arange(n) / SR
    rng = np.random.default_rng(20261206)

    left = 0.25 * np.sin(2 * np.pi * 220.0 * t) + 0.12 * np.sin(2 * np.pi * 550.0 * t)
    right = left.copy()

    def add_burst(t0: float, t1: float, amp_l: float, amp_r: float) -> None:
        i0, i1 = int(t0 * SR), int(t1 * SR)
        burst = apply_edges(band_noise(rng, i1 - i0, BURST_LO, BURST_HI), SR)
        left[i0:i1] += amp_l * burst
        right[i0:i1] += amp_r * burst

    add_burst(0.00, 0.25, 0.45, 0.30)   # 触及文件起点
    add_burst(1.15, 1.45, 0.50, 0.20)   # 中段, L 更响

    stereo = np.stack([left, right], axis=1)
    peak = np.max(np.abs(stereo))
    if peak > 0.98:
        stereo *= 0.98 / peak
    return np.rint(stereo * 32767).astype(np.int16)


SELECTIONS = """\
# t0 t1 f_lo f_hi atten_db t_ramp f_ramp channels [label]
# 起点的窄带短响: 选区左边界贴着文件开头
0.000 0.300 1500 3000 30 0.050 200 both 起点刮擦
# 中段短响: 两个选区部分重叠, 重叠处衰减量相加(乘法组合, 与次序无关)
1.140 1.460 1700 2700 24 0.040 200 both 中段刮擦
1.200 1.400 1900 2500 12 0.030 150 L 中段刮擦加强
"""


def main() -> None:
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).parent / "demo"
    out_dir.mkdir(parents=True, exist_ok=True)
    wav_path = out_dir / "demo_chair.wav"
    wavfile.write(wav_path, SR, build())
    sel_path = out_dir / "demo_selections.txt"
    sel_path.write_text(SELECTIONS, encoding="utf-8")
    print(f"样本 {wav_path}  ({SR}Hz 立体声 {DURATION}s, int16)")
    print(f"选区 {sel_path}")


if __name__ == "__main__":
    main()
