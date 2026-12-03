"""APNG（及普通 PNG 动画壳）读取与 APNG 写入（纯标准库）。

读取侧按 APNG 规范把 ``acTL/fcTL/IDAT/fdAT`` 组织成帧：第一帧数据来自 IDAT
（默认图像），其后每帧来自 fcTL 之后的 fdAT；每帧用 :mod:`animframe.pngcodec`
解码为局部矩形 RGBA。dispose/blend 码映射到 :class:`~animframe.model.Disposal`
与 :class:`~animframe.model.Blend`。
"""

from __future__ import annotations

import struct
import zlib
from fractions import Fraction

from .errors import AnimError
from .model import Blend, Disposal, RawFrame, Source
from .pngcodec import PNG_SIGNATURE, decode_png_rgba, make_chunk

# APNG 原始码 -> 本工具统一枚举（Disposal 数值对齐 GIF 码）
_APNG_DISPOSE_MAP = {
    0: Disposal.LEAVE,       # APNG_DISPOSE_OP_NONE
    1: Disposal.BACKGROUND,  # APNG_DISPOSE_OP_BACKGROUND -> 统一值 2
    2: Disposal.PREVIOUS,    # APNG_DISPOSE_OP_PREVIOUS   -> 统一值 3
}
_APNG_BLEND_MAP = {
    0: Blend.SOURCE,  # APNG_BLEND_OP_SOURCE
    1: Blend.OVER,    # APNG_BLEND_OP_OVER
}


def _parse_fctl(cdata: bytes) -> dict:
    if len(cdata) < 26:
        raise AnimError("APNG fcTL 块长度不足 26 字节（文件可能损坏）")
    seq, w, h, x, y = struct.unpack(">IIIII", cdata[:20])
    delay_num, delay_den = struct.unpack(">HH", cdata[20:24])
    dispose_code = cdata[24]
    blend_code = cdata[25]
    if w <= 0 or h <= 0:
        raise AnimError(f"APNG fcTL 帧尺寸非法: {w}x{h}")
    if dispose_code not in _APNG_DISPOSE_MAP:
        raise AnimError(f"APNG dispose_op 非法: {dispose_code}")
    if blend_code not in _APNG_BLEND_MAP:
        raise AnimError(f"APNG blend_op 非法: {blend_code}")
    return {
        "seq": seq,
        "w": w,
        "h": h,
        "x": x,
        "y": y,
        "delay_num": delay_num,
        "delay_den": delay_den,
        "dispose_code": dispose_code,
        "blend_code": blend_code,
    }


def load_apng(data: bytes, *, zero_delay_ms: Fraction | int = 100, path: str = "") -> Source:
    if not data.startswith(PNG_SIGNATURE):
        raise AnimError("不是 PNG/APNG 文件（签名不匹配）")
    zero_ms = Fraction(zero_delay_ms)

    width = height = bit_depth = color_type = interlace = None
    palette: list[tuple[int, int, int]] | None = None
    trns: bytes | None = None
    loop_count: int | None = None
    actl_frames: int | None = None

    fctls: list[dict] = []
    idat = bytearray()
    # 与 fctls[1:] 对齐的 fdAT zlib 载荷缓冲
    fd_buffers: list[bytearray] = []
    current_fd: bytearray | None = None

    pos = len(PNG_SIGNATURE)
    n = len(data)
    saw_iend = False
    while pos + 8 <= n:
        (length,) = struct.unpack_from(">I", data, pos)
        ctype = data[pos + 4 : pos + 8]
        ds = pos + 8
        de = ds + length
        ce = de + 4
        if ce > n:
            raise AnimError(f"PNG/APNG 块 {ctype!r} 被截断")
        cdata = data[ds:de]
        (stored_crc,) = struct.unpack_from(">I", data, de)
        import zlib as _z

        if _z.crc32(ctype + cdata) & 0xFFFFFFFF != stored_crc:
            raise AnimError(f"PNG/APNG 块 {ctype!r} CRC 校验失败（文件已损坏）")

        if ctype == b"IHDR":
            if len(cdata) < 13:
                raise AnimError("IHDR 长度不足")
            width, height = struct.unpack(">II", cdata[:8])
            bit_depth, color_type = cdata[8], cdata[9]
            if cdata[10] != 0 or cdata[11] != 0:
                raise AnimError("PNG 压缩/滤波方法非 0，无法处理")
            interlace = cdata[12]
            if width <= 0 or height <= 0 or width > 100000 or height > 100000:
                raise AnimError(f"PNG 画布尺寸非法: {width}x{height}")
        elif ctype == b"PLTE":
            if len(cdata) % 3 != 0:
                raise AnimError("PLTE 块长度非法")
            palette = [(cdata[i], cdata[i + 1], cdata[i + 2]) for i in range(0, len(cdata), 3)]
        elif ctype == b"tRNS":
            trns = cdata
        elif ctype == b"acTL":
            if len(cdata) < 8:
                raise AnimError("acTL 长度不足 8 字节")
            actl_frames, loop_count = struct.unpack(">II", cdata[:8])
            if actl_frames == 0:
                raise AnimError("acTL num_frames=0 是非法 APNG")
        elif ctype == b"fcTL":
            fctl = _parse_fctl(cdata)
            fctls.append(fctl)
            if len(fctls) >= 2:
                current_fd = bytearray()
                fd_buffers.append(current_fd)
        elif ctype == b"IDAT":
            idat.extend(cdata)
        elif ctype == b"fdAT":
            if len(cdata) < 4:
                raise AnimError("fdAT 缺少序列号")
            payload = cdata[4:]
            if current_fd is None:
                # 容错：fdAT 先于第二个 fcTL 出现（非标准但可解析），为最近 fcTL 建缓冲
                current_fd = bytearray()
                fd_buffers.append(current_fd)
            current_fd.extend(payload)
        elif ctype == b"IEND":
            saw_iend = True
            break
        pos = ce

    if not saw_iend:
        raise AnimError("APNG 缺少 IEND（文件被截断）")
    if width is None or height is None:
        raise AnimError("APNG 缺少 IHDR")

    has_fctl = bool(fctls)
    if not has_fctl:
        # 普通 PNG：单帧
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
        frame = RawFrame(
            index=0,
            x=0,
            y=0,
            w=width,
            h=height,
            rgba=rgba,
            delay_ms=Fraction(0),
            raw_delay_ms=Fraction(0),
            zero_delay=False,
            disposal=Disposal.LEAVE,
            blend=Blend.SOURCE,
            disposal_code=0,
            blend_code=0,
            delay_raw_desc="plain PNG (no fcTL)",
        )
        return Source(
            path=path,
            fmt="png",
            width=width,
            height=height,
            frames=[frame],
            loop_count=None,
            has_transparency=color_type == 4 or color_type == 6 or trns is not None,
            zero_delay_ms=zero_ms,
        )

    if actl_frames is not None and actl_frames != len(fctls):
        raise AnimError(
            f"APNG acTL 声明 {actl_frames} 帧，但实际找到 {len(fctls)} 个 fcTL（文件损坏）"
        )

    frames: list[RawFrame] = []
    for i, fctl in enumerate(fctls):
        fw, fh, fx, fy = fctl["w"], fctl["h"], fctl["x"], fctl["y"]
        if fx + fw > width or fy + fh > height:
            raise AnimError(
                f"APNG 帧 {i} 矩形越界: ({fx},{fy},{fw}x{fh}) 超出画布 {width}x{height}"
            )
        if i == 0:
            zlib_data = bytes(idat)
            # 标准 APNG 第一帧 IDAT 是 IHDR 全画布尺寸；若 fcTL0 尺寸不同则按
            # 实际解压长度选择解码尺寸，避免误判损坏。
            decode_w, decode_h = fw, fh
        else:
            if i - 1 >= len(fd_buffers):
                raise AnimError(f"APNG 帧 {i} 缺少 fdAT 数据")
            zlib_data = bytes(fd_buffers[i - 1])
            decode_w, decode_h = fw, fh

        rgba = decode_png_rgba(
            zlib_data,
            decode_w,
            decode_h,
            bit_depth=bit_depth or 8,
            color_type=color_type if color_type is not None else 6,
            palette=palette,
            trns=trns,
            interlace=interlace or 0,
        )

        den = fctl["delay_den"]
        if den == 0:
            den = 100  # APNG 规范：delay_den 为 0 时按 100 处理（Pillow 同此约定）
        raw_ms = Fraction(fctl["delay_num"] * 1000, den)
        zero_delay = raw_ms == 0
        delay_ms = zero_ms if zero_delay else raw_ms

        frames.append(
            RawFrame(
                index=i,
                x=fx,
                y=fy,
                w=fw,
                h=fh,
                rgba=rgba,
                delay_ms=delay_ms,
                raw_delay_ms=raw_ms,
                zero_delay=zero_delay,
                disposal=_APNG_DISPOSE_MAP[fctl["dispose_code"]],
                blend=_APNG_BLEND_MAP[fctl["blend_code"]],
                disposal_code=fctl["dispose_code"],
                blend_code=fctl["blend_code"],
                delay_raw_desc=(
                    f"delay_num={fctl['delay_num']},delay_den={fctl['delay_den']}"
                    + ("(den=0->100)" if fctl["delay_den"] == 0 else "")
                ),
            )
        )

    has_transparency = (
        color_type in (4, 6) or trns is not None or palette is not None
    )
    return Source(
        path=path,
        fmt="apng",
        width=width,
        height=height,
        frames=frames,
        loop_count=loop_count,
        has_transparency=has_transparency,
        zero_delay_ms=zero_ms,
    )


# ---------------------------------------------------------------------------
# APNG 写入（小样/测试用）
# ---------------------------------------------------------------------------


def _frame_scanline_zlib(rgba: bytes, w: int, h: int, level: int = 6) -> bytes:
    stride = w * 4
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw.extend(rgba[y * stride : (y + 1) * stride])
    return zlib.compress(bytes(raw), level)


def write_apng(
    path: str,
    width: int,
    height: int,
    frames: list[dict],
    *,
    loop_count: int = 0,
) -> None:
    """写出 APNG。

    每个 frame dict：``x,y,w,h,rgba``（局部 RGBA）、``delay_num/delay_den``
    （秒的分数，如 10/100=100ms；1/30≈33.33ms；0/100=零延时）、
    ``disposal``（本工具统一 :class:`Disposal` 值或 APNG 码 0/1/2——按语义传入
    :class:`Disposal` 枚举最稳妥）、``blend``（:class:`Blend` 枚举或 0/1）。
    """
    out = bytearray()
    out.extend(PNG_SIGNATURE)
    out.extend(make_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)))
    out.extend(make_chunk(b"acTL", struct.pack(">II", len(frames), loop_count & 0xFFFFFFFF)))

    seq = 0

    def fctl_chunk(fr: dict) -> bytes:
        nonlocal seq
        disp = fr.get("disposal", Disposal.LEAVE)
        if isinstance(disp, Disposal):
            # 本工具统一枚举 -> APNG dispose_op
            disp_apng = {
                Disposal.LEAVE: 0,
                Disposal.BACKGROUND: 1,
                Disposal.PREVIOUS: 2,
            }[disp]
        else:
            disp_apng = int(disp)  # 直接给 APNG 原始码 0/1/2
        blend = fr.get("blend", Blend.OVER)
        blend_apng = int(blend)  # Blend 枚举值与 APNG blend_op 一致
        data = struct.pack(
            ">IIIIIHHBB",
            seq,
            fr["w"],
            fr["h"],
            fr["x"],
            fr["y"],
            int(fr.get("delay_num", 10)),
            int(fr.get("delay_den", 100)),
            disp_apng,
            blend_apng,
        )
        seq += 1
        return make_chunk(b"fcTL", data)

    for i, fr in enumerate(frames):
        out.extend(fctl_chunk(fr))
        zdata = _frame_scanline_zlib(fr["rgba"], fr["w"], fr["h"])
        if i == 0:
            # 第一帧图像数据用 IDAT（默认图像）
            out.extend(make_chunk(b"IDAT", zdata))
        else:
            fd = struct.pack(">I", seq) + zdata
            seq += 1
            out.extend(make_chunk(b"fdAT", fd))

    out.extend(make_chunk(b"IEND", b""))
    with open(path, "wb") as fh_out:
        fh_out.write(bytes(out))
