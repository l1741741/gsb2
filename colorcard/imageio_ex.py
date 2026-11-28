"""PNG 读写与颜色、透明通道约定。

约定
----
1. 输入只接受 PNG。内部统一为 float64、sRGB 编码值、范围 0..1
   （不做线性化；校正矩阵直接拟合相机直出的 sRGB 编码响应，
   与“交付前整体校色”的工作流一致）。
2. 模式约定：
   - RGB  ：按完全不透明处理，输出仍为 RGB PNG；
   - RGBA ：alpha 原样保留，校正只作用于 RGB，输出仍为 RGBA PNG；
   - P/L/LA 等模式：先按 Pillow 规则转 RGB/RGBA 再处理，并在报告中注明。
   透明像素的 RGB 仍参与校正（避免半透明边缘出现色差），
   但色块采样时 alpha 低于阈值的像素不计入统计。
3. 16 bit PNG 按位深归一化到 0..1；输出按输入位深写回（8 或 16 bit），
   尺寸、色彩模式、文件名结构保持不变。
"""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image

SUPPORTED_SUFFIX = ".png"


@dataclass
class LoadedImage:
    rgb: np.ndarray            # HxWx3 float64, 0..1, sRGB 编码
    alpha: np.ndarray | None   # HxW float64, 0..1；RGB 图为 None
    mode_original: str         # Pillow 原始模式
    bits: int                  # 8 或 16
    size: tuple[int, int]      # (W, H)


def _png_header(path: Path) -> tuple[int, int, int, int]:
    """解析 IHDR，返回 (位深, 颜色类型, 宽, 高)。"""
    with open(path, "rb") as fh:
        signature = fh.read(8)
        if signature != b"\x89PNG\r\n\x1a\n":
            raise ValueError(f"不是合法 PNG 文件: {path.name}")
        fh.read(4)
        if fh.read(4) != b"IHDR":
            raise ValueError(f"PNG 缺少 IHDR: {path.name}")
        w, h, bit_depth, color_type, comp, flt, inter = \
            struct.unpack(">IIBBBBB", fh.read(13))
    return bit_depth, color_type, w, h


def _png_bit_depth(path: Path) -> int:
    return _png_header(path)[0]


def load_png(path: str | Path) -> LoadedImage:
    path = Path(path)
    if path.suffix.lower() != SUPPORTED_SUFFIX:
        raise ValueError(f"仅支持 PNG 输入，收到: {path.name}")

    bits, color_type, _, _ = _png_header(path)
    if bits not in (8, 16):
        raise ValueError(f"仅支持 8/16 bit PNG，收到 {bits} bit")

    # 16 位真彩色/带 alpha：Pillow 13 会静默降为 8 位，走自实现解码器
    if bits == 16 and color_type in (2, 6):
        arr16, width, height, has_alpha = _read_png16(path)
        arr = arr16.astype(np.float64) / 65535.0
        if has_alpha:
            rgb, alpha = arr[:, :, :3], arr[:, :, 3]
            mode_original = "RGBA"
        else:
            rgb, alpha = arr[:, :, :3], None
            mode_original = "RGB"
        return LoadedImage(rgb=rgb, alpha=alpha,
                           mode_original=mode_original, bits=16,
                           size=(width, height))

    with Image.open(path) as im:
        im.load()
        mode_original = im.mode

        if mode_original in ("RGB", "RGBA"):
            work = im
        elif mode_original in ("P", "PA"):
            work = im.convert("RGBA" if "A" in im.getbands() else "RGB")
        elif mode_original in ("L", "I", "I;16", "I;16B", "I;16L"):
            work = im.convert("RGB")
        elif mode_original == "LA":
            work = im.convert("RGBA")
        else:
            # 兜底：CMYK 等一律转 RGB
            work = im.convert("RGBA" if "A" in im.getbands() else "RGB")

        arr = np.asarray(work, dtype=np.float64)
        max_val = float((1 << bits) - 1)
        arr = arr / max_val

    if arr.ndim == 2:  # 理论上 convert 后不会出现，保险处理
        arr = np.stack([arr] * 3, axis=-1)

    if arr.shape[2] == 4:
        rgb, alpha = arr[:, :, :3], arr[:, :, 3]
    else:
        rgb, alpha = arr[:, :, :3], None

    return LoadedImage(rgb=rgb, alpha=alpha, mode_original=mode_original,
                       bits=bits, size=(rgb.shape[1], rgb.shape[0]))


def _write_png16(path: Path, out: np.ndarray, has_alpha: bool) -> None:
    """最小 16-bit RGB/RGBA PNG 编码器。

    Pillow 13 只能写 8 位彩色 PNG（16 位仅支持灰度 I;16），
    因此按 PNG 规范用 zlib + 结构化字节直接编码：
    每行前置 filter type 0 字节，样本为大端 uint16。
    """
    h, w = out.shape[:2]
    channels = 4 if has_alpha else 3
    color_type = 6 if has_alpha else 2  # PNG: 2=真彩色, 6=真彩色+alpha

    be = out.astype(">u2", copy=False)
    raw = be.tobytes()
    stride = w * channels * 2
    scan = bytearray()
    for row in range(h):
        scan.append(0)  # filter type: None
        scan.extend(raw[row * stride:(row + 1) * stride])
    compressed = zlib.compress(bytes(scan), level=6)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (struct.pack(">I", len(data)) + tag + data +
                struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", w, h, 16, color_type, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + \
        chunk(b"IHDR", ihdr) + chunk(b"IDAT", compressed) + \
        chunk(b"IEND", b"")
    with open(path, "wb") as fh:
        fh.write(png)


def _read_png16(path: Path) -> tuple[np.ndarray, int, int, bool]:
    """自包含 16-bit PNG 解码器（真彩色 2 / 真彩色+alpha 6）。

    Pillow 13 的 RGB;16B 解码器会静默降为 8 位，故 16 位彩色 PNG
    自行解码：解析 IHDR/IDAT，还原 PNG 规定的 5 种行过滤器。
    返回 (uint16 HxWxC 数组, 宽, 高, 是否带 alpha)。
    """
    with open(path, "rb") as fh:
        data = fh.read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"不是合法 PNG: {path.name}")

    pos = 8
    width = height = bit_depth = color_type = None
    idat = bytearray()
    while pos < len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        tag = data[pos + 4:pos + 8]
        payload = data[pos + 8:pos + 8 + length]
        if tag == b"IHDR":
            width, height, bit_depth, color_type, comp, flt, inter = \
                struct.unpack(">IIBBBBB", payload)
            if inter != 0:
                raise ValueError("暂不支持隔行扫描 (interlaced) PNG")
            if comp != 0 or flt != 0:
                raise ValueError("不支持的 PNG 压缩/过滤方式")
        elif tag == b"IDAT":
            idat.extend(payload)
        elif tag == b"IEND":
            break
        pos += 12 + length

    if bit_depth != 16 or color_type not in (2, 6):
        raise ValueError(
            f"_read_png16 仅支持 16bit 真彩色 PNG，收到 bit={bit_depth} "
            f"color_type={color_type}")

    channels = 3 if color_type == 2 else 4
    bpp = channels * 2  # 每像素字节数
    stride = width * bpp
    raw = zlib.decompress(bytes(idat))
    expected = height * (stride + 1)
    if len(raw) != expected:
        raise ValueError("PNG IDAT 解压后长度异常，文件可能损坏")

    recon = np.empty((height, stride), dtype=np.uint8)
    prev = np.zeros(stride, dtype=np.uint8)
    for row in range(height):
        ftype = raw[row * (stride + 1)]
        line = np.frombuffer(
            raw[row * (stride + 1) + 1:(row + 1) * (stride + 1)],
            dtype=np.uint8,
        ).copy()
        if ftype == 0:
            pass
        elif ftype == 1:  # Sub
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif ftype == 2:  # Up
            line = (line + prev) & 0xFF
        elif ftype == 3:  # Average
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:  # Paeth
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = int(prev[i])
                c = int(prev[i - bpp]) if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if pa <= pb and pa <= pc else \
                    (b if pb <= pc else c)
                line[i] = (line[i] + pr) & 0xFF
        else:
            raise ValueError(f"未知 PNG 行过滤器: {ftype}")
        recon[row] = line
        prev = line

    # 字节流按大端 uint16 解释，再转本机字节序
    arr = recon.reshape(-1).view(">u2").reshape(height, width, channels)
    arr = arr.astype(np.uint16)
    return arr, width, height, color_type == 6


def save_png(path: str | Path, rgb: np.ndarray,
             alpha: np.ndarray | None, *, bits: int = 8,
             mode_original: str | None = None) -> None:
    """按输入的位深与模式写回 PNG，尺寸不变。"""
    path = Path(path)
    if path.suffix.lower() != SUPPORTED_SUFFIX:
        raise ValueError(f"仅支持 PNG 输出: {path.name}")

    has_alpha = alpha is not None or (mode_original and "A" in mode_original)
    if has_alpha and alpha is None:
        alpha = np.ones(rgb.shape[:2], dtype=np.float64)

    if bits not in (8, 16):
        raise ValueError(f"不支持的输出位深: {bits}")
    max_val = (1 << bits) - 1

    channels = [np.clip(rgb, 0.0, 1.0)]
    if has_alpha:
        channels.append(np.clip(alpha, 0.0, 1.0)[:, :, None])
    out = np.concatenate(channels, axis=-1)
    out = np.round(out * max_val)

    path.parent.mkdir(parents=True, exist_ok=True)
    if bits == 16:
        _write_png16(path, out.astype(np.uint16), has_alpha)
        return

    img = Image.fromarray(out.astype(np.uint8),
                          mode="RGBA" if has_alpha else "RGB")
    img.save(path, format="PNG")
