# -*- coding: utf-8 -*-
"""无第三方依赖的 WAV 读写。

支持 PCM（8/16/24/32 bit）与 IEEE float（32/64 bit），含
``WAVE_FORMAT_EXTENSIBLE`` 扩展格式。样本统一以 ``float`` 表示，
范围约 [-1, 1]；多声道按 ``data[channel][sample]`` 组织。
"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import List, Tuple

WAVE_FORMAT_PCM = 0x0001
WAVE_FORMAT_IEEE_FLOAT = 0x0003
WAVE_FORMAT_EXTENSIBLE = 0xFFFE


@dataclass
class WaveFile:
    """读入的 WAV 文件。"""

    path: str
    sample_rate: int
    channels: List[List[float]]
    sample_width: int          # 容器位深（字节）
    is_float: bool
    full_scale: float          # 整数格式的满量程绝对值（float 为 1.0）

    @property
    def nframes(self) -> int:
        return len(self.channels[0]) if self.channels else 0

    @property
    def duration(self) -> float:
        return self.nframes / float(self.sample_rate)


# --------------------------------------------------------------------------- #
# 读取
# --------------------------------------------------------------------------- #
def _iter_chunks(buf: bytes):
    """遍历 RIFF 块，产出 (fourcc, payload_bytes)。"""
    if buf[:4] != b"RIFF" or buf[8:12] != b"WAVE":
        raise ValueError("不是 RIFF/WAVE 文件")
    pos = 12
    size = len(buf)
    while pos + 8 <= size:
        fourcc = buf[pos:pos + 4]
        (chunk_size,) = struct.unpack_from("<I", buf, pos + 4)
        payload_start = pos + 8
        payload_end = payload_start + chunk_size
        if payload_end > size:
            raise ValueError(f"块 {fourcc!r} 长度超出文件")
        yield fourcc, buf[payload_start:payload_end]
        pos = payload_end + (chunk_size & 1)  # 块按字对齐


def _decode_pcm(raw: bytes, width: int, nframes: int, nch: int) -> List[List[float]]:
    channels: List[List[float]] = [[] for _ in range(nch)]
    if width == 1:
        # 8-bit PCM 是无符号的
        for i in range(nframes * nch):
            channels[i % nch].append((raw[i] - 128) / 128.0)
        return channels

    if width == 2:
        count = nframes * nch
        vals = struct.unpack("<%dh" % count, raw[:count * 2])
        scale = 32768.0
    elif width == 3:
        vals = []
        for i in range(nframes * nch):
            b0, b1, b2 = raw[i * 3:i * 3 + 3]
            v = b0 | (b1 << 8) | (b2 << 16)
            if v & 0x800000:
                v -= 1 << 24
            vals.append(v)
        scale = float(1 << 23)
    elif width == 4:
        count = nframes * nch
        vals = struct.unpack("<%di" % count, raw[:count * 4])
        scale = float(1 << 31)
    else:
        raise ValueError(f"不支持的 PCM 位深: {width * 8} bit")

    for i, v in enumerate(vals):
        channels[i % nch].append(v / scale)
    return channels


def _decode_float(raw: bytes, width: int, nframes: int, nch: int) -> List[List[float]]:
    count = nframes * nch
    if width == 4:
        vals = struct.unpack("<%df" % count, raw[:count * 4])
    elif width == 8:
        vals = struct.unpack("<%dd" % count, raw[:count * 8])
    else:
        raise ValueError(f"不支持的 float 位深: {width * 8} bit")
    channels: List[List[float]] = [[] for _ in range(nch)]
    for i, v in enumerate(vals):
        channels[i % nch].append(float(v))
    return channels


def read_wav(path: str) -> WaveFile:
    """读取 WAV 为 :class:`WaveFile`。"""
    with open(path, "rb") as fh:
        buf = fh.read()

    fmt = None
    raw = None
    for fourcc, payload in _iter_chunks(buf):
        if fourcc == b"fmt ":
            fmt = payload
        elif fourcc == b"data":
            raw = payload

    if fmt is None or raw is None:
        raise ValueError(f"{path}: 缺少 fmt 或 data 块")

    (tag, nch, sr, _bytes_per_sec, _block_align, bits) = struct.unpack_from(
        "<HHIIHH", fmt, 0
    )
    if tag == WAVE_FORMAT_EXTENSIBLE and len(fmt) >= 40:
        # SubFormat 前 2 字节才是真实格式标签
        tag = struct.unpack_from("<H", fmt, 24)[0]

    width = bits // 8
    frame_bytes = width * nch
    if frame_bytes == 0:
        raise ValueError(f"{path}: 非法声道数或位深")
    nframes = len(raw) // frame_bytes

    if tag == WAVE_FORMAT_PCM:
        channels = _decode_pcm(raw, width, nframes, nch)
        full_scale = float(1 << (bits - 1)) if bits > 8 else 128.0
        is_float = False
    elif tag == WAVE_FORMAT_IEEE_FLOAT:
        channels = _decode_float(raw, width, nframes, nch)
        full_scale = 1.0
        is_float = True
    else:
        raise ValueError(f"{path}: 不支持的格式标签 0x{tag:04x}")

    return WaveFile(
        path=path,
        sample_rate=sr,
        channels=channels,
        sample_width=width,
        is_float=is_float,
        full_scale=full_scale,
    )


# --------------------------------------------------------------------------- #
# 写入
# --------------------------------------------------------------------------- #
def _encode_pcm16(channels: List[List[float]]) -> bytes:
    nch = len(channels)
    nframes = len(channels[0])
    out = bytearray(nframes * nch * 2)
    for i in range(nframes):
        for ch in range(nch):
            v = max(-1.0, min(1.0, channels[ch][i]))
            iv = int(round(v * 32767.0))
            if iv >= 32767:
                iv = 32767
            elif iv <= -32768:
                iv = -32768
            struct.pack_into("<h", out, (i * nch + ch) * 2, iv)
    return bytes(out)


def _encode_float32(channels: List[List[float]]) -> bytes:
    nch = len(channels)
    nframes = len(channels[0])
    return struct.pack(
        "<%df" % (nframes * nch),
        *[channels[ch][i] for i in range(nframes) for ch in range(nch)],
    )


def write_wav(
    path: str,
    channels: List[List[float]],
    sample_rate: int,
    fmt: str = "pcm16",
) -> None:
    """写多声道 WAV。``fmt`` 取 ``pcm16`` 或 ``float32``。

    调用方应自行控制峰值；PCM16 写入时仍做硬性夹取防止溢出。
    """
    if not channels or not channels[0]:
        raise ValueError("没有可写入的样本")
    nch = len(channels)
    nframes = len(channels[0])
    if any(len(c) != nframes for c in channels):
        raise ValueError("各声道长度不一致")

    if fmt == "pcm16":
        tag = WAVE_FORMAT_PCM
        bits = 16
        data = _encode_pcm16(channels)
    elif fmt == "float32":
        tag = WAVE_FORMAT_IEEE_FLOAT
        bits = 32
        data = _encode_float32(channels)
    else:
        raise ValueError(f"未知写入格式: {fmt}")

    block_align = nch * bits // 8
    byte_rate = sample_rate * block_align
    header = b"RIFF" + struct.pack(
        "<I4s4sIHHIIHH4sI",
        36 + len(data), b"WAVE",
        b"fmt ", 16,
        tag, nch, sample_rate, byte_rate, block_align, bits,
        b"data", len(data),
    )
    with open(path, "wb") as fh:
        fh.write(header)
        fh.write(data)


def split_time_range(
    spec: str | None, duration: float
) -> Tuple[float, float]:
    """解析 ``[起,止]`` 时间范围（秒或 mm:ss.s）；None 表示整段。"""
    if spec is None:
        return 0.0, duration

    text = spec.strip().strip("[]()")
    if "," in text:
        a, b = text.split(",", 1)
    elif ":" in text and text.count(":") >= 1 and "-" not in text:
        a, b = text.split(":", 1)  # 兼容 mm:ss 单冒号写法的拆分场景
    else:
        parts = text.split("-", 1)
        a, b = parts if len(parts) == 2 else (parts[0], "")

    def _one(token: str, default: float) -> float:
        token = token.strip()
        if not token:
            return default
        return parse_time(token)

    start = _one(a, 0.0)
    end = _one(b, duration)
    if end <= start:
        raise ValueError(f"时间范围无效: {spec!r}（止须晚于起）")
    return start, end


def parse_time(token: str) -> float:
    """``12.5``（秒）或 ``01:02.3``（分:秒）转秒。"""
    token = token.strip()
    if ":" in token:
        minutes, seconds = token.rsplit(":", 1)
        return int(minutes) * 60.0 + float(seconds)
    return float(token)
