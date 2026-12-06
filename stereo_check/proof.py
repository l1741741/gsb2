"""校样 PNG 与逐点 CSV 导出(纯标准库, 不依赖 PIL)。

PNG 用 zlib + 手写 chunk 输出 8-bit RGB。校样为左右眼并排:
* 左眼黄圈、右眼红圈, 同编号; 对应线按置信度着色(high 绿/medium 橙);
* 用户标注的 near/far 区域用半透明感的矩形描边区分;
* 顶部信息条写明帧号、时间与眼序/竖向结论摘要。
"""

from __future__ import annotations

import csv
import struct
import zlib

from .geometry import VerticalVerdict
from .imaging import Match
from .regions import RegionSpec

# 5x7 点阵字体(仅数字、大写字母与少量符号), 够标 P001 这类编号。
_FONT = {
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
    "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
    "P": ["01110", "10001", "10001", "10001", "11110", "10000", "10000"],
    "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    "N": ["10001", "11001", "11001", "10101", "10011", "10011", "10001"],
    "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
    "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
    ".": ["00000", "00000", "00000", "00000", "00000", "00110", "00110"],
    ":": ["00000", "00110", "00110", "00000", "00110", "00110", "00000"],
    " ": ["00000"] * 7,
    "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
    "/": ["00001", "00010", "00100", "01000", "10000", "00000", "00000"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "V": ["10001", "10001", "10001", "10001", "01010", "01010", "00100"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "G": ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "I": ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
    "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    "W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
    "C": ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
    "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
}

INFO_BAR = 18
LINE_COLORS = {"high": (0, 220, 0), "medium": (255, 170, 0), "low": (255, 0, 0)}
LEFT_MARK = (255, 230, 0)
RIGHT_MARK = (255, 60, 60)
NEAR_COLOR = (255, 120, 200)
FAR_COLOR = (120, 180, 255)


class Canvas:
    """简单的 RGB 画布, 支持像素写、直线、矩形与点阵文字。"""

    def __init__(self, width: int, height: int,
                 background: tuple[int, int, int] = (0, 0, 0)):
        self.width = width
        self.height = height
        self.buf = bytearray(background) * (width * height)

    def put(self, x: int, y: int, color: tuple[int, int, int]) -> None:
        if 0 <= x < self.width and 0 <= y < self.height:
            i = (y * self.width + x) * 3
            self.buf[i:i + 3] = bytes(color)

    def line(self, x0: float, y0: float, x1: float, y1: float,
             color: tuple[int, int, int]) -> None:
        x0i, y0i, x1i, y1i = round(x0), round(y0), round(x1), round(y1)
        dx = abs(x1i - x0i)
        dy = -abs(y1i - y0i)
        sx = 1 if x0i < x1i else -1
        sy = 1 if y0i < y1i else -1
        err = dx + dy
        while True:
            self.put(x0i, y0i, color)
            if x0i == x1i and y0i == y1i:
                break
            e2 = 2 * err
            if e2 >= dy:
                err += dy
                x0i += sx
            if e2 <= dx:
                err += dx
                y0i += sy

    def rect(self, x: int, y: int, w: int, h: int,
             color: tuple[int, int, int]) -> None:
        for i in range(w):
            self.put(x + i, y, color)
            self.put(x + i, y + h - 1, color)
        for j in range(h):
            self.put(x, y + j, color)
            self.put(x + w - 1, y + j, color)

    def circle(self, cx: float, cy: float, radius: int,
               color: tuple[int, int, int]) -> None:
        cxi, cyi = round(cx), round(cy)
        for ang in range(0, 360, 6):
            import math
            x = cxi + round(radius * math.cos(math.radians(ang)))
            y = cyi + round(radius * math.sin(math.radians(ang)))
            self.put(x, y, color)

    def text(self, x: int, y: int, content: str,
             color: tuple[int, int, int] = (255, 255, 255),
             scale: int = 1) -> None:
        cx = x
        for ch in content.upper():
            glyph = _FONT.get(ch, _FONT[" "])
            for row, bits in enumerate(glyph):
                for col, bit in enumerate(bits):
                    if bit == "1":
                        for sy in range(scale):
                            for sx in range(scale):
                                self.put(cx + col * scale + sx,
                                         y + row * scale + sy, color)
            cx += 6 * scale

    def paste_rgb(self, rgb: bytearray, w: int, h: int,
                  ox: int, oy: int) -> None:
        for y in range(h):
            src = y * w * 3
            dst = ((oy + y) * self.width + ox) * 3
            self.buf[dst:dst + w * 3] = rgb[src:src + w * 3]

    def save_png(self, path: str) -> None:
        raw = bytearray()
        stride = self.width * 3
        for y in range(self.height):
            raw.append(0)  # filter type 0
            raw.extend(self.buf[y * stride:(y + 1) * stride])
        compressed = zlib.compress(bytes(raw), 9)

        def chunk(tag: bytes, payload: bytes) -> bytes:
            return (struct.pack(">I", len(payload)) + tag + payload
                    + struct.pack(">I", zlib.crc32(tag + payload) & 0xffffffff))

        ihdr = struct.pack(">IIBBBBB", self.width, self.height, 8, 2, 0, 0, 0)
        with open(path, "wb") as fh:
            fh.write(b"\x89PNG\r\n\x1a\n")
            fh.write(chunk(b"IHDR", ihdr))
            fh.write(chunk(b"IDAT", compressed))
            fh.write(chunk(b"IEND", b""))


def render_proof(path: str,
                 left_rgb: bytearray, right_rgb: bytearray,
                 mono_width: int, height: int,
                 matches: list[Match],
                 spec: RegionSpec,
                 frame_index: int, fps: float,
                 vertical: VerticalVerdict,
                 eye_summary: str) -> str:
    """绘制并保存两眼并排校样 PNG, 返回路径。"""
    canvas = Canvas(mono_width * 2, height + INFO_BAR, (24, 24, 24))
    canvas.paste_rgb(left_rgb, mono_width, height, 0, INFO_BAR)
    canvas.paste_rgb(right_rgb, mono_width, height, mono_width, INFO_BAR)

    # 区域描边(两眼同坐标各画一次)。
    for region in spec.regions:
        color = NEAR_COLOR if region.depth == "near" else FAR_COLOR
        for ox in (0, mono_width):
            canvas.rect(ox + region.x, INFO_BAR + region.y,
                        region.w, region.h, color)

    for idx, m in enumerate(matches):
        col = LINE_COLORS.get(m.confidence, RIGHT_MARK)
        canvas.line(m.lx, INFO_BAR + m.ly,
                    mono_width + m.rx, INFO_BAR + m.ry, col)
        canvas.circle(m.lx, INFO_BAR + m.ly, 5, LEFT_MARK)
        canvas.circle(mono_width + m.rx, INFO_BAR + m.ry, 5, RIGHT_MARK)
        # 自动点隔一个标一个并按奇偶上下错位, 避免标签互相压盖;
        # 用户点始终标注。完整编号在 CSV 中逐点可查。
        if m.source != "user" and idx % 2 == 1:
            continue
        dy_lab = -10 if idx % 2 == 0 else 8
        canvas.text(int(m.lx) + 7, INFO_BAR + int(m.ly) + dy_lab,
                    m.point_id, LEFT_MARK)
        canvas.text(mono_width + int(m.rx) + 7,
                    INFO_BAR + int(m.ry) + dy_lab, m.point_id, RIGHT_MARK)

    t = frame_index / fps if fps else 0.0
    header = (f"F{frame_index} T{t:.3f}S N{len(matches)} "
              f"V-{vertical.kind} EYE-{eye_summary} "
              "GRN-HI ORG-MED YEL-L RED-R BLU-FAR PNK-NEAR")
    canvas.text(6, 5, header[:104], (255, 255, 255))
    canvas.save_png(path)
    return path


def write_csv(path: str, matches: list[Match],
              frame_index: int, fps: float) -> None:
    """逐点 CSV, 坐标与偏差均为还原后的单眼像素尺度。"""
    t = frame_index / fps if fps else 0.0
    with open(path, "w", newline="", encoding="utf-8") as fh:
        writer = csv.writer(fh)
        writer.writerow([
            "frame_index", "time_sec", "point_id", "source", "depth",
            "left_x", "left_y", "right_x", "right_y",
            "dx(right-left)", "dy(right-left)",
            "ncc", "reverse_error_px", "confidence", "note",
        ])
        for m in matches:
            writer.writerow([
                frame_index, f"{t:.6f}", m.point_id, m.source,
                m.depth or "",
                f"{m.lx:.3f}", f"{m.ly:.3f}",
                f"{m.rx:.3f}", f"{m.ry:.3f}",
                f"{m.dx:+.3f}", f"{m.dy:+.3f}",
                f"{m.ncc:.4f}", f"{m.reverse_error:.3f}",
                m.confidence, m.note,
            ])
