"""最小 PNG 读写，仅依赖标准库（zlib/struct）。

支持范围刻意收窄到本任务需要的格式：
- 读取：8 位或 16 位灰度（color type 0）、8 位真彩色（color type 2）；
  不支持隔行扫描、调色板和 alpha，遇到即抛出明确错误。
- 写入：8 位灰度或 8 位 RGB，无隔行。

像素值均按线性数据处理：读 16 位灰度时右移 8 位归一到 [0,255]，
不施加任何 sRGB 传递曲线（显微线性灰度图不应被伽马化）。
"""

from __future__ import annotations

import struct
import zlib
from typing import List, Sequence, Tuple

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
#: color type -> 每像素通道数
_CHANNELS = {0: 1, 2: 3}


class PngError(ValueError):
    """PNG 数据不在本模块支持范围内或文件损坏。"""


def _chunk(tag: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


def _iter_chunks(blob: bytes):
    if not blob.startswith(PNG_SIGNATURE):
        raise PngError("不是合法的 PNG 文件（签名不匹配）")
    pos = len(PNG_SIGNATURE)
    while pos < len(blob):
        (length,) = struct.unpack(">I", blob[pos:pos + 4])
        tag = blob[pos + 4:pos + 8]
        data = blob[pos + 8:pos + 8 + length]
        (crc,) = struct.unpack(">I", blob[pos + 8 + length:pos + 12 + length])
        if zlib.crc32(tag + data) & 0xFFFFFFFF != crc:
            raise PngError(f"PNG 数据块 {tag!r} CRC 校验失败")
        yield tag, data
        pos += 12 + length
        if tag == b"IEND":
            break


def _unfilter(raw: bytes, height: int, stride: int, channels: int, depth: int) -> bytes:
    """还原 PNG 自适应滤波（0-4 五种类型）。"""
    bpp = max(1, channels * depth // 8)  # 每像素字节数，位深 <8 时按 1 字节
    out = bytearray(height * stride)
    prev = bytearray(stride)
    pos = 0
    for r in range(height):
        ftype = raw[pos]
        pos += 1
        line = bytearray(raw[pos:pos + stride])
        pos += stride
        if ftype == 0:
            pass
        elif ftype == 1:  # Sub
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif ftype == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ftype == 3:  # Average
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                if pa <= pb and pa <= pc:
                    pr = a
                elif pb <= pc:
                    pr = b
                else:
                    pr = c
                line[i] = (line[i] + pr) & 0xFF
        else:
            raise PngError(f"不支持的 PNG 滤波器类型 {ftype}")
        out[r * stride:(r + 1) * stride] = line
        prev = line
    return bytes(out)


def read_png(path: str) -> Tuple[List[List[int]], int, int]:
    """读取 PNG，返回 (像素二维表, 高 H, 宽 W)。

    灰度图每格为 0..255 的强度；RGB 图每格为 (r, g, b) 三元组。
    调用方可用 :func:`is_rgb` 区分。
    """
    with open(path, "rb") as fh:
        blob = fh.read()
    width = height = bit_depth = color_type = interlace = None
    idat = bytearray()
    for tag, data in _iter_chunks(blob):
        if tag == b"IHDR":
            (width, height, bit_depth, color_type, comp, filt, interlace) = struct.unpack(
                ">IIBBBBB", data
            )
            if comp != 0 or filt != 0:
                raise PngError("不支持的 PNG 压缩/滤波方式")
        elif tag == b"IDAT":
            idat += data
        elif tag == b"PLTE":
            raise PngError("调色板 PNG 不在支持范围内，请先转为灰度或真彩色")
    if interlace:
        raise PngError("隔行扫描 PNG 不在支持范围内")
    if color_type not in _CHANNELS:
        raise PngError(f"仅支持灰度/真彩色 PNG，收到 color type={color_type}")
    if bit_depth not in (8, 16):
        raise PngError(f"仅支持 8/16 位位深，收到 bit depth={bit_depth}")
    channels = _CHANNELS[color_type]
    if color_type == 2 and bit_depth != 8:
        raise PngError("真彩色 PNG 仅支持 8 位")

    raw = zlib.decompress(bytes(idat))
    stride = (width * channels * bit_depth + 7) // 8
    pixels = _unfilter(raw, height, stride, channels, bit_depth)

    image: List[List] = [[0] * width for _ in range(height)]
    if bit_depth == 8:
        for r in range(height):
            base = r * stride
            if channels == 1:
                image[r] = list(pixels[base:base + width])
            else:
                image[r] = [
                    tuple(pixels[base + 3 * c:base + 3 * c + 3]) for c in range(width)
                ]
    else:  # 16 位灰度：大端，右移 8 位归一化
        for r in range(height):
            base = r * width * 2
            image[r] = [
                (pixels[base + 2 * c] << 8 | pixels[base + 2 * c + 1]) >> 8
                for c in range(width)
            ]
    return image, height, width


def is_rgb(image: Sequence[Sequence]) -> bool:
    """判断读入的图像是否为 RGB（首格为元组）。"""
    return isinstance(image[0][0], tuple)


def _encode(raw: bytes, height: int, stride: int) -> bytes:
    """统一用滤波器 0（None）编码，简单且对本任务的小图足够。"""
    scanlines = bytearray()
    for r in range(height):
        scanlines.append(0)
        scanlines += raw[r * stride:(r + 1) * stride]
    return zlib.compress(bytes(scanlines), 9)


def write_gray_png(path: str, image: Sequence[Sequence[int]]) -> None:
    """把 0..255 的二维强度表写成 8 位灰度 PNG。"""
    height, width = len(image), len(image[0])
    raw = bytearray(height * width)
    for r, row in enumerate(image):
        for c, v in enumerate(row):
            raw[r * width + c] = max(0, min(255, int(round(v))))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    blob = (
        PNG_SIGNATURE
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", _encode(bytes(raw), height, width))
        + _chunk(b"IEND", b"")
    )
    with open(path, "wb") as fh:
        fh.write(blob)


def write_rgb_png(path: str, image: Sequence[Sequence[Tuple[int, int, int]]]) -> None:
    """把 RGB 二维表写成 8 位真彩色 PNG。"""
    height, width = len(image), len(image[0])
    stride = width * 3
    raw = bytearray(height * stride)
    for r, row in enumerate(image):
        for c, px in enumerate(row):
            for k, v in enumerate(px):
                raw[r * stride + 3 * c + k] = max(0, min(255, int(round(v))))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    blob = (
        PNG_SIGNATURE
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", _encode(bytes(raw), height, stride))
        + _chunk(b"IEND", b"")
    )
    with open(path, "wb") as fh:
        fh.write(blob)
