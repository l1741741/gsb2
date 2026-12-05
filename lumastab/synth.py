"""可重建的合成短片：周期闪变 + 保留阶跃 + 保留渐变 + 单框遮挡色块。

场景（320x180 @ 25fps，120 帧 = 4.8s，8 位 SDR）：
  三块静态展板面板（三个取样框各覆盖一块），另有一个深灰地面区域。
  全局亮度分量：
    1. 周期闪变：周期 8 帧的正弦灯具波动（贯穿全片，待抑制）
    2. 阶跃：第 48 帧人为调灯，整体阶跃（ranges.csv 声明 step，须保留）
    3. 渐变：第 72–86 帧缓慢线性调亮（声明 ramp，须保留）
    4. 镜头边界：第 96 帧切换（声明 shot，前后亮度不得互相拉动）
    5. 移动色块：第 24–40 帧只遮住 2 号框，1/3 号框仍有效（测遮挡鲁棒性）
    6. 亮部面板：面板 C 基准接近 255，闪变压暗后再修正会顶到亮部上限，
       用于检查裁切蒙版
"""

from __future__ import annotations

import csv
import json
import math
from fractions import Fraction
from pathlib import Path

from .ffutil import RawWriter

WIDTH, HEIGHT, FPS, N_FRAMES = 320, 180, 25, 120
STEP_FRAME = 48
RAMP_START, RAMP_END = 72, 86
SHOT_FRAME = 96
OCC_START, OCC_END = 24, 40

# 三块面板（取样框）与一块地面
PANELS = [
    {"name": "A", "rect": (20, 24, 90, 70), "base": (150, 110, 80)},
    {"name": "B", "rect": (125, 24, 90, 70), "base": (70, 130, 105)},
    # 基准接近 255：仅在闪变峰值被压到上限，用于检查裁切蒙版；
    # 不过分极端，保证低谷帧仍能作为有效取样框
    {"name": "C", "rect": (230, 24, 76, 70), "base": (226, 226, 226)},
]
GROUND = (32, 34, 40)
BLOCK_COLOR = (24, 92, 104)  # 深青色移动块：亮度远低于面板 B，且色相不同


def _global_level(frame: int) -> float:
    """不含闪变的人为亮度分量：阶跃 + 渐变，镜头前后各一套基准。"""
    if frame < SHOT_FRAME:
        level = 1.0
        if frame >= STEP_FRAME:
            level *= 1.18
        if RAMP_START <= frame <= RAMP_END:
            t = (frame - RAMP_START) / (RAMP_END - RAMP_START)
            level *= 1.0 + 0.12 * t
        return level
    # 镜头切到更暗的场景（独立基准）
    return 0.82


def _flicker(frame: int) -> float:
    """待抑制的周期闪变：±11%，周期 8 帧。"""
    return 1.0 + 0.11 * math.sin(2 * math.pi * frame / 8.0)


def _render_frame(frame: int) -> bytearray:
    buf = bytearray(WIDTH * HEIGHT * 3)
    level = _global_level(frame) * _flicker(frame)

    # 地面
    for y in range(HEIGHT):
        base = y * WIDTH * 3
        for x in range(WIDTH):
            off = base + x * 3
            buf[off], buf[off + 1], buf[off + 2] = GROUND

    for panel in PANELS:
        x0, y0, w, h = panel["rect"]
        br, bg, bb = panel["base"]
        for y in range(y0, y0 + h):
            for x in range(x0, x0 + w):
                off = (y * WIDTH + x) * 3
                buf[off] = min(255, int(br * level + 0.5))
                buf[off + 1] = min(255, int(bg * level + 0.5))
                buf[off + 2] = min(255, int(bb * level + 0.5))

    # 移动色块：只遮 B 面板（2 号框），全程从框内穿过
    if OCC_START <= frame <= OCC_END:
        t = (frame - OCC_START) / (OCC_END - OCC_START)
        bw, bh = 34, 44
        bx = int(130 + t * 50)   # B 面板 x∈[125,215)，色块始终在框内
        by = 32
        for y in range(by, min(by + bh, HEIGHT)):
            for x in range(bx, min(bx + bw, WIDTH)):
                off = (y * WIDTH + x) * 3
                buf[off], buf[off + 1], buf[off + 2] = BLOCK_COLOR
    return buf


def build_synth(out_dir: str | Path) -> dict:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    video = out_dir / "synth_input.mp4"
    boxes_csv = out_dir / "boxes.csv"
    ranges_csv = out_dir / "ranges.csv"
    truth_json = out_dir / "ground_truth.json"

    levels = [_global_level(f) for f in range(N_FRAMES)]
    flicks = [_flicker(f) for f in range(N_FRAMES)]

    with RawWriter(video, WIDTH, HEIGHT, Fraction(FPS),
                   pix_fmt="yuv444p", crf=8) as w:
        for f in range(N_FRAMES):
            w.write_frame(_render_frame(f))

    with open(boxes_csv, "w", newline="", encoding="utf-8") as fp:
        wr = csv.writer(fp)
        wr.writerow(["name", "x", "y", "w", "h"])
        for i, panel in enumerate(PANELS, 1):
            x0, y0, w, h = panel["rect"]
            wr.writerow([f"box{i}", x0, y0, w, h])

    with open(ranges_csv, "w", newline="", encoding="utf-8") as fp:
        wr = csv.writer(fp)
        wr.writerow(["start", "end", "type", "note"])
        wr.writerow([STEP_FRAME, STEP_FRAME, "step", "人为调灯阶跃，须保留"])
        wr.writerow([RAMP_START, RAMP_END, "ramp", "人为缓调亮度，须保留"])
        wr.writerow([SHOT_FRAME, SHOT_FRAME, "shot", "镜头切换，前后不互相拉动"])

    truth = {
        "width": WIDTH, "height": HEIGHT, "fps": FPS, "n_frames": N_FRAMES,
        "flicker_period_frames": 8,
        "flicker_amplitude": 0.11,
        "step_frame": STEP_FRAME,
        "ramp": [RAMP_START, RAMP_END],
        "shot_frame": SHOT_FRAME,
        "occlusion_frames": [OCC_START, OCC_END],
        "occluded_box": "box2",
        "global_level": levels,
        "flicker": flicks,
        "panels": PANELS,
    }
    truth_json.write_text(
        json.dumps(truth, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return {
        "video": str(video),
        "boxes": str(boxes_csv),
        "ranges": str(ranges_csv),
        "truth": str(truth_json),
    }
