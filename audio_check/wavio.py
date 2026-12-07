"""PCM / IEEE-float WAV 读写，仅使用标准库。

读：支持 8/16/24/32 bit 整数 PCM 与 32 bit IEEE float（含 WAVE_FORMAT_EXTENSIBLE），
统一返回 ``float64`` 数值、满量程归一化到 ``[-1.0, 1.0]``。

写：

* :func:`write_float_wav` 写 32 bit IEEE float，重混音和差值都用它——
  差值是浮点动态范围里的真实结果，绝不为塞进整数声压而先各自限幅。
* :func:`write_pcm_wav` 供合成夹具写“真实交付形态”的 PCM 母带/分轨。
"""

from __future__ import annotations

import array
import struct
import wave
from dataclasses import dataclass

from .errors import CheckerError

# array 模块类型码按平台位宽选取，再统一转小端。
_ARRAY_TYPE = {
    16: "h",
    32: "l" if array.array("l").itemsize == 4 else "i",
}


@dataclass(frozen=True)
class WaveData:
    """读入的一段音频。"""

    sample_rate: int
    channels: list[list[float]]
    """按声道存放，每个声道是一个 Python float 列表。"""

    @property
    def n_channels(self) -> int:
        return len(self.channels)

    @property
    def n_frames(self) -> int:
        return len(self.channels[0]) if self.channels else 0


def _read_riff(path: str) -> tuple[bytes, int, int, int, int]:
    """手工解析 RIFF，返回 (音频块, 采样率, 声道数, 位深, 格式标签)。

    标准库 :mod:`wave` 不识别 24 bit 与 extensible 头，因此自行按块扫描。
    """
    with open(path, "rb") as fh:
        buf = fh.read()
    if len(buf) < 12 or buf[0:4] != b"RIFF" or buf[8:12] != b"WAVE":
        raise CheckerError(f"{path}: 不是 WAV (RIFF/WAVE) 文件")

    fmt_tag = None
    fmt_body: bytes | None = None
    data = b""
    pos = 12
    while pos + 8 <= len(buf):
        chunk_id = buf[pos:pos + 4]
        (chunk_size,) = struct.unpack_from("<I", buf, pos + 4)
        body_start = pos + 8
        body_end = body_start + chunk_size
        if body_end > len(buf):
            raise CheckerError(f"{path}: {chunk_id!r} 块长度超出文件")
        if chunk_id == b"fmt ":
            fmt_body = buf[body_start:body_end]
        elif chunk_id == b"data":
            data = buf[body_start:body_end]
        pos = body_end + (chunk_size & 1)  # 块按字对齐，奇数补一个 pad 字节

    if fmt_body is None:
        raise CheckerError(f"{path}: 缺少 fmt 块")
    if not data:
        raise CheckerError(f"{path}: 缺少 data 块")

    (
        fmt_tag,
        n_channels,
        sample_rate,
        _byte_rate,
        _block_align,
        bits,
    ) = struct.unpack_from("<HHIIHH", fmt_body, 0)

    # WAVE_FORMAT_EXTENSIBLE: 真正的格式在 SubFormat GUID 前两个字节。
    if fmt_tag == 0xFFFE and len(fmt_body) >= 24:
        (fmt_tag,) = struct.unpack_from("<H", fmt_body, 24)
    return data, sample_rate, n_channels, bits, fmt_tag


def read_wav(path: str) -> WaveData:
    """读取 WAV 并归一化为 float64 声道列表。"""
    data, sample_rate, n_channels, bits, fmt_tag = _read_riff(path)

    if n_channels < 1 or n_channels > 2:
        raise CheckerError(f"{path}: 只支持单/双声道，实际 {n_channels} 声道")

    if fmt_tag == 3 and bits == 32:
        raw = array.array("f")
        raw.frombytes(data[: len(data) // 4 * 4])
        if array.array("f").itemsize != 4:  # pragma: no cover - 常规平台均为 4
            raise CheckerError("当前平台 32bit float 宽度异常")
        if sys_byteorder() == "big":  # pragma: no cover
            raw.byteswap()
        interleaved = list(map(float, raw))
    elif fmt_tag == 1 and bits in (8, 16, 24, 32):
        interleaved = _decode_pcm(data, bits)
    else:
        raise CheckerError(
            f"{path}: 不支持的格式 (format_tag={fmt_tag}, bits={bits})，"
            "仅支持 8/16/24/32 bit PCM 与 32 bit float"
        )

    n_frames, rest = divmod(len(interleaved), n_channels)
    if rest:
        raise CheckerError(f"{path}: data 块长度与声道数不整除")
    channels = [
        interleaved[ch::n_channels]
        for ch in range(n_channels)
    ]
    return WaveData(sample_rate=sample_rate, channels=channels)


def _decode_pcm(data: bytes, bits: int) -> list[float]:
    scale = 1.0 / float(1 << (bits - 1))
    if bits == 8:
        # WAV 8 bit PCM 是无符号、中点 128。
        return [(b - 128) / 128.0 for b in data]
    if bits == 24:
        out: list[float] = []
        append = out.append
        n = len(data) // 3
        for i in range(n):
            b0, b1, b2 = data[3 * i], data[3 * i + 1], data[3 * i + 2]
            v = b0 | (b1 << 8) | (b2 << 16)
            if v & 0x800000:
                v -= 1 << 24  # 手工符号扩展
            append(v * scale)
        return out

    code = _ARRAY_TYPE[bits]
    raw = array.array(code)
    width = raw.itemsize * 8
    if width != bits:  # pragma: no cover - 类型码选择已保证
        raise CheckerError(f"内部错误: {bits}bit 数组宽度为 {width}")
    raw.frombytes(data[: len(data) // (bits // 8) * (bits // 8)])
    if sys_byteorder() == "big":  # pragma: no cover
        raw.byteswap()
    return [v * scale for v in raw]


def sys_byteorder() -> str:
    return "big" if struct.pack("=H", 1) == b"\x00\x01" else "little"


def _riff_header(n_channels: int, sample_rate: int, bits: int,
                 data_bytes: int, fmt_tag: int) -> bytes:
    block_align = n_channels * bits // 8
    byte_rate = sample_rate * block_align
    riff_size = 4 + (8 + 16) + (8 + data_bytes)
    if fmt_tag == 3:  # float 头带 2 字节扩展信息
        riff_size += 2
    return struct.pack(
        "<4sI4s4sIHHIIHH",
        b"RIFF", riff_size, b"WAVE",
        b"fmt ", 18 if fmt_tag == 3 else 16,
        fmt_tag, n_channels, sample_rate, byte_rate,
        block_align, bits,
    ) + (b"\x00\x00" if fmt_tag == 3 else b"")


def write_float_wav(path: str, sample_rate: int,
                    channels: list[list[float]]) -> None:
    """写 32 bit IEEE float WAV（多声道按帧交织）。

    不做任何限幅；超过 1.0 的重混音原样落盘。
    """
    n_channels = len(channels)
    n_frames = min(len(ch) for ch in channels)
    flat = array.array("f")
    extend = flat.extend
    for i in range(n_frames):
        extend(ch[i] for ch in channels)
    if sys_byteorder() == "big":  # pragma: no cover
        flat.byteswap()
    payload = flat.tobytes()
    header = _riff_header(n_channels, sample_rate, 32, len(payload), 3)
    with open(path, "wb") as fh:
        fh.write(header)
        fh.write(struct.pack("<4sI", b"data", len(payload)))
        fh.write(payload)


def _quantize_pcm(samples: list[float], bits: int) -> bytes:
    max_v = (1 << (bits - 1)) - 1
    min_v = -(1 << (bits - 1))
    if bits == 8:
        return bytes(
            min(255, max(0, int(round(s * 128.0)) + 128)) for s in samples
        )
    if bits == 24:
        out = bytearray()
        for s in samples:
            v = min(max_v, max(min_v, int(round(s * float(1 << 23)))))
            v &= 0xFFFFFF
            out += bytes((v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF))
        return bytes(out)

    code = _ARRAY_TYPE[bits]
    raw = array.array(code)
    scale = float(1 << (bits - 1))
    for s in samples:
        raw.append(min(max_v, max(min_v, int(round(s * scale)))))
    if sys_byteorder() == "big":  # pragma: no cover
        raw.byteswap()
    return raw.tobytes()


def write_pcm_wav(path: str, sample_rate: int,
                  channels: list[list[float]], bits: int = 16) -> None:
    """写整数 PCM WAV（夹具合成用），写入时做一次舍入限幅。"""
    if bits not in (8, 16, 24, 32):
        raise CheckerError(f"不支持的 PCM 位深: {bits}")
    n_channels = len(channels)
    n_frames = min(len(ch) for ch in channels)
    interleaved: list[float] = []
    for i in range(n_frames):
        interleaved.extend(ch[i] for ch in channels)
    payload = _quantize_pcm(interleaved, bits)
    header = _riff_header(n_channels, sample_rate, bits, len(payload), 1)
    with open(path, "wb") as fh:
        fh.write(header)
        fh.write(struct.pack("<4sI", b"data", len(payload)))
        fh.write(payload)


def probe_with_wave_module(path: str) -> None:
    """开发期自检：标准库 wave 能打开我们写出的 16bit PCM。"""
    with wave.open(path, "rb") as wf:
        wf.readframes(wf.getnframes())
