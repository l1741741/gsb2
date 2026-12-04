"""画面成像与差异指标（纯标准库实现，不依赖 numpy / Pillow）。

所有输入都是 ffmpeg 输出的原始字节：
- 灰度帧：``gray``，长度 = w*h；
- 彩色帧：``rgb24``，长度 = w*h*3。

差异指标采用平均绝对差（MAD，0~255 量纲），对“少量压缩噪声”稳定；
慢移内容的相邻帧 MAD 很小但相对锚点持续累积，由检测模块的锚点逻辑处理。
"""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass


def mean_abs_diff(a: bytes, b: bytes) -> float:
    """两帧（同尺寸灰度）的平均绝对差，逐像素全量计算。"""
    if len(a) != len(b):
        raise ValueError(f"帧尺寸不一致：{len(a)} vs {len(b)}")
    if not a:
        return 0.0
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


def sample_indices(w: int, h: int, step: int = 2) -> list[int]:
    """规则网格抽样的扁平索引（每 step×step 取 1 个像素）。

    96 宽画面抽样后仍有约 1/4 的像素参与判定，对压缩噪声与慢移足够灵敏，
    而纯 Python 循环成本下降到约四分之一。
    """
    return [y * w + x for y in range(0, h, step) for x in range(0, w, step)]


def mean_abs_diff_sampled(a: bytes, b: bytes, indices: list[int]) -> float:
    """按预计算索引抽样的平均绝对差（检测主路径，速度优先）。"""
    if len(a) != len(b):
        raise ValueError(f"帧尺寸不一致：{len(a)} vs {len(b)}")
    if not indices:
        return 0.0
    return sum(abs(a[i] - b[i]) for i in indices) / len(indices)


def block_grid_mad(anchor: bytes, other: bytes, w: int, h: int,
                   cols: int = 8, rows: int = 6) -> list[list[float]]:
    """把画面切成 cols×rows 个块，逐块计算 anchor→other 的 MAD。

    用于报告“变化最大的地点”：块坐标同时按比例映射回源画面像素坐标。
    """
    grid: list[list[float]] = []
    for r in range(rows):
        row_vals: list[float] = []
        y0 = r * h // rows
        y1 = (r + 1) * h // rows
        for c in range(cols):
            x0 = c * w // cols
            x1 = (c + 1) * w // cols
            total = 0
            count = 0
            for y in range(y0, y1):
                base = y * w + x0
                for x in range(x1 - x0):
                    total += abs(anchor[base + x] - other[base + x])
                    count += 1
            row_vals.append(total / count if count else 0.0)
        grid.append(row_vals)
    return grid


def hottest_block(grid: list[list[float]], w: int, h: int,
                  cols: int = 8, rows: int = 6) -> dict:
    """找出 MAD 最大的块，并映射到分析画面/源画面的像素矩形。"""
    best_r = best_c = 0
    best_val = -1.0
    for r, row in enumerate(grid):
        for c, val in enumerate(row):
            if val > best_val:
                best_val = val
                best_r, best_c = r, c
    x0 = best_c * w // cols
    x1 = (best_c + 1) * w // cols
    y0 = best_r * h // rows
    y1 = (best_r + 1) * h // rows
    return {
        "block_col": best_c,
        "block_row": best_r,
        "mad": best_val,
        "rect_analysis": [x0, y0, x1, y1],
    }


def map_rect_to_source(rect: list[int], analysis_w: int, analysis_h: int,
                       crop: tuple[int, int, int, int] | None,
                       src_w: int, src_h: int) -> list[int]:
    """分析画面上的矩形 → 源视频像素坐标（若配置了裁剪，先映射回裁剪框）。"""
    ax0, ay0, ax1, ay1 = rect
    x0 = ax0 / analysis_w
    x1 = ax1 / analysis_w
    y0 = ay0 / analysis_h
    y1 = ay1 / analysis_h
    if crop:
        cx, cy, cw, ch = crop
        return [
            int(round(cx + x0 * cw)),
            int(round(cy + y0 * ch)),
            int(round(cx + x1 * cw)),
            int(round(cy + y1 * ch)),
        ]
    return [
        int(round(x0 * src_w)),
        int(round(y0 * src_h)),
        int(round(x1 * src_w)),
        int(round(y1 * src_h)),
    ]


def rgb_to_gray(rgb: bytes, w: int, h: int, target_w: int) -> bytes:
    """RGB24 → 灰度，并最近邻缩放到 target_w 宽（用于抽帧结果的身份校验）。"""
    src_h = h
    target_h = int(src_h * target_w / w)  # floor，随后取偶，对齐 scale=-2
    target_h += target_h % 2
    target_h = max(2, target_h)
    out = bytearray(target_w * target_h)
    for ty in range(target_h):
        sy = min(src_h - 1, ty * src_h // target_h)
        for tx in range(target_w):
            sx = min(w - 1, tx * w // target_w)
            i = (sy * w + sx) * 3
            # BT.601 简化亮度
            out[ty * target_w + tx] = (
                rgb[i] * 77 + rgb[i + 1] * 150 + rgb[i + 2] * 29
            ) // 256
    return bytes(out)


def gray_similarity(a: bytes, b: bytes) -> float:
    """校验用：两灰度帧的相似度（1.0 = 完全一致）。"""
    if len(a) != len(b) or not a:
        return 0.0
    mad = sum(abs(x - y) for x, y in zip(a, b)) / len(a)
    return max(0.0, 1.0 - mad / 255.0)


# --------------------------------------------------------------------------
# 极简 5×7 点阵字体：仅覆盖报告核对图需要的 ASCII 字形
# --------------------------------------------------------------------------

_FONT_RAW = {
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
    "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
    ".": ["00000", "00000", "00000", "00000", "00000", "00110", "00110"],
    ":": ["00000", "00110", "00110", "00000", "00110", "00110", "00000"],
    "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
    "#": ["01010", "01010", "11111", "01010", "11111", "01010", "01010"],
    " ": ["00000"] * 7,
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
    "C": ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    "G": ["01111", "10000", "10000", "10011", "10001", "10001", "01111"],
    "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    "I": ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
    "W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
    "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
    "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
    "%": ["11001", "11010", "00100", "00100", "01000", "01011", "10011"],
    "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
    "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
    "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
    ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
    "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
}
FONT = {ch: [int(row, 2) for row in rows] for ch, rows in _FONT_RAW.items()}
FONT_W, FONT_H = 5, 7


@dataclass
class RGBImage:
    data: bytearray
    w: int
    h: int

    def _idx(self, x: int, y: int) -> int:
        return (y * self.w + x) * 3


def new_canvas(w: int, h: int, fill=(245, 245, 245)) -> RGBImage:
    return RGBImage(bytearray(fill * (w * h)), w, h)


def draw_rect(img: RGBImage, x0: int, y0: int, x1: int, y1: int,
              color=(255, 60, 60), thickness: int = 2) -> None:
    x0 = max(0, min(img.w - 1, x0))
    x1 = max(0, min(img.w - 1, x1))
    y0 = max(0, min(img.h - 1, y0))
    y1 = max(0, min(img.h - 1, y1))
    for t in range(thickness):
        for x in range(x0, x1 + 1):
            for y in (y0 + t, y1 - t):
                if 0 <= y < img.h:
                    i = img._idx(x, y)
                    img.data[i:i + 3] = bytes(color)
        for y in range(y0, y1 + 1):
            for x in (x0 + t, x1 - t):
                if 0 <= x < img.w:
                    i = img._idx(x, y)
                    img.data[i:i + 3] = bytes(color)


def draw_text(img: RGBImage, x: int, y: int, text: str,
              color=(30, 30, 30), scale: int = 1) -> int:
    """绘制 ASCII 文本，返回结束 x 坐标；未知字形按空格处理。"""
    cursor = x
    for ch in text.upper():
        glyph = FONT.get(ch, FONT[" "])
        for gy, bits in enumerate(glyph):
            for gx in range(FONT_W):
                if bits & (1 << (FONT_W - 1 - gx)):
                    for sy in range(scale):
                        for sx in range(scale):
                            px, py = cursor + gx * scale + sx, y + gy * scale + sy
                            if 0 <= px < img.w and 0 <= py < img.h:
                                i = img._idx(px, py)
                                img.data[i:i + 3] = bytes(color)
        cursor += (FONT_W + 1) * scale
    return cursor


def paste_rgb(canvas: RGBImage, rgb: bytes, w: int, h: int,
              x: int, y: int) -> None:
    for row in range(h):
        if y + row >= canvas.h:
            break
        dst = canvas._idx(x, y + row)
        src = row * w * 3
        canvas.data[dst:dst + w * 3] = rgb[src:src + w * 3]


def placeholder(w: int, h: int, label: str) -> RGBImage:
    """缺省邻帧占位图：灰底 + 居中说明，文字过长时自动缩小并换行。"""
    img = new_canvas(w, h, fill=(210, 210, 210))
    scale = max(1, min(w // 90, h // 24))
    words = label.split(" ")
    lines: list[str] = []
    max_chars = max(1, (w - 8) // ((FONT_W + 1) * scale))
    cur = ""
    for word in words:
        trial = f"{cur} {word}".strip()
        if len(trial) <= max_chars or not cur:
            cur = trial
        else:
            lines.append(cur[:max_chars])
            cur = word
    if cur:
        lines.append(cur[:max_chars])
    total_h = len(lines) * (FONT_H + 2) * scale
    y = max(4, (h - total_h) // 2)
    for line in lines:
        tw = (FONT_W + 1) * scale * len(line) - scale
        x = max(4, (w - tw) // 2)
        draw_text(img, x, y, line, color=(90, 90, 90), scale=scale)
        y += (FONT_H + 2) * scale
    return img


def write_png(path: str, img: RGBImage) -> None:
    """无依赖 PNG（8-bit RGB）编码。"""
    raw = bytearray()
    row_bytes = img.w * 3
    for y in range(img.h):
        raw.append(0)  # filter type 0
        raw.extend(img.data[y * row_bytes:(y + 1) * row_bytes])
    compressed = zlib.compress(bytes(raw), 9)

    def chunk(tag: bytes, payload: bytes) -> bytes:
        return (
            struct.pack(">I", len(payload))
            + tag
            + payload
            + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
        )

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", img.w, img.h, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", compressed)
    png += chunk(b"IEND", b"")
    with open(path, "wb") as fh:
        fh.write(png)
