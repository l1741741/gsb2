"""GIF 读取与写入（纯标准库）。

读取侧把每个图像描述符 + 其前置 GCE 解析成 :class:`~animframe.model.RawFrame`
（局部矩形 RGBA），disposal/延迟/透明索引全部保留到时间表。
写入侧仅供 ``samples/make_samples.py`` 与单元测试生成确定性小样。
"""

from __future__ import annotations

import struct
from dataclasses import replace
from fractions import Fraction

from .errors import AnimError
from .model import Blend, Disposal, RawFrame, Source

_GIF_MAGICS = (b"GIF87a", b"GIF89a")


class _Cursor:
    def __init__(self, data: bytes):
        self.data = data
        self.pos = 0

    def read(self, n: int) -> bytes:
        if n < 0 or self.pos + n > len(self.data):
            raise AnimError(
                f"GIF 数据意外结束：需要 {n} 字节，偏移 {self.pos}，文件总长 {len(self.data)}"
            )
        chunk = self.data[self.pos : self.pos + n]
        self.pos += n
        return chunk

    def u8(self) -> int:
        return self.read(1)[0]

    def u16le(self) -> int:
        return struct.unpack("<H", self.read(2))[0]

    def subblocks(self) -> bytes:
        """读取以 size 前缀分块、0 块结束的子块序列，返回拼接载荷。"""
        out = bytearray()
        while True:
            size = self.u8()
            if size == 0:
                return bytes(out)
            out.extend(self.read(size))


def lzw_decode(data: bytes, min_code_size: int) -> bytes:
    """GIF LZW 解压，返回索引字节流。"""
    if not 2 <= min_code_size <= 12:
        raise AnimError(f"GIF LZW minimum code size 非法: {min_code_size}")
    clear_code = 1 << min_code_size
    end_code = clear_code + 1
    code_size = min_code_size + 1

    # 字典：码 -> 字节串。字面量码 0..clear_code-1 直接对应单字节。
    dictionary: dict[int, bytes] = {i: bytes((i,)) for i in range(clear_code)}
    next_code = end_code + 1

    bit_buf = 0
    bit_count = 0
    bit_pos = 0
    out = bytearray()
    prev_entry: bytes | None = None

    def read_code() -> int:
        nonlocal bit_buf, bit_count, bit_pos
        while bit_count < code_size:
            if bit_pos >= len(data):
                raise AnimError("GIF LZW 码流提前结束")
            bit_buf |= data[bit_pos] << bit_count
            bit_pos += 1
            bit_count += 8
        code = bit_buf & ((1 << code_size) - 1)
        bit_buf >>= code_size
        bit_count -= code_size
        return code

    while True:
        code = read_code()
        if code == clear_code:
            dictionary = {i: bytes((i,)) for i in range(clear_code)}
            next_code = end_code + 1
            code_size = min_code_size + 1
            prev_entry = None
            continue
        if code == end_code:
            break
        if code in dictionary:
            entry = dictionary[code]
        elif prev_entry is not None and code == next_code:
            # KwK 特殊情况：解码器收到尚未定义的码
            entry = prev_entry + prev_entry[:1]
        else:
            raise AnimError(f"GIF LZW 遇到非法码 {code}（next_code={next_code}）")

        out.extend(entry)

        if prev_entry is not None:
            if next_code >= 4096:
                # 字典已满：实际文件通常先发来 clear；这里防御性重置
                dictionary = {i: bytes((i,)) for i in range(clear_code)}
                next_code = end_code + 1
                code_size = min_code_size + 1
            else:
                dictionary[next_code] = prev_entry + entry[:1]
                next_code += 1
                if next_code == (1 << code_size) and code_size < 12:
                    code_size += 1
        prev_entry = entry

    return bytes(out)


def _deinterlace_gif(indices: bytes, w: int, h: int) -> bytes:
    """把 GIF 四趟交错的索引流还原为行优先。"""
    expected = w * h
    if len(indices) < expected:
        raise AnimError(f"GIF 交错像素数据不足: {len(indices)} < {expected}")
    out = bytearray(expected)
    row_cursor = 0
    for start_row, step in ((0, 8), (4, 8), (2, 4), (1, 2)):
        for y in range(start_row, h, step):
            src = indices[row_cursor * w : (row_cursor + 1) * w]
            out[y * w : (y + 1) * w] = src
            row_cursor += 1
    return bytes(out)


def _palette_rgba(
    indices: bytes,
    w: int,
    h: int,
    palette: list[tuple[int, int, int]],
    transparent_index: int | None,
) -> bytes:
    rgba = bytearray(w * h * 4)
    for i, idx in enumerate(indices[: w * h]):
        if transparent_index is not None and idx == transparent_index:
            continue  # 保持 (0,0,0,0)
        if idx >= len(palette):
            raise AnimError(
                f"GIF 像素索引 {idx} 超出调色板长度 {len(palette)}（文件可能损坏）"
            )
        r, g, b = palette[idx]
        rgba[4 * i : 4 * i + 4] = bytes((r, g, b, 255))
    return bytes(rgba)


def load_gif(data: bytes, *, zero_delay_ms: Fraction | int = 100, path: str = "") -> Source:
    if len(data) < 6 or data[:6] not in _GIF_MAGICS:
        raise AnimError("不是 GIF 文件（签名应为 GIF87a/GIF89a）")
    zero_ms = Fraction(zero_delay_ms)
    cur = _Cursor(data)
    cur.read(6)

    width = cur.u16le()
    height = cur.u16le()
    if width <= 0 or height <= 0 or width > 100000 or height > 100000:
        raise AnimError(f"GIF 逻辑屏幕尺寸非法: {width}x{height}")
    packed = cur.u8()
    background_index = cur.u8()
    _aspect = cur.u8()

    global_palette: list[tuple[int, int, int]] = []
    if packed & 0x80:
        entries = 1 << ((packed & 0x07) + 1)
        for _ in range(entries):
            global_palette.append((cur.u8(), cur.u8(), cur.u8()))

    loop_count: int | None = None
    has_transparency = False
    frames: list[RawFrame] = []
    pending_gce: dict | None = None

    while True:
        block = cur.u8()
        if block == 0x3B:  # trailer
            break
        if block == 0x21:  # extension
            label = cur.u8()
            payload = cur.subblocks()
            if label == 0xF9:  # Graphic Control Extension
                if len(payload) < 4:
                    raise AnimError("GIF GCE 数据长度不足 4 字节")
                flags = payload[0]
                delay_cs = struct.unpack_from("<H", payload, 1)[0]
                trans_idx = payload[3]
                pending_gce = {
                    "flags": flags,
                    "delay_cs": delay_cs,
                    "transparent": trans_idx if (flags & 0x01) else None,
                    "disposal_code": (flags & 0x1C) >> 2,
                }
                if flags & 0x01:
                    has_transparency = True
            elif label == 0xFF and payload.startswith(b"NETSCAPE2.0"):
                # 载荷 = "NETSCAPE2.0" + 应用子块(3 字节: 01, loop_lo, loop_hi)
                if len(payload) >= 14 and payload[11] == 0x01:
                    loop_count = struct.unpack_from("<H", payload, 12)[0]
            # 注释扩展(0xFE)等其余扩展无需保留
            continue
        if block == 0x2C:  # Image Descriptor
            left = cur.u16le()
            top = cur.u16le()
            fw = cur.u16le()
            fh = cur.u16le()
            ipacked = cur.u8()
            if fw <= 0 or fh <= 0:
                raise AnimError("GIF 帧尺寸为 0")
            if left + fw > width or top + fh > height:
                raise AnimError(
                    f"GIF 帧矩形越界: 帧 ({left},{top},{fw}x{fh}) 超出画布 {width}x{height}"
                )
            local_palette: list[tuple[int, int, int]] = []
            if ipacked & 0x80:
                entries = 1 << ((ipacked & 0x07) + 1)
                for _ in range(entries):
                    local_palette.append((cur.u8(), cur.u8(), cur.u8()))
            palette = local_palette if local_palette else global_palette
            if not palette:
                # 无调色板的罕见情况：按索引灰度处理
                palette = [(i, i, i) for i in range(256)]
            interlaced = bool(ipacked & 0x40)
            min_code_size = cur.u8()
            compressed = cur.subblocks()
            if not compressed:
                raise AnimError("GIF 帧图像数据为空")

            indices = lzw_decode(compressed, min_code_size)
            if interlaced:
                indices = _deinterlace_gif(indices, fw, fh)
            elif len(indices) < fw * fh:
                raise AnimError(
                    f"GIF 帧像素数不足: {len(indices)} < {fw * fh}（文件可能损坏）"
                )

            gce = pending_gce or {}
            pending_gce = None
            disposal_code = gce.get("disposal_code", 0)
            if disposal_code in (0, 1):
                disposal = Disposal.LEAVE
            elif disposal_code == 2:
                disposal = Disposal.BACKGROUND
            elif disposal_code == 3:
                disposal = Disposal.PREVIOUS
            else:
                raise AnimError(f"GIF disposal code 非法: {disposal_code}")

            delay_cs = gce.get("delay_cs", 0)
            raw_ms = Fraction(delay_cs * 10)
            zero_delay = delay_cs == 0
            delay_ms = zero_ms if zero_delay else raw_ms

            rgba = _palette_rgba(
                indices, fw, fh, palette, gce.get("transparent")
            )
            frames.append(
                RawFrame(
                    index=len(frames),
                    x=left,
                    y=top,
                    w=fw,
                    h=fh,
                    rgba=rgba,
                    delay_ms=delay_ms,
                    raw_delay_ms=raw_ms,
                    zero_delay=zero_delay,
                    disposal=disposal,
                    blend=Blend.OVER,  # GIF 的 1-bit 透明等价于 source-over
                    disposal_code=disposal_code,
                    blend_code=0,
                    delay_raw_desc=f"delay_cs={delay_cs}",
                )
            )
            continue
        raise AnimError(f"GIF 遇到未知块标识 0x{block:02X}（偏移 {cur.pos - 1}）")

    if not frames:
        raise AnimError("GIF 中没有任何图像帧")

    # disposal=BACKGROUND 的恢复色规则：
    # * 文件中出现过透明色（贴纸/透明动图的常见情形）-> 恢复为透明黑，与 APNG
    #   dispose=BACKGROUND、ffmpeg 及主流浏览器的实际播放结果一致；
    # * 全文件完全不透明 -> 按 GIF 规范恢复为逻辑屏幕背景色
    #   （LSD Background Color Index 指向全局色表；无全局表时退化为黑）。
    if not has_transparency:
        bg_rgb: tuple[int, int, int] = (0, 0, 0)
        if global_palette and 0 <= background_index < len(global_palette):
            bg_rgb = global_palette[background_index]
        fill = (bg_rgb[0], bg_rgb[1], bg_rgb[2], 255)
        frames = [
            replace(f, background_fill=fill) if f.disposal is Disposal.BACKGROUND else f
            for f in frames
        ]

    return Source(
        path=path,
        fmt="gif",
        width=width,
        height=height,
        frames=frames,
        loop_count=loop_count,
        background_index=background_index,
        has_transparency=has_transparency,
        zero_delay_ms=zero_ms,
    )


# ---------------------------------------------------------------------------
# GIF 写入（小样/测试用）
# ---------------------------------------------------------------------------


def lzw_encode(indices: bytes | list[int], min_code_size: int) -> bytes:
    """GIF LZW 编码（与 :func:`lzw_decode` 配对，供生成确定性小样）。

    分两阶段：先按标准 LZW 短语字典产出整数码序列（含 CLEAR/END），
    再按**解码器侧的码宽调度**打包——GIF 码宽不写在流里，解码器靠自身
    字典增长推断宽度；编码器必须在每个码上使用解码器读该码时的宽度，
    否则跨 ``2^code_size`` 边界后会错位。
    """
    if not 2 <= min_code_size <= 12:
        raise AnimError(f"min_code_size 非法: {min_code_size}")
    clear_code = 1 << min_code_size
    end_code = clear_code + 1

    # ---- 阶段 1：产出码序列 ------------------------------------------------
    dictionary: dict[bytes, int] = {bytes((i,)): i for i in range(clear_code)}
    next_code = end_code + 1
    codes: list[int] = [clear_code]
    width_buf = b""
    for value in indices:
        candidate = width_buf + bytes((value,))
        if candidate in dictionary:
            width_buf = candidate
            continue
        codes.append(dictionary[width_buf])
        if next_code >= 4096:
            codes.append(clear_code)
            dictionary = {bytes((i,)): i for i in range(clear_code)}
            next_code = end_code + 1
        else:
            dictionary[candidate] = next_code
            next_code += 1
        width_buf = bytes((value,))
    if width_buf:
        codes.append(dictionary[width_buf])
    codes.append(end_code)

    # ---- 阶段 2：按解码器的宽度调度打包（LSB-first） -----------------------
    out = bytearray()
    bit_buf = 0
    bit_count = 0

    def emit_bits(code: int, width: int) -> None:
        nonlocal bit_buf, bit_count
        bit_buf |= code << bit_count
        bit_count += width
        while bit_count >= 8:
            out.append(bit_buf & 0xFF)
            bit_buf >>= 8
            bit_count -= 8

    dec_cs = min_code_size + 1  # 解码器当前读码宽度
    dec_next = end_code + 1    # 解码器下一个字典码
    dec_have_prev = False       # 解码器是否已读过本纪元第一个数据码
    for code in codes:
        if code == clear_code:
            emit_bits(code, dec_cs)  # CLEAR 以复位前宽度读入
            dec_cs = min_code_size + 1
            dec_next = end_code + 1
            dec_have_prev = False
            continue
        emit_bits(code, dec_cs)
        if code == end_code:
            break
        # 解码器在处理完一个数据码后（首个除外）加入一条字典并可能增宽
        if dec_have_prev:
            dec_next += 1
            if dec_cs < 12 and dec_next == (1 << dec_cs):
                dec_cs += 1
        dec_have_prev = True

    if bit_count > 0:
        out.append(bit_buf & 0xFF)
    return bytes(out)


def _pack_subblocks(payload: bytes, block_size: int = 255) -> bytes:
    out = bytearray()
    for i in range(0, len(payload), block_size):
        chunk = payload[i : i + block_size]
        out.append(len(chunk))
        out.extend(chunk)
    out.append(0)  # block terminator
    return bytes(out)


def write_gif(
    path: str,
    width: int,
    height: int,
    frames: list[dict],
    *,
    loop_count: int = 0,
) -> None:
    """写出 GIF89a。

    每个 frame 为 dict：``x,y,w,h,rgba``（局部 RGBA）、``delay_cs``（百分秒）、
    ``disposal``（GIF 原始码 0..3）。每帧使用独立局部调色板（小样颜色少，精确配色）。
    """
    out = bytearray()
    out.extend(b"GIF89a")
    # 逻辑屏幕描述符：无全局调色板，背景索引 0
    out.extend(struct.pack("<HHBBB", width, height, 0x00, 0, 0))

    # NETSCAPE2.0 循环扩展（loop_count=0 表示无限循环）
    if loop_count is not None:
        out.extend(b"\x21\xFF\x0BNETSCAPE2.0")
        out.extend(b"\x03\x01")
        out.extend(struct.pack("<H", loop_count & 0xFFFF))
        out.append(0)

    for fr in frames:
        x, y, fw, fh = fr["x"], fr["y"], fr["w"], fr["h"]
        rgba: bytes = fr["rgba"]
        delay_cs = int(fr.get("delay_cs", 10))
        disposal = int(fr.get("disposal", 0))
        if len(rgba) != fw * fh * 4:
            raise AnimError("write_gif: 帧 RGBA 长度与 w*h*4 不符")

        # 收集不透明颜色；index 0 保留给透明
        color_map: dict[tuple[int, int, int], int] = {}
        transparent = False
        indices = bytearray(fw * fh)
        for p in range(fw * fh):
            r, g, b, a = rgba[4 * p : 4 * p + 4]
            if a < 128:
                transparent = True
                indices[p] = 0
                continue
            key = (r, g, b)
            idx = color_map.get(key)
            if idx is None:
                idx = len(color_map) + 1
                color_map[key] = idx
            indices[p] = idx

        used = len(color_map) + 1  # 含透明保留位
        bits = max(2, (used - 1).bit_length())  # 调色板条目数 2^bits
        table_entries = 1 << bits
        palette = [(0, 0, 0)] + list(color_map.keys())
        while len(palette) < table_entries:
            palette.append((0, 0, 0))

        # GCE 数据 4 字节: packed flags(1) + delay_cs u16LE(2) + 透明色索引(1)
        gce_flags = ((disposal & 0x07) << 2) | (0x01 if transparent else 0x00)
        out.extend(b"\x21\xF9\x04")
        out.extend(struct.pack("<BHB", gce_flags, delay_cs & 0xFFFF, 0))
        out.append(0)  # GCE 子块结束符

        # 图像描述符 + 局部调色板
        out.extend(b"\x2C")
        out.extend(struct.pack("<HHHHB", x, y, fw, fh, 0x80 | (bits - 1)))
        for r, g, b in palette:
            out.extend((r, g, b))

        compressed = lzw_encode(bytes(indices), bits)
        out.append(bits)  # LZW minimum code size
        out.extend(_pack_subblocks(compressed))

    out.append(0x3B)  # trailer
    with open(path, "wb") as fh_out:
        fh_out.write(bytes(out))
