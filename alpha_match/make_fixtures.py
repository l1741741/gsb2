#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成 alpha_match 的小型离线测试素材（全部由本脚本用确定性像素合成，经本机 ffmpeg 编码）。

默认输出到仓库内 tmp/alpha_fixtures/（已被 .gitignore 的 tmp/ 规则忽略）。

生成的数据集：
  aligned/            8 帧彩色 MOV(qtrle rgb24, 无损) + 8 帧灰度 MOV(png gray, 无损)
  offset_noninteger/  12 帧彩色 MP4(h264) + 12 帧灰度 MOV；用 --mask-offset 0.01 覆盖非整帧偏移
  compete/            6 帧彩色 @30fps + 3 帧灰度 @15fps（相位半帧）；两连续彩色帧竞争同一遮罩
  tail_early/         8 帧彩色 + 4 帧灰度；遮罩在末尾提前结束（末尾缺帧）
  extra_segment/      4 帧彩色 + 8 帧灰度；遮罩末尾多出整段
  head_early/         6+6 帧；配合 --mask-offset -0.07 制造遮罩早到段
  range_limited/      灰度文件像素值为 16/128/235（TV 有限范围）
  mp4_pair/           彩色与遮罩都是 MP4(h264)，覆盖双 MP4 输入
  bad_size/           64x48 灰度遮罩，用于尺寸不合报错

运行：
  python3 alpha_match/make_fixtures.py
  python3 alpha_match/make_fixtures.py --out /path/to/fixtures
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

W, H = 160, 120
RECT_W, RECT_H, RECT_Y = 40, 44, 40
CIRCLE_R = 14
CIRCLE_DY = 22  # 圆心相对矩形顶边的偏移


def shape_x(i: int) -> int:
    """彩色主体与遮罩主体共用的水平位置（同序号帧几何一致）。"""
    return 14 + (i * 10) % (W - 56)


def fill_rect(buf: bytearray, w: int, h: int, x: int, y: int, rw: int, rh: int,
              color) -> None:
    for yy in range(max(0, y), min(h, y + rh)):
        for xx in range(max(0, x), min(w, x + rw)):
            i = (yy * w + xx) * len(color)
            for k, c in enumerate(color):
                buf[i + k] = c


def fill_circle(buf: bytearray, w: int, h: int, cx: int, cy: int, r: int, color) -> None:
    for yy in range(cy - r, cy + r + 1):
        for xx in range(cx - r, cx + r + 1):
            if (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r and 0 <= xx < w and 0 <= yy < h:
                i = (yy * w + xx) * len(color)
                for k, c in enumerate(color):
                    buf[i + k] = c


def color_frame(i: int) -> bytes:
    """RGB24 彩色帧：渐变背景 + 橙色移动矩形 + 青色圆（圆在矩形内部）。"""
    buf = bytearray(W * H * 3)
    for y in range(H):
        for x in range(W):
            i3 = (y * W + x) * 3
            buf[i3] = 18 + (y * 28 // H)
            buf[i3 + 1] = 22 + (x * 18 // W)
            buf[i3 + 2] = 58 + (y * 42 // H)
    x = shape_x(i)
    fill_rect(buf, W, H, x, RECT_Y, RECT_W, RECT_H, (255, 118, 28))
    fill_circle(buf, W, H, x + RECT_W // 2, RECT_Y + CIRCLE_DY, CIRCLE_R, (70, 205, 255))
    return bytes(buf)


def mask_frame(i: int, main_value: int = 255, inner_value: int = 128,
               bg_value: int = 0) -> bytes:
    """GRAY8 遮罩帧：背景 bg_value；移动矩形 main_value；内部圆 inner_value。"""
    buf = bytearray([bg_value]) * (W * H)
    x = shape_x(i)
    fill_rect(buf, W, H, x, RECT_Y, RECT_W, RECT_H, (main_value,))
    fill_circle(buf, W, H, x + RECT_W // 2, RECT_Y + CIRCLE_DY, CIRCLE_R, (inner_value,))
    return bytes(buf)


def encode_frames(frames, out_path: Path, pix_fmt: str, framerate: int,
                  encoder_args, ffmpeg_bin: str = "ffmpeg") -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", pix_fmt,
        "-s", f"{W}x{H}", "-framerate", str(framerate),
        "-i", "-",
    ] + encoder_args + [str(out_path)]
    proc = subprocess.run(cmd, input=b"".join(frames), stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise SystemExit(
            f"编码失败: {out_path}\n命令: {' '.join(cmd)}\n"
            f"{proc.stderr.decode('utf-8', 'replace')}")


def encode_gray_sized(frames, w: int, h: int, out_path: Path, framerate: int,
                      encoder_args, ffmpeg_bin: str = "ffmpeg") -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "gray",
        "-s", f"{w}x{h}", "-framerate", str(framerate),
        "-i", "-",
    ] + encoder_args + [str(out_path)]
    proc = subprocess.run(cmd, input=b"".join(frames), stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise SystemExit(f"编码失败: {out_path}\n{proc.stderr.decode('utf-8', 'replace')}")


PNG_GRAY_MOV = ["-c:v", "png", "-pix_fmt", "gray"]
QTRLE_RGB_MOV = ["-c:v", "qtrle", "-pix_fmt", "rgb24"]
H264_YUV = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20", "-preset", "veryfast"]


def generate_all(out_root: Path, ffmpeg_bin: str = "ffmpeg") -> dict:
    out_root.mkdir(parents=True, exist_ok=True)
    made = {}

    def col(n):
        return [color_frame(i) for i in range(n)]

    def msk(n, **kw):
        return [mask_frame(i, **kw) for i in range(n)]

    # 1) aligned：双 MOV 无损，8 对 8 精确同序号
    d = out_root / "aligned"
    encode_frames(col(8), d / "color.mov", "rgb24", 30, QTRLE_RGB_MOV, ffmpeg_bin)
    encode_frames(msk(8), d / "mask.mov", "gray", 30, PNG_GRAY_MOV, ffmpeg_bin)
    made["aligned"] = d

    # 2) offset_noninteger：MP4 彩色 + MOV 遮罩，12 帧；工具命令带 --mask-offset 0.01
    d = out_root / "offset_noninteger"
    encode_frames(col(12), d / "color.mp4", "rgb24", 30, H264_YUV, ffmpeg_bin)
    encode_frames(msk(12), d / "mask.mov", "gray", 30, PNG_GRAY_MOV, ffmpeg_bin)
    made["offset_noninteger"] = d

    # 3) compete：彩色 6@30，遮罩 3@15（时间点 0, 1/15, 2/15），
    #    配合 --mask-offset 0.0166666667（半帧）使 M0 同时是 C0/C1 的最近遮罩
    d = out_root / "compete"
    encode_frames(col(6), d / "color.mp4", "rgb24", 30, H264_YUV, ffmpeg_bin)
    encode_frames(msk(3), d / "mask.mov", "gray", 15, PNG_GRAY_MOV, ffmpeg_bin)
    made["compete"] = d

    # 4) tail_early：彩色 8 帧，遮罩只有 4 帧 -> 末尾 C4..C7 缺遮罩
    d = out_root / "tail_early"
    encode_frames(col(8), d / "color.mp4", "rgb24", 30, H264_YUV, ffmpeg_bin)
    encode_frames(msk(4), d / "mask.mov", "gray", 30, PNG_GRAY_MOV, ffmpeg_bin)
    made["tail_early"] = d

    # 5) extra_segment：彩色 4 帧，遮罩 8 帧 -> M4..M7 整段多出
    d = out_root / "extra_segment"
    encode_frames(col(4), d / "color.mp4", "rgb24", 30, H264_YUV, ffmpeg_bin)
    encode_frames(msk(8), d / "mask.mov", "gray", 30, PNG_GRAY_MOV, ffmpeg_bin)
    made["extra_segment"] = d

    # 6) head_early：6 对 6，用 -0.07 偏移把遮罩整体提前 -> M0/M1 成为早到段
    d = out_root / "head_early"
    encode_frames(col(6), d / "color.mp4", "rgb24", 30, H264_YUV, ffmpeg_bin)
    encode_frames(msk(6), d / "mask.mov", "gray", 30, PNG_GRAY_MOV, ffmpeg_bin)
    made["head_early"] = d

    # 7) range_limited：遮罩像素取 TV 有限范围端点 16/235（中间圆 128）
    d = out_root / "range_limited"
    encode_frames(col(8), d / "color.mp4", "rgb24", 30, H264_YUV, ffmpeg_bin)
    encode_frames(msk(8, main_value=235, inner_value=128, bg_value=16),
                  d / "mask_limited.mov", "gray", 30, PNG_GRAY_MOV, ffmpeg_bin)
    made["range_limited"] = d

    # 8) mp4_pair：两份都是 MP4（遮罩走 h264 yuv420p）
    d = out_root / "mp4_pair"
    encode_frames(col(6), d / "color.mp4", "rgb24", 30, H264_YUV, ffmpeg_bin)
    encode_frames(msk(6), d / "mask.mp4", "gray", 30, H264_YUV, ffmpeg_bin)
    made["mp4_pair"] = d

    # 9) bad_size：64x48 遮罩
    d = out_root / "bad_size"
    small = [bytes((i * 37 + x) & 255 for x in range(64)) * 48 for i in range(3)]
    encode_gray_sized(small, 64, 48, d / "mask_64x48.mov", 30, PNG_GRAY_MOV, ffmpeg_bin)
    made["bad_size"] = d

    return made


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="生成 alpha_match 演示/自检小素材")
    default_out = Path(__file__).resolve().parents[1] / "tmp" / "alpha_fixtures"
    parser.add_argument("--out", default=str(default_out), help="输出根目录")
    parser.add_argument("--ffmpeg-bin", default="ffmpeg")
    args = parser.parse_args(argv)
    out_root = Path(args.out).resolve()
    made = generate_all(out_root, args.ffmpeg_bin)
    print(f"已生成 {len(made)} 组素材到 {out_root}")
    for name, d in made.items():
        files = sorted(p.name for p in d.iterdir() if p.is_file())
        print(f"  {name:16s} {d}  [{', '.join(files)}]")
    print("\n下一步见 alpha_match/README.md 的「规定场景命令」。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
