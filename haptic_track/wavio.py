"""PCM WAV 读写（仅用标准库 wave/struct/array）。

支持 8-bit 无符号、16/24/32-bit 有符号整数 PCM，单声道或多声道。
读取时把选定声道解码为归一化 float32 array（[-1, 1]）。
"""

from __future__ import annotations

import array
import math
import sys
import wave
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class WavInfo:
    path: str
    sample_rate: int
    channels: int
    sampwidth: int  # 每个采样的字节数
    nframes: int   # 每声道采样数（= 时长 * sample_rate）

    @property
    def duration_s(self) -> float:
        return self.nframes / self.sample_rate


def read_wav_info(path: str | Path) -> WavInfo:
    with wave.open(str(path), "rb") as w:
        return WavInfo(
            path=str(path),
            sample_rate=w.getframerate(),
            channels=w.getnchannels(),
            sampwidth=w.getsampwidth(),
            nframes=w.getnframes(),
        )


def _bytes_to_signed_samples(raw: bytes, sampwidth: int) -> array.array:
    """把交错 PCM 字节解码为有符号整数 array（本机字节序统一按小端处理）。"""
    if sampwidth == 1:
        # 8-bit PCM 是无符号的
        a = array.array("B")
        a.frombytes(raw)
        return a  # type: ignore[return-value]
    if sampwidth == 2:
        a = array.array("h")
        a.frombytes(raw)
        if sys.byteorder != "little":
            a.byteswap()
        return a  # type: ignore[return-value]
    if sampwidth == 4:
        a = array.array("i")
        if a.itemsize != 4:  # 极端平台上 'i' 不是 4 字节时退化为手工解码
            return _decode_manual(raw, sampwidth)
        a.frombytes(raw)
        if sys.byteorder != "little":
            a.byteswap()
        return a  # type: ignore[return-value]
    if sampwidth == 3:
        return _decode_manual(raw, 3)
    raise ValueError(f"不支持的 PCM 位深: {sampwidth * 8}-bit")


def _decode_manual(raw: bytes, sampwidth: int) -> array.array:
    """手工解码 24/32-bit（或非原生宽度）有符号 PCM（小端）。"""
    out = array.array("i")
    step = sampwidth
    sign_bits = sampwidth * 8
    sign_mask = 1 << (sign_bits - 1)
    sign_offset = 1 << sign_bits
    for off in range(0, len(raw) - step + 1, step):
        v = 0
        for b in range(step):
            v |= raw[off + b] << (8 * b)
        if v & sign_mask:  # 符号扩展
            v -= sign_offset
        out.append(v)
    return out


def read_channel(path: str | Path, channel: int = 0) -> tuple[WavInfo, array.array]:
    """读取 WAV 并返回 (信息, 选定声道的归一化 float32 采样)。"""
    info = read_wav_info(path)
    if channel < 0 or channel >= info.channels:
        raise ValueError(
            f"声道序号 {channel} 越界：文件有 {info.channels} 个声道 "
            f"(0..{info.channels - 1})；也可用 left/right。"
        )
    with wave.open(str(path), "rb") as w:
        raw = w.readframes(info.nframes)

    total_per_channel = info.nframes
    if info.sampwidth == 1:
        # 8-bit 无符号，逐帧取声道
        ch = array.array(
            "f",
            ((raw[f * info.channels + channel] - 128) / 128.0 for f in range(total_per_channel)),
        )
        return info, ch

    ints = _bytes_to_signed_samples(raw, info.sampwidth)
    # ints 是交错的全部声道采样
    if info.sampwidth == 2:
        scale = 32768.0
    elif info.sampwidth == 4:
        scale = 2147483648.0
    elif info.sampwidth == 3:
        scale = 8388608.0
    else:  # pragma: no cover
        scale = 32768.0

    ch = array.array(
        "f",
        (ints[f * info.channels + channel] / scale for f in range(total_per_channel)),
    )
    return info, ch


def parse_channel_spec(spec: str, channels: int) -> int:
    """把 --channel 规格（0/1/left/right/l/r）解析为声道下标。"""
    s = str(spec).strip().lower()
    if s in ("left", "l", "左", "左声道"):
        return 0
    if s in ("right", "r", "右", "右声道"):
        return 1 if channels >= 2 else 0
    try:
        idx = int(s)
    except ValueError as exc:
        raise ValueError(f"无法识别的声道规格: {spec!r}（用 0 基序号或 left/right）") from exc
    if idx < 0 or idx >= channels:
        raise ValueError(f"声道序号 {idx} 越界：文件有 {channels} 个声道")
    return idx


def _clamp1(v: float) -> float:
    if v > 1.0:
        return 1.0
    if v < -1.0:
        return -1.0
    return v


def write_mono_pcm16(path: str | Path, sample_rate: int, samples) -> None:
    """把浮点 [-1,1] 单声道采样写成 16-bit PCM WAV。"""
    pcm = array.array("h")
    append = pcm.append
    for v in samples:
        append(int(round(_clamp1(float(v)) * 32767.0)))
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm.tobytes())


def write_stereo_pcm16(path: str | Path, sample_rate: int, left, right) -> None:
    """把两个浮点声道写成交错 16-bit PCM 立体声 WAV。"""
    pcm = array.array("h")
    append = pcm.append
    for lv, rv in zip(left, right):
        append(int(round(_clamp1(float(lv)) * 32767.0)))
        append(int(round(_clamp1(float(rv)) * 32767.0)))
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm.tobytes())


def sine_samples(sample_rate: int, n: int, freq_hz: float, amp: float = 1.0,
                  phase: float = 0.0) -> array.array:
    """生成 n 个正弦浮点采样（合成 demo / 测试用）。"""
    out = array.array("f", [0.0]) * n
    inc = 2.0 * math.pi * freq_hz / sample_rate
    ph = phase
    for i in range(n):
        out[i] = amp * math.sin(ph)
        ph += inc
        if ph >= 2.0 * math.pi:
            ph -= 2.0 * math.pi
    return out
