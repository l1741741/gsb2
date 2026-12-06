"""零依赖 PNG 读写（仅标准库 zlib/struct）。

支持本工具需要的子集：
- 读取：灰度(颜色类型 0) / RGB(2) / 调色板(3) / 灰度+alpha(4) / RGBA(6)，
  位深 1/2/4/8/16（调色板与小位深灰度会展开为 8 位）。
- 写入：8 位灰度、16 位灰度（标签图）、8 位 RGB（可视化/叠加图）。

坐标约定与原图一致：数组第一维是行 y，第二维是列 x。
"""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass
from typing import List, Optional, Sequence, Tuple

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

COLOR_GRAY = 0
COLOR_RGB = 2
COLOR_PALETTE = 3
COLOR_GRAY_ALPHA = 4
COLOR_RGBA = 6


class PngError(ValueError):
    pass


@dataclass
class PngImage:
    width: int
    height: int
    bit_depth: int
    color_type: int
    # 解码后的像素字节：
    #  color_type=0,depth=8  -> 每像素 1 字节灰度
    #  color_type=0,depth=16 -> 每像素 2 字节（大端）
    #  color_type=2          -> 每像素 3 字节 RGB
    #  color_type=6          -> 每像素 4 字节 RGBA
    #  color_type=3          -> 调色板索引字节（深度<8 已按字节展开）
    data: bytes
    palette: Optional[List[Tuple[int, int, int]]] = None

    def gray8(self) -> bytearray:
        """返回 W*H 的 8 位灰度数组（调色板/RGB/RGBA 做亮度或取通道）。"""
        w, h = self.width, self.height
        n = w * h
        out = bytearray(n)
        ct, bd = self.color_type, self.bit_depth
        d = self.data
        if ct == COLOR_GRAY and bd == 8:
            return bytearray(d)
        if ct == COLOR_GRAY and bd == 16:
            for i in range(n):
                v = (d[2 * i] << 8) | d[2 * i + 1]
                out[i] = v >> 8
            return out
        if ct == COLOR_GRAY and bd < 8:
            # 已展开为每像素 1 字节、取值 0..(2^bd-1)
            scale = 255 // ((1 << bd) - 1)
            for i in range(n):
                out[i] = min(255, d[i] * scale)
            return out
        if ct == COLOR_PALETTE:
            pal = self.palette or []
            for i in range(n):
                idx = d[i]
                if idx < len(pal):
                    r, g, b = pal[idx]
                    out[i] = (r * 299 + g * 587 + b * 114) // 1000
                else:
                    out[i] = 0
            return out
        if ct == COLOR_RGB:
            for i in range(n):
                r, g, b = d[3 * i], d[3 * i + 1], d[3 * i + 2]
                out[i] = (r * 299 + g * 587 + b * 114) // 1000
            return out
        if ct == COLOR_RGBA:
            for i in range(n):
                r, g, b = d[4 * i], d[4 * i + 1], d[4 * i + 2]
                out[i] = (r * 299 + g * 587 + b * 114) // 1000
            return out
        if ct == COLOR_GRAY_ALPHA and bd == 8:
            for i in range(n):
                out[i] = d[2 * i]
            return out
        raise PngError(f"不支持的 PNG 颜色类型/位深: {ct}/{bd}")


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _unfilter(raw: bytes, w: int, h: int, bpp: int, stride: int) -> bytes:
    """对带滤波器字节的扫描线数据做反滤波。stride 为每行像素字节数。"""
    out = bytearray(stride * h)
    pos = 0
    prev = bytearray(stride)
    for y in range(h):
        ftype = raw[pos]
        pos += 1
        line = bytearray(raw[pos:pos + stride])
        pos += stride
        if ftype == 0:
            recon = line
        elif ftype == 1:  # Sub
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + left) & 0xFF
            recon = line
        elif ftype == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
            recon = line
        elif ftype == 3:  # Average
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
            recon = line
        elif ftype == 4:  # Paeth
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                up = prev[i]
                upleft = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(left, up, upleft)) & 0xFF
            recon = line
        else:
            raise PngError(f"未知 PNG 滤波类型 {ftype}")
        out[y * stride:(y + 1) * stride] = recon
        prev = bytearray(recon)
    return bytes(out)


def read_png(path: str) -> PngImage:
    with open(path, "rb") as f:
        blob = f.read()
    if blob[:8] != PNG_SIGNATURE:
        raise PngError(f"不是 PNG 文件: {path}")
    pos = 8
    width = height = bit_depth = color_type = 0
    palette: Optional[List[Tuple[int, int, int]]] = None
    idat = bytearray()
    while pos + 8 <= len(blob):
        length = struct.unpack(">I", blob[pos:pos + 4])[0]
        ctype = blob[pos + 4:pos + 8]
        chunk = blob[pos + 8:pos + 8 + length]
        pos += 8 + length + 4  # 跳过 CRC
        if ctype == b"IHDR":
            width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(">IIBBBBB", chunk)
            if comp != 0 or filt != 0:
                raise PngError("仅支持标准 PNG（compression=0, filter=0）")
            if interlace != 0:
                raise PngError("不支持隔行扫描 PNG")
        elif ctype == b"PLTE":
            palette = [tuple(chunk[i:i + 3]) for i in range(0, len(chunk), 3)]  # type: ignore
        elif ctype == b"IDAT":
            idat.extend(chunk)
        elif ctype == b"IEND":
            break
    if width == 0 or height == 0:
        raise PngError(f"PNG 尺寸非法: {path}")
    raw = zlib.decompress(bytes(idat))

    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[color_type]
    if color_type == COLOR_PALETTE:
        if bit_depth not in (1, 2, 4, 8):
            raise PngError(f"调色板位深不支持: {bit_depth}")
        stride = (width * bit_depth + 7) // 8
        bpp = 1
        decoded = _unfilter(raw, width, height, bpp, stride)
        if bit_depth == 8:
            data = decoded
        else:
            # 展开为每像素 1 字节的调色板索引
            out = bytearray(width * height)
            mask = (1 << bit_depth) - 1
            for y in range(height):
                row = decoded[y * stride:(y + 1) * stride]
                for x in range(width):
                    bit_start = x * bit_depth
                    byte_i = bit_start >> 3
                    shift = 8 - bit_depth - (bit_start & 7)
                    out[y * width + x] = (row[byte_i] >> shift) & mask
            data = bytes(out)
    elif color_type == COLOR_GRAY and bit_depth in (1, 2, 4, 8):
        stride = (width * bit_depth + 7) // 8
        decoded = _unfilter(raw, width, height, 1, stride)
        if bit_depth == 8:
            data = decoded
        else:
            out = bytearray(width * height)
            mask = (1 << bit_depth) - 1
            for y in range(height):
                row = decoded[y * stride:(y + 1) * stride]
                for x in range(width):
                    bit_start = x * bit_depth
                    byte_i = bit_start >> 3
                    shift = 8 - bit_depth - (bit_start & 7)
                    out[y * width + x] = (row[byte_i] >> shift) & mask
            data = bytes(out)
    elif bit_depth == 16 and color_type in (0, 2, 4, 6):
        bpp = channels * 2
        stride = width * bpp
        data = _unfilter(raw, width, height, bpp, stride)
    elif bit_depth == 8 and color_type in (0, 2, 4, 6):
        bpp = channels
        stride = width * bpp
        data = _unfilter(raw, width, height, bpp, stride)
    else:
        raise PngError(f"不支持的 PNG 位深/颜色类型: {bit_depth}/{color_type}")

    return PngImage(width, height, bit_depth, color_type, data, palette)


def _chunk(ctype: bytes, payload: bytes) -> bytes:
    return (
        struct.pack(">I", len(payload))
        + ctype
        + payload
        + struct.pack(">I", zlib.crc32(ctype + payload) & 0xFFFFFFFF)
    )


def _write_png(path: str, width: int, height: int, bit_depth: int, color_type: int,
               scanlines: List[bytes], extra_chunks: Optional[List[bytes]] = None) -> None:
    if len(scanlines) != height:
        raise PngError("扫描线数量与高度不一致")
    raw = b"".join(b"\x00" + line for line in scanlines)  # 每行 filter=None
    ihdr = struct.pack(">IIBBBBB", width, height, bit_depth, color_type, 0, 0, 0)
    parts = [PNG_SIGNATURE, _chunk(b"IHDR", ihdr)]
    if extra_chunks:
        parts.extend(extra_chunks)
    parts.append(_chunk(b"IDAT", zlib.compress(raw, 6)))
    parts.append(_chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(b"".join(parts))


def write_gray8(path: str, width: int, height: int, pixels: Sequence[int],
                 text: Optional[dict] = None) -> None:
    """写 8 位灰度 PNG。pixels 长度 W*H，取值 0..255。"""
    if len(pixels) != width * height:
        raise PngError("像素数量与尺寸不一致")
    lines = [bytes(pixels[y * width:(y + 1) * width]) for y in range(height)]
    extras = [_text_chunk(text)] if text else None
    _write_png(path, width, height, 8, COLOR_GRAY, lines, extras)


def write_gray16(path: str, width: int, height: int, values: Sequence[int],
                text: Optional[dict] = None) -> None:
    """写 16 位大端灰度 PNG（标签图）。values 长度 W*H。"""
    if len(values) != width * height:
        raise PngError("像素数量与尺寸不一致")
    lines = []
    for y in range(height):
        row = bytearray(width * 2)
        base = y * width
        for x in range(width):
            v = int(values[base + x]) & 0xFFFF
            row[2 * x] = (v >> 8) & 0xFF
            row[2 * x + 1] = v & 0xFF
        lines.append(bytes(row))
    extras = [_text_chunk(text)] if text else None
    _write_png(path, width, height, 16, COLOR_GRAY, lines, extras)


def write_rgb8(path: str, width: int, height: int, rgb: Sequence[int],
               text: Optional[dict] = None) -> None:
    """写 8 位 RGB PNG。rgb 长度 W*H*3。"""
    if len(rgb) != width * height * 3:
        raise PngError("RGB 数据长度与尺寸不一致")
    lines = [bytes(rgb[y * width * 3:(y + 1) * width * 3]) for y in range(height)]
    extras = [_text_chunk(text)] if text else None
    _write_png(path, width, height, 8, COLOR_RGB, lines, extras)


def _text_chunk(text: dict) -> bytes:
    # tEXt 块：keyword\0latin1 text
    payload = b""
    for k, v in text.items():
        payload += k.encode("latin-1", "replace") + b"\x00" + str(v).encode("latin-1", "replace")
    return _chunk(b"tEXt", payload)
