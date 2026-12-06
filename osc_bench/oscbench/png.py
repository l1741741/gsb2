"""极简无依赖 PNG 编码器（8-bit RGB），用于把频谱热力图嵌进报告。"""

from __future__ import annotations

import struct
import zlib


def _chunk(tag: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def write_png_rgb(width: int, height: int, pixels: bytearray | bytes) -> bytes:
    """pixels 为长度 width*height*3 的 RGB 字节序列，返回 PNG 字节。"""
    expected = width * height * 3
    if len(pixels) != expected:
        raise ValueError(f"RGB 像素长度 {len(pixels)} != {expected}")
    raw = bytearray()
    stride = width * 3
    for y in range(height):
        raw.append(0)  # filter type 0 (none)
        raw.extend(pixels[y * stride:(y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)  # 8-bit RGB
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(bytes(raw), level=6))
        + _chunk(b"IEND", b"")
    )


def heatmap_rgb(values: list[list[float]], palette: str = "inferno_like") -> tuple[int, int, bytes]:
    """把二维幅度矩阵（行=频率 bin，列=时间帧）渲染成 RGB 像素。

    values[row][col] 为非负幅度；行 0 对应最低频率。渲染时 y 轴翻转，
    使低频在图片底部、高频在顶部（与 SVG 坐标约定一致）。
    """
    if not values or not values[0]:
        raise ValueError("空热力图")
    rows = len(values)
    cols = len(values[0])
    vmax = 1e-9
    for row in values:
        for v in row:
            if v > vmax:
                vmax = v
    # 对数刻度，动态范围约 70 dB
    import math

    def color(t: float) -> tuple[int, int, int]:
        t = max(0.0, min(1.0, t))
        if palette == "gray":
            g = int(255 * t)
            return g, g, g
        # 类 inferno：黑 -> 紫红 -> 橙 -> 黄白
        stops = (
            (0.00, (0, 0, 4)),
            (0.20, (32, 12, 70)),
            (0.40, (108, 30, 110)),
            (0.60, (184, 58, 100)),
            (0.78, (235, 120, 42)),
            (0.92, (250, 200, 70)),
            (1.00, (252, 255, 190)),
        )
        for i in range(len(stops) - 1):
            t0, c0 = stops[i]
            t1, c1 = stops[i + 1]
            if t <= t1:
                u = (t - t0) / (t1 - t0)
                return (
                    int(c0[0] + (c1[0] - c0[0]) * u),
                    int(c0[1] + (c1[1] - c0[1]) * u),
                    int(c0[2] + (c1[2] - c0[2]) * u),
                )
        return stops[-1][1]  # type: ignore[return-value]

    px = bytearray(cols * rows * 3)
    for r in range(rows):
        src_row = values[r]
        img_y = rows - 1 - r  # 高频行画到顶部
        for c in range(cols):
            v = src_row[c]
            t = (math.log10(max(v, 1e-12) / vmax) + 7.0) / 7.0
            t = max(0.0, min(1.0, t))
            R, G, B = color(t)
            off = (img_y * cols + c) * 3
            px[off] = R
            px[off + 1] = G
            px[off + 2] = B
    return cols, rows, bytes(px)
