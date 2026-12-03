#!/usr/bin/env python3
"""生成演示样片（输出到 croprect/tmp/samples/）：

  base.mp4    640x360 方形像素，四角不同色块（红/绿/蓝/黄）+ 左上不对称白标
  rot90.mp4   base + 90° 旋转标记（逆时针）
  rot270.mp4  base + 270° 旋转标记
  rot180.mp4  base + 180° 旋转标记
  sar32.mp4   base + SAR 3:2（显示 960x360）
  combo.mp4   SAR 3:2 + 90° 旋转标记（显示 360x960）——旋转叠非方形像素
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "tmp", "samples")

W, H = 640, 360
CW, CH = 80, 60  # 角色块尺寸

BASE_VF = ",".join([
    f"drawbox=x=0:y=0:w={CW}:h={CH}:c=red:t=fill",                 # 左上 红
    f"drawbox=x=iw-{CW}:y=0:w={CW}:h={CH}:c=green:t=fill",         # 右上 绿
    f"drawbox=x=0:y=ih-{CH}:w={CW}:h={CH}:c=blue:t=fill",          # 左下 蓝
    f"drawbox=x=iw-{CW}:y=ih-{CH}:w={CW}:h={CH}:c=yellow:t=fill",  # 右下 黄
    "drawbox=x=100:y=18:w=44:h=14:c=white:t=fill",                 # 不对称白标（近左上）
])


def run(cmd):
    print("+", " ".join(cmd))
    subprocess.run(cmd, check=True)


def main():
    os.makedirs(OUT, exist_ok=True)
    os.chdir(OUT)

    run(["ffmpeg", "-y", "-v", "error",
         "-f", "lavfi", "-i", f"color=c=gray:s={W}x{H}:d=2:r=10",
         "-vf", BASE_VF,
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "base.mp4"])

    for deg in (90, 180, 270):
        run(["ffmpeg", "-y", "-v", "error",
             "-display_rotation", str(deg), "-i", "base.mp4",
             "-c", "copy", f"rot{deg}.mp4"])

    run(["ffmpeg", "-y", "-v", "error", "-i", "base.mp4",
         "-vf", "setsar=3/2", "-c:v", "libx264", "-pix_fmt", "yuv420p",
         "sar32.mp4"])

    run(["ffmpeg", "-y", "-v", "error",
         "-display_rotation", "90", "-i", "sar32.mp4",
         "-c", "copy", "combo.mp4"])

    print(f"样片已生成到 {os.path.abspath(OUT)}")


if __name__ == "__main__":
    sys.exit(main())
