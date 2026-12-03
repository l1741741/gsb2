"""极简 PNG 编解码（纯标准库 zlib/struct）。

* :func:`encode_png_rgba` 把完整画布 RGBA 编码为 8-bit RGBA PNG（输出成品用）；
* :func:`decode_png_bytes` 解码任意常见 PNG（灰度/RGB/索引/RGBA，位深 1/2/4/8/16，
  五种滤波与 Adam7 交错），APNG 帧数据与外部参考 PNG 都走这里。
"""

from __future__ import annotations

import struct
import zlib

from .errors import AnimError

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def crc32(data: bytes) -> int:
    return zlib.crc32(data) & 0xFFFFFFFF


def make_chunk(ctype: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + ctype
        + data
        + struct.pack(">I", crc32(ctype + data))
    )


def encode_png_rgba(rgba: bytes, width: int, height: int, compress_level: int = 6) -> bytes:
    """把 ``width*height*4`` 的 RGBA 字节编码成 PNG 字节。"""
    if width <= 0 or height <= 0:
        raise AnimError(f"PNG 尺寸非法: {width}x{height}")
    expected = width * height * 4
    if len(rgba) != expected:
        raise AnimError(f"RGBA 长度 {len(rgba)} 与 {width}x{height}={expected} 不符")
    stride = width * 4
    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter type 0 (None)
        raw.extend(rgba[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        PNG_SIGNATURE
        + make_chunk(b"IHDR", ihdr)
        + make_chunk(b"IDAT", zlib.compress(bytes(raw), compress_level))
        + make_chunk(b"IEND", b"")
    )


def iter_chunks(data: bytes, *, verify_crc: bool = True):
    """遍历 PNG 块，产出 ``(ctype, cdata, chunk_start)``。"""
    if not data.startswith(PNG_SIGNATURE):
        raise AnimError("不是 PNG 文件（缺少 8 字节签名）")
    pos = len(PNG_SIGNATURE)
    n = len(data)
    while pos + 8 <= n:
        (length,) = struct.unpack_from(">I", data, pos)
        ctype = data[pos + 4 : pos + 8]
        data_start = pos + 8
        data_end = data_start + length
        crc_end = data_end + 4
        if crc_end > n:
            raise AnimError(f"PNG 块 {ctype!r} 被截断（声明长度 {length}）")
        cdata = data[data_start:data_end]
        if verify_crc:
            (stored_crc,) = struct.unpack_from(">I", data, data_end)
            if crc32(ctype + cdata) != stored_crc:
                raise AnimError(f"PNG 块 {ctype!r} CRC 校验失败（文件已损坏）")
        yield ctype, cdata, pos
        pos = crc_end
        if ctype == b"IEND":
            return
    raise AnimError("PNG 缺少 IEND 或文件在块结构中途结束")


# Adam7 七趟: (起始 x, 起始 y, x 步长, y 步长)
_ADAM7_PASSES = (
    (0, 0, 8, 8),
    (4, 0, 8, 8),
    (0, 4, 4, 8),
    (2, 0, 4, 4),
    (0, 2, 2, 4),
    (1, 0, 2, 2),
    (0, 1, 1, 2),
)


def _bytes_per_pixel(bit_depth: int, channels: int) -> int:
    return max(1, (bit_depth * channels + 7) // 8)


def _unfilter_scanlines(raw: bytes, width: int, height: int, bit_depth: int, channels: int):
    """对一趟（或整张非交错）图像做 PNG 反滤波，返回滤波前的字节行缓冲与行字节数。"""
    stride = (width * bit_depth * channels + 7) // 8
    bpp = _bytes_per_pixel(bit_depth, channels)
    if len(raw) < height * (1 + stride):
        raise AnimError(
            f"PNG 图像数据长度不足: 需要 {height * (1 + stride)} 字节, 实际 {len(raw)}"
        )
    out = bytearray(height * stride)
    prev = bytearray(stride)
    pos = 0
    for y in range(height):
        ftype = raw[pos]
        pos += 1
        line = bytearray(raw[pos : pos + stride])
        pos += stride
        if ftype == 0:
            pass
        elif ftype == 1:  # Sub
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
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                if pa <= pb and pa <= pc:
                    predictor = a
                elif pb <= pc:
                    predictor = b
                else:
                    predictor = c
                line[i] = (line[i] + predictor) & 0xFF
        else:
            raise AnimError(f"PNG 未知滤波类型 {ftype}")
        out[y * stride : (y + 1) * stride] = line
        prev = line
    return bytes(out), stride


def _unpack_samples(buf: bytes, width: int, height: int, bit_depth: int, channels: int):
    """把反滤波后的字节缓冲展开为每像素一个样本的列表（16-bit 取高字节缩放）。

    返回 ``samples``：长度 width*height*channels 的整数序列，每个样本 0..255。
    """
    samples: list[int] = []
    if bit_depth == 16:
        stride = width * channels * 2
        for y in range(height):
            row = buf[y * stride : y * stride + stride]
            for i in range(0, len(row), 2):
                v = (row[i] << 8) | row[i + 1]
                samples.append((v * 255 + 32767) // 65535)
        return samples
    if bit_depth == 8:
        return list(buf)
    # 子字节位深: 每个字节承载 ceil(8/bit_depth) 个样本, MSB 在前
    per_byte = 8 // bit_depth
    mask = (1 << bit_depth) - 1
    for byte in buf:
        for shift in range(8 - bit_depth, -1, -bit_depth):
            samples.append((byte >> shift) & mask)
    # 行尾填充位可能产生多余样本，按需求裁剪
    need = width * height * channels
    if len(samples) < need:
        raise AnimError("PNG 位深展开后样本数不足")
    return samples[:need]


def _build_rgba(
    samples,
    width: int,
    height: int,
    color_type: int,
    palette: list[tuple[int, int, int]] | None,
    trns: bytes | None,
    bit_depth: int,
) -> bytes:
    """按 PNG 颜色类型把样本组装成 RGBA8。"""
    px = width * height
    rgba = bytearray(px * 4)

    if color_type == 6:  # RGBA
        for i in range(px):
            r, g, b, a = samples[4 * i : 4 * i + 4]
            rgba[4 * i : 4 * i + 4] = bytes((r, g, b, a))
        return bytes(rgba)

    if color_type == 2:  # RGB
        trns_r = trns_g = trns_b = None
        if trns is not None and len(trns) >= 6:
            trns_r = (trns[0] << 8 | trns[1]) >> 8 if bit_depth == 16 else trns[0]
            trns_g = (trns[2] << 8 | trns[3]) >> 8 if bit_depth == 16 else trns[1]
            trns_b = (trns[4] << 8 | trns[5]) >> 8 if bit_depth == 16 else trns[2]
        for i in range(px):
            r, g, b = samples[3 * i], samples[3 * i + 1], samples[3 * i + 2]
            a = 0 if (trns_r is not None and (r, g, b) == (trns_r, trns_g, trns_b)) else 255
            rgba[4 * i : 4 * i + 4] = bytes((r, g, b, a))
        return bytes(rgba)

    if color_type == 4:  # Gray + Alpha
        for i in range(px):
            g, a = samples[2 * i], samples[2 * i + 1]
            rgba[4 * i : 4 * i + 4] = bytes((g, g, g, a))
        return bytes(rgba)

    if color_type == 0:  # Gray
        trns_g = None
        if trns is not None and len(trns) >= 2:
            v = trns[0] << 8 | trns[1]
            trns_g = (v * 255 + 32767) // 65535 if bit_depth == 16 else trns[0]
        for i in range(px):
            g = samples[i]
            a = 0 if trns_g is not None and g == trns_g else 255
            rgba[4 * i : 4 * i + 4] = bytes((g, g, g, a))
        return bytes(rgba)

    if color_type == 3:  # Palette
        if not palette:
            raise AnimError("索引色 PNG 缺少 PLTE 调色板")
        alpha_table: list[int] = [255] * len(palette)
        if trns is not None:
            for i, av in enumerate(trns):
                if i < len(alpha_table):
                    alpha_table[i] = av
        for i in range(px):
            idx = samples[i]
            if idx >= len(palette):
                raise AnimError(f"PNG 调色板索引 {idx} 越界（表长 {len(palette)}）")
            r, g, b = palette[idx]
            rgba[4 * i : 4 * i + 4] = bytes((r, g, b, alpha_table[idx]))
        return bytes(rgba)

    raise AnimError(f"不支持的 PNG 颜色类型 {color_type}")


def decode_png_rgba(
    zlib_data: bytes,
    width: int,
    height: int,
    *,
    bit_depth: int = 8,
    color_type: int = 6,
    palette: list[tuple[int, int, int]] | None = None,
    trns: bytes | None = None,
    interlace: int = 0,
) -> bytes:
    """解码一块 PNG 图像数据（zlib 流）为完整 ``width*height*4`` RGBA。"""
    try:
        raw = zlib.decompress(zlib_data)
    except zlib.error as exc:
        raise AnimError(f"PNG zlib 数据解压失败: {exc}") from exc

    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(color_type)
    if channels is None:
        raise AnimError(f"不支持的 PNG 颜色类型 {color_type}")

    if interlace == 0:
        buf, _ = _unfilter_scanlines(raw, width, height, bit_depth, channels)
        samples = _unpack_samples(buf, width, height, bit_depth, channels)
        return _build_rgba(samples, width, height, color_type, palette, trns, bit_depth)

    # Adam7：逐趟解码再拼回全图
    full = bytearray(width * height * 4)
    consumed = 0
    for x0, y0, dx, dy in _ADAM7_PASSES:
        pw = (width - x0 + dx - 1) // dx if x0 < width else 0
        ph = (height - y0 + dy - 1) // dy if y0 < height else 0
        if pw == 0 or ph == 0:
            continue
        stride = (pw * bit_depth * channels + 7) // 8
        pass_raw_len = ph * (1 + stride)
        pass_raw = raw[consumed : consumed + pass_raw_len]
        consumed += pass_raw_len
        buf, _ = _unfilter_scanlines(pass_raw, pw, ph, bit_depth, channels)
        samples = _unpack_samples(buf, pw, ph, bit_depth, channels)
        pass_rgba = _build_rgba(samples, pw, ph, color_type, palette, trns, bit_depth)
        for iy in range(ph):
            for ix in range(pw):
                cx, cy = x0 + ix * dx, y0 + iy * dy
                src = (iy * pw + ix) * 4
                dst = (cy * width + cx) * 4
                full[dst : dst + 4] = pass_rgba[src : src + 4]
    if consumed < len(raw):
        # 多余字节不致命，但说明尺寸/位深可能不匹配；这里不静默吞掉结构性错误
        raise AnimError("Adam7 解压后存在未消费数据，帧尺寸可能与 fcTL/IHDR 不符")
    return bytes(full)


def _parse_plte(cdata: bytes) -> list[tuple[int, int, int]]:
    if len(cdata) % 3 != 0:
        raise AnimError("PLTE 块长度不是 3 的倍数")
    return [(cdata[i], cdata[i + 1], cdata[i + 2]) for i in range(0, len(cdata), 3)]


def decode_png_bytes(data: bytes) -> tuple[int, int, bytes]:
    """解码一个完整的普通 PNG 文件字节，返回 ``(width, height, rgba)``。"""
    width = height = bit_depth = color_type = interlace = None
    palette: list[tuple[int, int, int]] | None = None
    trns: bytes | None = None
    idat = bytearray()
    for ctype, cdata, _ in iter_chunks(data):
        if ctype == b"IHDR":
            if len(cdata) < 13:
                raise AnimError("IHDR 长度不足")
            width, height = struct.unpack(">II", cdata[:8])
            bit_depth, color_type, _comp, _filt, interlace = cdata[8], cdata[9], cdata[10], cdata[11], cdata[12]
        elif ctype == b"PLTE":
            palette = _parse_plte(cdata)
        elif ctype == b"tRNS":
            trns = cdata
        elif ctype == b"IDAT":
            idat.extend(cdata)
        elif ctype in (b"acTL", b"fcTL", b"fdAT"):
            # 普通 PNG 参考图里不应出现动画块；出现则交给 APNG 解析器，这里直接报错
            raise AnimError("decode_png_bytes 遇到 APNG 动画块，请使用 apngcodec")
    if width is None or height is None:
        raise AnimError("PNG 缺少 IHDR")
    rgba = decode_png_rgba(
        bytes(idat),
        width,
        height,
        bit_depth=bit_depth or 8,
        color_type=color_type if color_type is not None else 6,
        palette=palette,
        trns=trns,
        interlace=interlace or 0,
    )
    return width, height, rgba
