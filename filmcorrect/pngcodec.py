"""极简但完整的灰度 PNG 读写。

为什么自带编解码：
- 工具核心只依赖 numpy，用户环境即使没有 Pillow 也能运行；
- 16 位灰度 PNG 的位深/字节序可以完全确定地处理；
- 读取端支持 PNG 全部五种行滤波（0-4），能读其他软件写出的 PNG。

仅支持：
- 读取：color type 0（灰度），位深 8 或 16，非隔行；
- 写入：uint8 二维灰度、uint16 二维灰度（16 位大端）、uint8 HxWx3 RGB
  （问题区域图用）。
"""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

import numpy as np

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

# PNG 行滤波反滤波所需的字节数（每像素字节数）按通道/位深计算
def _bytes_per_pixel(bit_depth: int, channels: int) -> int:
    return max(1, (bit_depth // 8) * channels)


def png_info(path: str | Path) -> dict:
    """只解析 IHDR，返回 width/height/bit_depth/color_type/interlace。"""
    p = Path(path)
    with p.open("rb") as fh:
        sig = fh.read(8)
        if sig != _PNG_SIGNATURE:
            raise ValueError(f"不是 PNG 文件（签名不符）: {p}")
        length_buf = fh.read(4)
        if len(length_buf) < 4:
            raise ValueError(f"PNG 已损坏（缺少 IHDR 长度）: {p}")
        (length,) = struct.unpack(">I", length_buf)
        chunk_type = fh.read(4)
        if chunk_type != b"IHDR":
            raise ValueError(f"PNG 第一个块不是 IHDR: {p}")
        ihdr = fh.read(length)
        if len(ihdr) < 13:
            raise ValueError(f"PNG IHDR 数据不完整: {p}")
        width, height, bit_depth, color_type, _comp, _filt, interlace = (
            struct.unpack(">IIBBBBB", ihdr[:13])
        )
    return {
        "path": str(p),
        "width": width,
        "height": height,
        "bit_depth": bit_depth,
        "color_type": color_type,
        "interlace": interlace,
    }


def _iter_chunks(data: bytes):
    """遍历 PNG 数据块，yield (type, payload)。"""
    pos = 8
    n = len(data)
    while pos + 8 <= n:
        (length,) = struct.unpack(">I", data[pos : pos + 4])
        ctype = data[pos + 4 : pos + 8]
        payload = data[pos + 8 : pos + 8 + length]
        yield ctype, payload
        pos += 8 + length + 4  # 长度+类型+数据+CRC
        if ctype == b"IEND":
            break


def _unfilter_scanlines(raw: bytes, width: int, height: int,
                        bit_depth: int, channels: int) -> bytes:
    """对解压后的像素数据做 PNG 行反滤波，返回原始扫描线字节。"""
    bpp = _bytes_per_pixel(bit_depth, channels)
    row_bytes = width * bpp
    stride = row_bytes + 1  # 每行前有 1 字节滤波类型
    if len(raw) < stride * height:
        raise ValueError("PNG 像素数据长度与 IHDR 尺寸不符")

    out = bytearray(row_bytes * height)
    prev = bytearray(row_bytes)  # 上一行重建结果
    for y in range(height):
        row_start = y * stride
        ftype = raw[row_start]
        line = bytearray(raw[row_start + 1 : row_start + 1 + row_bytes])
        cur = bytearray(row_bytes)
        for i in range(row_bytes):
            x = line[i]
            a = cur[i - bpp] if i >= bpp else 0  # 左
            b = prev[i]                          # 上
            c = prev[i - bpp] if i >= bpp else 0  # 左上
            if ftype == 0:  # None
                val = x
            elif ftype == 1:  # Sub
                val = (x + a) & 0xFF
            elif ftype == 2:  # Up
                val = (x + b) & 0xFF
            elif ftype == 3:  # Average
                val = (x + ((a + b) >> 1)) & 0xFF
            elif ftype == 4:  # Paeth
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                if pa <= pb and pa <= pc:
                    pr = a
                elif pb <= pc:
                    pr = b
                else:
                    pr = c
                val = (x + pr) & 0xFF
            else:
                raise ValueError(f"不支持的 PNG 行滤波类型: {ftype}")
            cur[i] = val
        out[y * row_bytes : (y + 1) * row_bytes] = cur
        prev = cur
    return bytes(out)


def read_gray_png(path: str | Path) -> tuple[np.ndarray, int]:
    """读取灰度 PNG，返回 ``(数组, 位深)``。

    8 位返回 uint8 HxW；16 位返回 uint16 HxW（数值为真实 DN，
    例如 65535 表示满量程）。
    """
    p = Path(path)
    info = png_info(p)
    if info["interlace"] != 0:
        raise ValueError(f"暂不支持隔行(Adam7) PNG: {p}")
    if info["color_type"] != 0:
        raise ValueError(
            f"只支持灰度 PNG（color type 0），{p} 的 color type={info['color_type']}；"
            "请先转为灰度图。"
        )
    bit = info["bit_depth"]
    if bit not in (8, 16):
        raise ValueError(f"只支持 8/16 位灰度 PNG，{p} 的位深为 {bit}")

    data = p.read_bytes()
    idat = bytearray()
    for ctype, payload in _iter_chunks(data):
        if ctype == b"IDAT":
            idat.extend(payload)
        elif ctype == b"IEND":
            break
    if not idat:
        raise ValueError(f"PNG 缺少 IDAT 数据块: {p}")
    try:
        raw = zlib.decompress(bytes(idat))
    except zlib.error as exc:
        raise ValueError(f"PNG zlib 解压失败: {p}: {exc}") from exc

    pixels = _unfilter_scanlines(
        raw, info["width"], info["height"], bit, channels=1
    )
    if bit == 8:
        arr = np.frombuffer(pixels, dtype=np.uint8).reshape(
            info["height"], info["width"]
        ).copy()
    else:
        arr = np.frombuffer(pixels, dtype=">u2").astype(np.uint16).reshape(
            info["height"], info["width"]
        ).copy()
    return arr, bit


def _chunk(ctype: bytes, payload: bytes) -> bytes:
    return (
        struct.pack(">I", len(payload))
        + ctype
        + payload
        + struct.pack(">I", zlib.crc32(ctype + payload) & 0xFFFFFFFF)
    )


def _write_png(path: str | Path, ihdr: bytes, raw_scanlines: bytes) -> None:
    """通用 PNG 写出：filter=0 扫描线 + zlib。"""
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    compressed = zlib.compress(raw_scanlines, level=6)
    blob = (
        _PNG_SIGNATURE
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", compressed)
        + _chunk(b"IEND", b"")
    )
    p.write_bytes(blob)


def write_gray_png(path: str | Path, arr: np.ndarray) -> None:
    """写灰度 PNG：uint8 → 8 位；uint16 → 16 位大端。

    数组必须是二维；不会做任何缩放或拉伸，调用方负责数值范围。
    """
    a = np.asarray(arr)
    if a.ndim != 2:
        raise ValueError(f"write_gray_png 只接受二维数组，收到 shape={a.shape}")
    h, w = a.shape
    if a.dtype == np.uint8:
        rows = b"".join(b"\x00" + np.ascontiguousarray(a[y]).tobytes()
                        for y in range(h))
        ihdr = struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)
        _write_png(path, ihdr, rows)
    elif a.dtype == np.uint16:
        be = np.ascontiguousarray(a).astype(">u2")
        rows = b"".join(b"\x00" + be[y].tobytes() for y in range(h))
        ihdr = struct.pack(">IIBBBBB", w, h, 16, 0, 0, 0, 0)
        _write_png(path, ihdr, rows)
    else:
        raise TypeError(
            f"write_gray_png 只支持 uint8/uint16，收到 dtype={a.dtype}；"
            "请先按目标位深转换。"
        )


def write_rgb_png(path: str | Path, rgb: np.ndarray) -> None:
    """写 8 位 RGB PNG（用于问题区域图），数组 shape=HxWx3 且 dtype=uint8。"""
    a = np.asarray(rgb)
    if a.ndim != 3 or a.shape[2] != 3 or a.dtype != np.uint8:
        raise ValueError("write_rgb_png 需要 uint8 HxWx3 数组")
    h, w, _ = a.shape
    rows = b"".join(b"\x00" + np.ascontiguousarray(a[y]).tobytes()
                    for y in range(h))
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)  # color type 2 = RGB
    _write_png(path, ihdr, rows)
