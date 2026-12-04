#!/usr/bin/env python3
"""生成色彩核图样片（不依赖第三方库，仅标准库 + ffmpeg）。

样片内容（每帧静态）:
- 顶部: 全范围灰阶 0,16,32,...,255（17 级，贴近黑白端点），
  并在其下补一条有限范围端点灰阶 16..235；
- 中部: 饱和色块（红/绿/蓝/青/品/黄），分别按 BT.601 与 BT.709
  生成 YUV，矩阵选错时色块色调会明显变化，便于肉眼对照；
- 底部: 肤色近似块与黑/白端点块。

输出一组 MP4 样片，包含标签正确、故意漏写、故意标错的变体。
奇数尺寸的色度边缘对齐由 tests/ 下的单元测试覆盖（本机 ffmpeg 的
4:2:0 管线会把奇数尺寸规整为偶数，无法直接产出奇数视频）。

用法:
    python3 tools/make_samples.py [输出目录]
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from colorcheck.chroma import chroma_plane_dims  # noqa: E402
from colorcheck.color import (  # noqa: E402
    MATRIX_BT601,
    MATRIX_BT709,
    MATRIX_COEFFICIENTS,
)

FRAMES = 12
FPS = 12

# 变体定义: (文件名, 内容矩阵, 内容范围, 编码时声明矩阵, 声明范围, 尺寸)
# None 表示故意漏写该标签。
VARIANTS = [
    ("sample_709_tagged.mp4", MATRIX_BT709, "limited",
     "bt709", "tv", (640, 360)),
    ("sample_601_tagged.mp4", MATRIX_BT601, "limited",
     "bt470bg", "tv", (640, 360)),
    ("sample_fullrange_tagged.mp4", MATRIX_BT709, "full",
     "bt709", "pc", (640, 360)),
    ("sample_missing_tags.mp4", MATRIX_BT709, "limited",
     None, None, (640, 360)),
    ("sample_wrong_matrix.mp4", MATRIX_BT709, "limited",
     "bt470bg", "tv", (640, 360)),       # 内容 709，却标 601
    ("sample_wrong_range.mp4", MATRIX_BT709, "full",
     "bt709", "tv", (640, 360)),         # 内容全范围，却标有限
]

# 说明：本机 ffmpeg 的 4:2:0 帧池会把奇数宽高规整为偶数（实测 639x361
# 会被改成 638x360；yuv444 才保留奇数尺寸），因此奇数尺寸的色度边缘
# 对齐由 tests/test_pipeline.py 用合成奇数平面直接验证，不生成视频样片。

# 饱和色块的参考 RGB（0..255）
BLOCKS_RGB = [
    ("red",     (235, 32, 32)),
    ("green",   (32, 220, 32)),
    ("blue",    (32, 32, 235)),
    ("cyan",    (32, 220, 220)),
    ("magenta", (220, 32, 220)),
    ("yellow",  (235, 235, 32)),
    ("skin",    (210, 160, 130)),
    ("neutral",(128, 128, 128)),
]


def rgb_to_yuv(rgb, matrix: str, sample_range: str) -> tuple[int, int, int]:
    """与 color.py 同系数的正向变换，返回 8 位 Y/Cb/Cr 整数。"""
    r, g, b = (v / 255.0 for v in rgb)
    kr = MATRIX_COEFFICIENTS[matrix]["Kr"]
    kb = MATRIX_COEFFICIENTS[matrix]["Kb"]
    kg = 1.0 - kr - kb
    y = kr * r + kg * g + kb * b
    cb = (b - y) / (2.0 * (1.0 - kb))
    cr = (r - y) / (2.0 * (1.0 - kr))
    if sample_range == "limited":
        yv = round(16 + 219 * y)
        cv = lambda c: round(128 + 224 * c)  # noqa: E731
    else:
        yv = round(255 * y)
        cv = lambda c: round(128 + 255 * c)  # noqa: E731
    return (max(0, min(255, yv)),
            max(0, min(255, cv(cb))),
            max(0, min(255, cv(cr))))


def build_frame(width: int, height: int, matrix: str,
                sample_range: str) -> bytes:
    """生成一帧 planar yuv420p（全范围用 yuvj 布局，字节相同）。"""
    y = bytearray(width * height)
    cb = bytearray()
    cr = bytearray()

    bands = 4                       # 水平条带
    band_h = height // bands

    def set_px(px, py, yv, cbv, crv):
        y[py * width + px] = yv

    # ---- 条带 0: 全范围灰阶 0..255 ----
    for py in range(0, band_h):
        for px in range(width):
            step = min(255, px * 256 // width)
            set_px(px, py, step, 128, 128)
    # ---- 条带 1: 有限范围端点灰阶 16..235 ----
    base = band_h
    for py in range(base, base + band_h):
        for px in range(width):
            step = 16 + (px * 219 // width)
            set_px(px, py, step, 128, 128)
    # ---- 条带 2: 8 个色块 ----
    base = 2 * band_h
    block_w = width // len(BLOCKS_RGB)
    block_yuv = [(name, rgb_to_yuv(rgb, matrix, sample_range))
                 for name, rgb in BLOCKS_RGB]
    for bi, (_, yuv) in enumerate(block_yuv):
        x0 = bi * block_w
        x1 = width if bi == len(BLOCKS_RGB) - 1 else (bi + 1) * block_w
        for py in range(base, base + band_h):
            for px in range(x0, x1):
                set_px(px, py, *yuv)
    # ---- 条带 3: 黑端 / 白端 / 中点（按当前范围的端点码值） ----
    base = 3 * band_h
    if sample_range == "limited":
        endpoints = [(0, 16), (width // 3, 128),
                     (2 * width // 3, 235)]
    else:
        endpoints = [(0, 0), (width // 3, 128), (2 * width // 3, 255)]
    for py in range(base, height):
        prev = 0
        for i, (xstart, val) in enumerate(endpoints):
            xend = endpoints[i + 1][0] if i + 1 < len(endpoints) else width
            for px in range(max(prev, xstart), xend):
                set_px(px, py, val, 128, 128)
            prev = xend

    # ---- 4:2:0 色度平面：对 2x2 亮度块做平均（取整），奇数尺寸取 ceil ----
    cw, ch = chroma_plane_dims(width, height)
    # 先按全分辨率记录每像素色度（色块条带需要），其余位置为 128
    full_cb = [[128] * width for _ in range(height)]
    full_cr = [[128] * width for _ in range(height)]
    base = 2 * band_h
    for bi, (_, (_, cbv, crv)) in enumerate(block_yuv):
        x0 = bi * block_w
        x1 = width if bi == len(BLOCKS_RGB) - 1 else (bi + 1) * block_w
        for py in range(base, base + band_h):
            for px in range(x0, x1):
                full_cb[py][px] = cbv
                full_cr[py][px] = crv

    for cy in range(ch):
        for cx in range(cw):
            vals_cb, vals_cr = [], []
            for dy in range(2):
                for dx in range(2):
                    px, py = 2 * cx + dx, 2 * cy + dy
                    if px < width and py < height:
                        vals_cb.append(full_cb[py][px])
                        vals_cr.append(full_cr[py][px])
            cb.append(round(sum(vals_cb) / len(vals_cb)))
            cr.append(round(sum(vals_cr) / len(vals_cr)))

    return bytes(y) + bytes(cb) + bytes(cr)


def encode(raw_path: str, out_path: str, width: int, height: int,
           matrix_tag: str | None, range_tag: str | None) -> None:
    pix_fmt = "yuvj420p" if range_tag == "pc" else "yuv420p"
    # 无损编码（high444 profile 支持 yuvj420p 无损），保证解码码值与
    # 生成码值一致，报告里的读数才可被测试精确断言。
    cmd = [
        "ffmpeg", "-v", "error", "-y",
        "-f", "rawvideo", "-pixel_format", pix_fmt,
        "-video_size", f"{width}x{height}", "-framerate", str(FPS),
        "-i", raw_path,
        "-c:v", "libx264", "-preset", "medium",
        "-qp", "0", "-profile:v", "high444",
    ]
    # 漏写即不用 setparams，码流/容器均为 unspecified。
    # ffmpeg 9 上输出侧的 -color_* 不会被 muxer 采纳，
    # 必须经 setparams 滤镜设置帧属性才能写入标签。
    if matrix_tag or range_tag:
        params = []
        if matrix_tag:
            params += [f"colorspace={matrix_tag}",
                       f"color_primaries={matrix_tag}",
                       f"color_trc={matrix_tag}"]
        if range_tag:
            params.append(f"range={range_tag}")
        cmd += ["-vf", "setparams=" + ":".join(params)]
    cmd.append(out_path)
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(
            "ffmpeg 编码失败: "
            + proc.stderr.decode("utf-8", "replace")[-1500:]
        )


def main() -> int:
    out_dir = sys.argv[1] if len(sys.argv) > 1 else "samples/generated"
    os.makedirs(out_dir, exist_ok=True)

    manifest = []
    with tempfile.TemporaryDirectory() as tmp:
        for name, matrix, srange, tag_matrix, tag_range, (w, h) in VARIANTS:
            frame = build_frame(w, h, matrix, srange)
            raw_path = os.path.join(tmp, name + ".yuv")
            with open(raw_path, "wb") as fh:
                fh.write(frame * FRAMES)
            out_path = os.path.join(out_dir, name)
            encode(raw_path, out_path, w, h, tag_matrix, tag_range)
            manifest.append({
                "file": name,
                "content_matrix": matrix,
                "content_range": srange,
                "tagged_matrix": tag_matrix,
                "tagged_range": tag_range,
                "width": w, "height": h,
                "frames": FRAMES, "fps": FPS,
            })
            print(f"生成 {out_path}  (内容 {matrix}/{srange}, "
                  f"标签 matrix={tag_matrix}, range={tag_range})")

    import json
    manifest_path = os.path.join(out_dir, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
        fh.write("\n")

    # 配套 sidecar 示例：告诉工具 missing 样片的正确解释
    sidecar = {
        "_comment": "示例标记文件：针对漏写标签的样片给出人工确认的解释",
        "interpretation": {"matrix": MATRIX_BT709, "range": "limited"},
        "frames": {"0": {"matrix": MATRIX_BT709, "range": "limited"}},
    }
    sidecar_path = os.path.join(
        out_dir, "sample_missing_tags.mp4.colorcheck.json"
    )
    with open(sidecar_path, "w", encoding="utf-8") as fh:
        json.dump(sidecar, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    print(f"生成 {sidecar_path}")
    print(f"清单写入 {manifest_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
