"""极简但严格的 PNG 读写器：只支持 8/16 位、RGB(类型2)/RGBA(类型6)、非隔行。

为什么自己实现：任务要求精确核对 16 位码值与透明度，而环境里没有 numpy/Pillow，
且第三方图像库对 16 位 RGB PNG 的读取方式并不统一。标准库 ``zlib`` + ``struct``
足以完整实现 PNG 过滤还原与编码，保证读入的码值就是文件里的码值。

本模块不做任何颜色空间转换。
"""
from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

COLOR_TYPE_RGB = 2
COLOR_TYPE_RGBA = 6
#: PNG 颜色类型 -> 每像素通道数（本工具只处理 RGB / RGBA）
COLOR_TYPE_CHANNELS = {COLOR_TYPE_RGB: 3, COLOR_TYPE_RGBA: 4}


class PNGError(ValueError):
    """PNG 结构或编码不受支持 / 已损坏。"""


@dataclass
class PNGImage:
    """解码后的 PNG 像素。

    ``pixels`` 是长度 ``width * height * channels`` 的整数序列，按行优先、
    通道交织排列；16 位时每个样本是 0..65535 的整数（已按大端还原）。
    """

    width: int
    height: int
    bit_depth: int
    color_type: int
    pixels: List[int]
    source: Optional[str] = None
    interlaced: bool = False
    profile: Dict[str, object] = field(default_factory=dict)

    @property
    def channels(self) -> int:
        return COLOR_TYPE_CHANNELS[self.color_type]

    @property
    def max_code(self) -> int:
        return 255 if self.bit_depth == 8 else 65535

    def pixel(self, x: int, y: int) -> Tuple[int, ...]:
        """返回 (r, g, b) 或 (r, g, b, a) 原始码值。"""
        if not (0 <= x < self.width and 0 <= y < self.height):
            raise IndexError(f"像素坐标越界: ({x},{y}) 不在 {self.width}x{self.height} 内")
        c = self.channels
        i = (y * self.width + x) * c
        return tuple(self.pixels[i : i + c])

    def alpha_codes(self) -> Optional[List[int]]:
        if self.color_type != COLOR_TYPE_RGBA:
            return None
        c = 4
        return [self.pixels[(y * self.width + x) * c + 3]
                for y in range(self.height) for x in range(self.width)]


# ---------------------------------------------------------------------------
# 读取
# ---------------------------------------------------------------------------

def _read_chunks(data: bytes):
    if data[:8] != PNG_SIGNATURE:
        raise PNGError("不是 PNG 文件（签名不匹配）")
    pos = 8
    chunks: List[Tuple[bytes, bytes]] = []
    while pos + 8 <= len(data):
        (length,) = struct.unpack(">I", data[pos : pos + 4])
        ctype = data[pos + 4 : pos + 8]
        body_start = pos + 8
        body_end = body_start + length
        if body_end + 4 > len(data):
            raise PNGError(f"PNG 块 {ctype!r} 长度超出文件")
        body = data[body_start:body_end]
        (crc_stored,) = struct.unpack(">I", data[body_end : body_end + 4])
        crc_calc = zlib.crc32(ctype + body) & 0xFFFFFFFF
        if crc_stored != crc_calc:
            raise PNGError(f"PNG 块 {ctype.decode('ascii', 'replace')} CRC 校验失败")
        chunks.append((ctype, body))
        pos = body_end + 4
        if ctype == b"IEND":
            break
    return chunks


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _unfilter_scanlines(raw: bytes, width: int, channels: int, bit_depth: int) -> bytes:
    bpp = channels * (bit_depth // 8)  # 每像素字节数（8位=通道数，16位=2*通道数）
    stride = width * bpp
    out = bytearray()
    prev = bytearray(stride)
    pos = 0
    y = 0
    while pos < len(raw):
        if y >= 100_000_000:  # 防御性上限
            raise PNGError("PNG 扫描行数量异常")
        ftype = raw[pos]
        pos += 1
        line = bytearray(raw[pos : pos + stride])
        if len(line) < stride:
            raise PNGError("IDAT 解压数据不足，扫描行被截断")
        pos += stride
        if ftype == 0:  # None
            pass
        elif ftype == 1:  # Sub：左侧为当前行已重建字节
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + left) & 0xFF
        elif ftype == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ftype == 3:  # Average
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + (left + prev[i]) // 2) & 0xFF
        elif ftype == 4:  # Paeth
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                up = prev[i]
                ul = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(left, up, ul)) & 0xFF
        else:
            raise PNGError(f"不支持的 PNG 过滤类型: {ftype}")
        out.extend(line)
        prev = bytearray(line)
        y += 1
    return bytes(out)


def read_png(path: str | Path) -> PNGImage:
    """读取 PNG 文件为 :class:`PNGImage`。"""
    path = Path(path)
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise PNGError(f"无法读取 {path}: {exc}") from exc
    return decode_png(data, source=str(path))


def decode_png(data: bytes, source: Optional[str] = None) -> PNGImage:
    chunks = _read_chunks(data)
    ihdr = next((body for ctype, body in chunks if ctype == b"IHDR"), None)
    if ihdr is None:
        raise PNGError("缺少 IHDR 块")
    width, height, bit_depth, color_type, compression, filt, interlace = struct.unpack(
        ">IIBBBBB", ihdr
    )
    if compression != 0 or filt != 0:
        raise PNGError("不支持的 PNG 压缩/滤波方法")
    if interlace != 0:
        raise PNGError("暂不支持 Adam7 隔行 PNG，请先导出为非隔行 PNG")
    if bit_depth not in (8, 16):
        raise PNGError(f"仅支持 8/16 位 PNG，收到位深 {bit_depth}")
    if color_type not in COLOR_TYPE_CHANNELS:
        raise PNGError(
            f"仅支持 RGB(类型2)/RGBA(类型6) PNG，收到颜色类型 {color_type}"
            "（灰度/调色板/灰度+Alpha 请先在导出时转为 RGB/RGBA）"
        )

    idat = b"".join(body for ctype, body in chunks if ctype in (b"IDAT", b"fdAT"))
    try:
        raw = zlib.decompress(idat)
    except zlib.error as exc:
        raise PNGError(f"IDAT zlib 解压失败: {exc}") from exc

    channels = COLOR_TYPE_CHANNELS[color_type]
    scanned = _unfilter_scanlines(raw, width, channels, bit_depth)
    sample_bytes = bit_depth // 8
    stride = width * channels * sample_bytes
    if len(scanned) < height * stride:
        raise PNGError("还原后的像素数据长度不足")

    pixels: List[int] = []
    if bit_depth == 8:
        for y in range(height):
            row = scanned[y * stride : (y + 1) * stride]
            pixels.extend(row)
    else:
        for y in range(height):
            row = scanned[y * stride : (y + 1) * stride]
            for i in range(0, stride, 2):
                pixels.append((row[i] << 8) | row[i + 1])

    profile: Dict[str, object] = {}
    for ctype, body in chunks:
        if ctype == b"sRGB" and len(body) >= 1:
            profile["srgb_rendering_intent"] = body[0]
        elif ctype == b"gAMA" and len(body) >= 4:
            (gamma,) = struct.unpack(">I", body[:4])
            profile["gamma"] = gamma / 100000.0
        elif ctype == b"iCCP":
            try:
                name, rest = body.split(b"\x00", 1)
                method = rest[0]
                comp = rest[1:]
                if method == 0:
                    prof = zlib.decompress(comp)
                    profile["icc_profile_name"] = name.decode("latin-1", "replace")
                    profile["icc_profile_bytes"] = len(prof)
            except (ValueError, zlib.error):
                pass
        elif ctype == b"tEXt":
            try:
                kw, txt = body.split(b"\x00", 1)
                profile[f"text:{kw.decode('latin-1')}"] = txt.decode("latin-1", "replace")
            except ValueError:
                pass

    return PNGImage(
        width=width,
        height=height,
        bit_depth=bit_depth,
        color_type=color_type,
        pixels=pixels,
        source=str(source) if source else None,
        interlaced=False,
        profile=profile,
    )


# ---------------------------------------------------------------------------
# 写入
# ---------------------------------------------------------------------------

def _chunk(ctype: bytes, body: bytes) -> bytes:
    return (
        struct.pack(">I", len(body))
        + ctype
        + body
        + struct.pack(">I", zlib.crc32(ctype + body) & 0xFFFFFFFF)
    )


def encode_png(
    width: int,
    height: int,
    bit_depth: int,
    color_type: int,
    pixels: Sequence[int],
    *,
    srgb: bool = True,
    software: str = "lutproof",
    compress_level: int = 6,
) -> bytes:
    """把交织码值序列编码为 PNG 字节。``pixels`` 取值范围必须与位深匹配。"""
    if bit_depth not in (8, 16):
        raise PNGError(f"仅支持写出 8/16 位，收到 {bit_depth}")
    if color_type not in COLOR_TYPE_CHANNELS:
        raise PNGError(f"仅支持写出 RGB/RGBA，收到颜色类型 {color_type}")
    channels = COLOR_TYPE_CHANNELS[color_type]
    expected = width * height * channels
    if len(pixels) != expected:
        raise PNGError(f"像素数量 {len(pixels)} 与 {width}x{height}x{channels}={expected} 不符")
    max_code = 255 if bit_depth == 8 else 65535

    raw = bytearray()
    if bit_depth == 8:
        for v in pixels:
            if not 0 <= v <= max_code:
                raise PNGError(f"8 位码值越界: {v}")
        stride = width * channels
        for y in range(height):
            raw.append(0)  # 过滤类型 0 (None)
            base = y * stride
            raw.extend(pixels[base : base + stride])
    else:
        stride = width * channels * 2
        row_bytes = bytearray(stride)
        for y in range(height):
            raw.append(0)
            for x in range(width):
                for c in range(channels):
                    v = pixels[(y * width + x) * channels + c]
                    if not 0 <= v <= max_code:
                        raise PNGError(f"16 位码值越界: {v}")
                    off = (x * channels + c) * 2
                    row_bytes[off] = (v >> 8) & 0xFF
                    row_bytes[off + 1] = v & 0xFF
            raw.extend(row_bytes)

    compressor = zlib.compressobj(level=compress_level, method=zlib.DEFLATED)
    idat = compressor.compress(bytes(raw)) + compressor.flush()

    out = bytearray(PNG_SIGNATURE)
    out.extend(
        _chunk(
            b"IHDR",
            struct.pack(">IIBBBBB", width, height, bit_depth, color_type, 0, 0, 0),
        )
    )
    if srgb:
        out.extend(_chunk(b"sRGB", bytes([0])))  # 渲染意图 0 = perceptual
    if software:
        text = f"Software\x00{software}".encode("latin-1", "replace")
        out.extend(_chunk(b"tEXt", text))
    out.extend(_chunk(b"IDAT", idat))
    out.extend(_chunk(b"IEND", b""))
    return bytes(out)


def write_png(
    path: str | Path,
    width: int,
    height: int,
    bit_depth: int,
    color_type: int,
    pixels: Sequence[int],
    **kwargs,
) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(
        encode_png(width, height, bit_depth, color_type, pixels, **kwargs)
    )
    return path


def image_to_normalized_rgb(img: PNGImage) -> List[float]:
    """把 PNG 的 RGB 颜色码值归一化为 [0,1] float（alpha 不包含在内）。"""
    m = img.max_code
    out: List[float] = []
    if img.color_type == COLOR_TYPE_RGB:
        out = [v / m for v in img.pixels]
    else:
        # RGBA：每 4 个码值取前 3 个颜色通道，跳过 alpha
        for i in range(0, len(img.pixels), 4):
            out.append(img.pixels[i] / m)
            out.append(img.pixels[i + 1] / m)
            out.append(img.pixels[i + 2] / m)
    return out


def alpha_normalized(img: PNGImage) -> Optional[List[float]]:
    if img.color_type != COLOR_TYPE_RGBA:
        return None
    m = img.max_code
    return [img.pixels[i + 3] / m for i in range(0, len(img.pixels), 4)]
