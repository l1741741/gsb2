#!/usr/bin/env python3
"""生成自包含测试片: 两段不同背景、两个移动标记、音轨,
覆盖单帧遮盖、框体重叠、出画(全在画面外)与切镜。

同时输出与画面真值对应的稀疏关键帧记录 (模拟剪辑标注),
关键帧之间需要工具自动插值补齐。

用法: python3 gen_clips.py --outdir ../out
"""
from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys

W, H, FPS = 480, 270, 30


# ---------------------------------------------------------------- 背景

def lerp(a, b, t):
    return a + (b - a) * t


def bg_gradient(c_top, c_bottom, grid=0, diag=0, dots=0):
    """静态背景, 一次性构建为 bytes。"""
    buf = bytearray(W * H * 3)
    for y in range(H):
        t = y / (H - 1)
        base = [int(lerp(c_top[i], c_bottom[i], t)) for i in range(3)]
        row = bytearray()
        for x in range(W):
            c = base
            if grid and (x % grid == 0 or y % grid == 0):
                c = [int(v * 0.82) for v in base]
            elif diag and (x + 2 * y) % diag < 4:
                c = [min(255, int(v * 1.25)) for v in base]
            elif dots and x % 24 < 3 and y % 24 < 3:
                c = [int(v * 0.75) for v in base]
            row += bytes(c)
        buf[y * W * 3:(y + 1) * W * 3] = row
    return buf


def fill_rect(buf, x0, y0, x1, y1, color):
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(W, x1), min(H, y1)
    if x1 <= x0 or y1 <= y0:
        return
    row = bytes(color) * (x1 - x0)
    for y in range(y0, y1):
        off = (y * W + x0) * 3
        buf[off:off + (x1 - x0) * 3] = row


def draw_plate(buf, rect, color=(212, 210, 196)):
    """静态铭牌 (背景的一部分)。"""
    x, y, w, h = [int(v) for v in rect]
    fill_rect(buf, x - 2, y - 2, x + w + 2, y + h + 2, (60, 58, 52))
    fill_rect(buf, x, y, x + w, y + h, color)


def draw_marker(buf, x, y, size, color):
    """移动标记: 白边色块。"""
    xi, yi = int(round(x)), int(round(y))
    fill_rect(buf, xi - 2, yi - 2, xi + size + 2, yi + size + 2, (245, 245, 245))
    fill_rect(buf, xi, yi, xi + size, yi + size, color)


# ---------------------------------------------------------------- 片段 A

A_N, A_CUT = 96, 64
A_PLATE = (200.0, 200.0, 80.0, 24.0)


def a_red(f):
    return (20 + 3.2 * f, 40 + 0.5 * f)


def a_blue(f):
    """蓝色标记: 0-33 向右出画; 56-95 从右侧再次入画。"""
    if 0 <= f <= 33:
        return (380 + 3.0 * f, 200 - 1.2 * f)
    if 56 <= f <= 95:
        return (500 - 5.5 * (f - 56), 60 + 0.6 * (f - 56))
    return None


def clip_a_frame(f):
    if f < A_CUT:
        buf = bytearray(A_BG1)
    else:
        buf = bytearray(A_BG2)
    x, y = a_red(f)
    draw_marker(buf, x, y, 36, (220, 40, 40))
    pos = a_blue(f)
    if pos is not None:
        draw_marker(buf, pos[0], pos[1], 30, (40, 60, 220))
    return buf


def clip_a_keys():
    def rect(pos, size):
        return [round(pos[0], 2), round(pos[1], 2), float(size), float(size)]

    red_keys = [{"frame": f, "rect": rect(a_red(f), 36)}
                for f in (0, 12, 24, 36, 48, 60, 63, 64, 72, 84, 95)]
    blue_seg1 = [{"frame": f, "rect": rect(a_blue(f), 30)} for f in (0, 12, 24, 33)]
    blue_seg2 = [{"frame": f, "rect": rect(a_blue(f), 30)} for f in (56, 62, 64, 70, 82, 95)]
    return {"objects": [
        {"id": "marker_red", "color": [0, 0, 0],
         "segments": [{"keys": red_keys}]},
        {"id": "marker_blue", "color": [40, 40, 40],
         "segments": [{"keys": blue_seg1}, {"keys": blue_seg2}]},
        # 单帧遮盖: 只遮第 40 帧的静态铭牌
        {"id": "flash_plate", "color": [0, 0, 0],
         "segments": [{"keys": [{"frame": 40, "rect": [200.2, 199.7, 80.4, 24.3]}]}]},
    ]}


# ---------------------------------------------------------------- 片段 B

B_N, B_CUT = 72, 40
B_PLATE = (320.0, 60.0, 90.0, 26.0)


def b_green(f):
    return (60 + 1.5 * f, 150 + 0.8 * f)


def b_orange(f):
    """橙色标记: 0-27 向下降出画面; 52-71 从上方再次入画。"""
    if 0 <= f <= 27:
        return (90 + 1.05 * f, 120 + 5.5 * f)
    if 52 <= f <= 71:
        return (90 + 1.05 * f, -36 + 2.8 * (f - 52))
    return None


def clip_b_frame(f):
    buf = bytearray(B_BG1 if f < B_CUT else B_BG2)
    x, y = b_green(f)
    draw_marker(buf, x, y, 28, (50, 200, 80))
    pos = b_orange(f)
    if pos is not None:
        draw_marker(buf, pos[0], pos[1], 32, (230, 140, 30))
    return buf


def clip_b_keys():
    def rect(pos, size):
        return [round(pos[0], 2), round(pos[1], 2), float(size), float(size)]

    green_keys = [{"frame": f, "rect": rect(b_green(f), 28)}
                  for f in (0, 10, 20, 30, 39, 40, 50, 60, 71)]
    orange_seg1 = [{"frame": f, "rect": rect(b_orange(f), 32)} for f in (0, 8, 16, 24, 27)]
    orange_seg2 = [{"frame": f, "rect": rect(b_orange(f), 32)} for f in (52, 58, 66, 71)]
    return {"objects": [
        {"id": "marker_green", "color": [0, 0, 0],
         "segments": [{"keys": green_keys}]},
        {"id": "marker_orange", "color": [48, 48, 48],
         "segments": [{"keys": orange_seg1}, {"keys": orange_seg2}]},
        # 单帧遮盖: 切镜后第 1 帧的静态铭牌
        {"id": "flash_plate", "color": [0, 0, 0],
         "segments": [{"keys": [{"frame": 41, "rect": [320.3, 59.8, 90.5, 26.2]}]}]},
    ]}


# ---------------------------------------------------------------- 编码

def encode(frames, nframes, audio_freq, out_path):
    dur = nframes / FPS + 0.2  # 音轨略长, 保证视频帧数以画面为准
    proc = subprocess.Popen(
        ["ffmpeg", "-y", "-v", "error",
         "-f", "rawvideo", "-pix_fmt", "rgb24",
         "-s", f"{W}x{H}", "-r", str(FPS), "-i", "pipe:0",
         "-f", "lavfi", "-i", f"sine=frequency={audio_freq}:duration={dur}",
         "-map", "0:v", "-map", "1:a",
         "-c:v", "libx264", "-preset", "medium", "-crf", "18",
         "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", out_path],
        stdin=subprocess.PIPE)
    for f in range(nframes):
        proc.stdin.write(bytes(frames(f)))
    proc.stdin.close()
    proc.wait()
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg 编码失败: {out_path}")


def main():
    global A_BG1, A_BG2, B_BG1, B_BG2
    ap = argparse.ArgumentParser()
    ap.add_argument("--outdir", required=True)
    args = ap.parse_args()
    clip_dir = os.path.join(args.outdir, "clips")
    os.makedirs(clip_dir, exist_ok=True)

    # 片段 A: 蓝色渐变+网格 -> 暖色渐变+斜纹 (第 64 帧切镜)
    A_BG1 = bg_gradient((40, 80, 140), (120, 180, 220), grid=40)
    A_BG2 = bg_gradient((150, 60, 50), (230, 170, 100), diag=32)
    draw_plate(A_BG1, A_PLATE)
    draw_plate(A_BG2, A_PLATE)
    # 片段 B: 深色斜纹 -> 浅色点阵 (第 40 帧切镜)
    B_BG1 = bg_gradient((25, 28, 38), (48, 52, 66), diag=36)
    B_BG2 = bg_gradient((205, 200, 185), (170, 168, 150), dots=1)
    draw_plate(B_BG1, B_PLATE)
    draw_plate(B_BG2, B_PLATE)

    a_mp4 = os.path.join(clip_dir, "clip_a.mp4")
    b_mp4 = os.path.join(clip_dir, "clip_b.mp4")
    encode(clip_a_frame, A_N, 440, a_mp4)
    encode(clip_b_frame, B_N, 660, b_mp4)

    for name, keys in (("clip_a", clip_a_keys()), ("clip_b", clip_b_keys())):
        path = os.path.join(clip_dir, f"{name}_keys.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(keys, fh, ensure_ascii=False, indent=2)

    print(f"已生成: {a_mp4} ({A_N} 帧, 切镜@{A_CUT})")
    print(f"已生成: {b_mp4} ({B_N} 帧, 切镜@{B_CUT})")
    print(f"关键帧记录: {clip_dir}/clip_a_keys.json, clip_b_keys.json")


if __name__ == "__main__":
    sys.exit(main())
