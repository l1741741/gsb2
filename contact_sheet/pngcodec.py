"""无第三方依赖的 PNG 读写 (8-bit, 支持 RGB/RGBA/灰度/调色板)。

ffmpeg 抽出的 PNG 统一用 ``-pix_fmt rgb24`` 输出, 但解码器仍尽量兼容
常见 PNG (包括 ffmpeg 可能产出的 RGBA / 灰度 / 调色板)。
写盘只写 RGB888 (接触表与单帧标注都不需要透明通道)。
"""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Tuple, Union

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

# PNG 颜色类型 -> 每像素通道数
_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}


class PngError(ValueError):
    pass


@dataclass
class PNGImage:
    width: int
    height: int
    channels: int
    pixels: bytes  # 按行打包的原始像素 (无行首滤波字节)

    @property
    def rgb(self) -> bytes:
        """返回 RGB888 像素 (必要时丢弃 alpha / 复制灰度)。"""
        if self.channels == 3:
            return self.pixels
        out = bytearray(self.width * self.height * 3)
        px = self.pixels
        if self.channels == 4:  # RGBA
            out[0::3] = px[0::4]
            out[1::3] = px[1::4]
            out[2::3] = px[2::4]
        elif self.channels == 1:  # 灰度
            out[0::3] = px
            out[1::3] = px
            out[2::3] = px
        elif self.channels == 2:  # 灰度 + alpha
            out[0::3] = px[0::2]
            out[1::3] = px[0::2]
            out[2::3] = px[0::2]
        else:  # 调色板已在解码时展开为 RGB
            raise PngError(f"不支持的通道数 {self.channels}")
        return bytes(out)


def _chunk(tag: bytes, data: bytes) -> bytes:
    chunk = tag + data
    return struct.pack(">I", len(data)) + chunk + struct.pack(">I", zlib.crc32(chunk) & 0xFFFFFFFF)


def encode_png(width: int, height: int, rgb: Union[bytes, bytearray]) -> bytes:
    """把 RGB888 像素编码为 PNG 字节 (filter 0 + zlib)。"""
    expected = width * height * 3
    if len(rgb) < expected:
        raise PngError(f"RGB 数据长度 {len(rgb)} < {expected}")
    raw = bytearray()
    stride = width * 3
    for y in range(height):
        raw.append(0)  # filter type 0: None
        raw.extend(rgb[y * stride:(y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (PNG_SIGNATURE + _chunk(b"IHDR", ihdr)
            + _chunk(b"IDAT", zlib.compress(bytes(raw), 6))
            + _chunk(b"IEND", b""))


def write_png(path: Union[str, Path], width: int, height: int,
              rgb: Union[bytes, bytearray]) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(encode_png(width, height, rgb))
    return path


def read_png(path: Union[str, Path]) -> PNGImage:
    data = Path(path).read_bytes()
    if data[:8] != PNG_SIGNATURE:
        raise PngError(f"{path} 不是 PNG 文件")
    pos = 8
    width = height = bit_depth = color_type = None
    idat = bytearray()
    palette = b""
    trns = b""
    while pos + 8 <= len(data):
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        tag = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if tag == b"IHDR":
            width, height, bit_depth, color_type, _comp, _filt, _inter = struct.unpack(
                ">IIBBBBB", body)
        elif tag == b"PLTE":
            palette = body
        elif tag == b"tRNS":
            trns = body
        elif tag == b"IDAT":
            idat.extend(body)
        elif tag == b"IEND":
            break
    if width is None or color_type is None:
        raise PngError(f"{path} 缺少 IHDR")
    if bit_depth != 8:
        raise PngError(f"{path}: 暂只支持 8-bit PNG (bit_depth={bit_depth})")
    if color_type == 3:
        return _read_palette(width, height, zlib.decompress(bytes(idat)), palette, trns, path)
    channels = _CHANNELS.get(color_type)
    if channels is None:
        raise PngError(f"{path}: 不支持的 PNG 颜色类型 {color_type}")
    raw = zlib.decompress(bytes(idat))
    pixels = _unfilter(raw, width, height, channels)
    return PNGImage(width, height, channels, pixels)


def _unfilter(raw: bytes, width: int, height: int, channels: int) -> bytes:
    stride = width * channels
    out = bytearray(stride * height)
    prev = bytearray(stride)
    i = 0
    for y in range(height):
        filter_type = raw[i]
        i += 1
        line = bytearray(raw[i:i + stride])
        i += stride
        if len(line) != stride:
            raise PngError("PNG 扫描行长度不足")
        for x in range(stride):
            left = line[x - channels] if x >= channels else 0
            up = prev[x]
            up_left = prev[x - channels] if x >= channels else 0
            if filter_type == 1:  # Sub
                line[x] = (line[x] + left) & 0xFF
            elif filter_type == 2:  # Up
                line[x] = (line[x] + up) & 0xFF
            elif filter_type == 3:  # Average
                line[x] = (line[x] + (left + up) // 2) & 0xFF
            elif filter_type == 4:  # Paeth
                pred = left + up - up_left
                pa, pb, pc = abs(pred - left), abs(pred - up), abs(pred - up_left)
                if pa <= pb and pa <= pc:
                    predictor = left
                elif pb <= pc:
                    predictor = up
                else:
                    predictor = up_left
                line[x] = (line[x] + predictor) & 0xFF
            elif filter_type != 0:
                raise PngError(f"未知 PNG 滤波类型 {filter_type}")
        out[y * stride:(y + 1) * stride] = line
        prev = line
    return bytes(out)


def _read_palette(width: int, height: int, raw: bytes, palette: bytes,
                  trns: bytes, path: Path) -> PNGImage:
    indexed = _unfilter(raw, width, height, 1)
    colors = [tuple(palette[i:i + 3]) for i in range(0, len(palette), 3)]
    alpha = [255] * len(colors)
    for i, a in enumerate(trns):
        if i < len(alpha):
            alpha[i] = a
    has_alpha = any(a != 255 for a in alpha)
    out = bytearray(width * height * (4 if has_alpha else 3))
    for i, idx in enumerate(indexed):
        if idx >= len(colors):
            raise PngError(f"{path}: 调色板索引越界 {idx}")
        r, g, b = colors[idx]
        if has_alpha:
            j = i * 4
            out[j:j + 4] = bytes((r, g, b, alpha[idx]))
        else:
            j = i * 3
            out[j:j + 3] = bytes((r, g, b))
    return PNGImage(width, height, 4 if has_alpha else 3, bytes(out))


def luma(rgb_pixels: bytes, width: int, height: int) -> bytes:
    """RGB888 -> 亮度序列 (BT.601 整数近似)。"""
    out = bytearray(width * height)
    for i in range(width * height):
        r, g, b = rgb_pixels[3 * i], rgb_pixels[3 * i + 1], rgb_pixels[3 * i + 2]
        out[i] = (77 * r + 150 * g + 29 * b) >> 8
    return bytes(out)
