"""16 位单声道 PCM WAV 读写。

只支持本工具需要的格式：PCM（format tag 1）、单声道、16 bit、
采样率 16 kHz 或 48 kHz。其余格式直接报错，避免静默错读。
"""

from __future__ import annotations

import wave
from dataclasses import dataclass

SUPPORTED_RATES = (16000, 48000)


class WavFormatError(ValueError):
    """WAV 格式不符合本工具约定时抛出。"""


@dataclass(frozen=True)
class WavData:
    """内存中的一段 WAV。

    samples 为有符号 16 位整数列表，frame_rate 为采样率。
    """

    samples: list[int]
    frame_rate: int

    def __len__(self) -> int:
        return len(self.samples)


def read_wav(path: str) -> WavData:
    """读取 16 位单声道 PCM WAV，返回 :class:`WavData`。"""
    try:
        with wave.open(path, "rb") as wf:
            n_channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            frame_rate = wf.getframerate()
            comp_type = wf.getcomptype()
            n_frames = wf.getnframes()
            raw = wf.readframes(n_frames)
    except (wave.Error, EOFError, OSError) as exc:
        raise WavFormatError(f"无法读取 WAV {path}: {exc}") from exc

    if comp_type != "NONE":
        raise WavFormatError(f"仅支持 PCM WAV，当前压缩类型为 {comp_type}")
    if n_channels != 1:
        raise WavFormatError(f"仅支持单声道 WAV，当前声道数为 {n_channels}")
    if sampwidth != 2:
        raise WavFormatError(f"仅支持 16 位 WAV，当前样本宽度为 {sampwidth * 8} 位")
    if frame_rate not in SUPPORTED_RATES:
        rates = " / ".join(str(r) for r in SUPPORTED_RATES)
        raise WavFormatError(f"仅支持采样率 {rates} Hz，当前为 {frame_rate} Hz")

    if len(raw) != n_frames * 2:
        raise WavFormatError("WAV 数据块长度与帧数不一致，文件可能已损坏")

    samples = list(_from_bytes(raw))
    return WavData(samples=samples, frame_rate=frame_rate)


def write_wav(path: str, samples: list[int], frame_rate: int) -> None:
    """将 16 位整数样本写成单声道 PCM WAV。"""
    if frame_rate not in SUPPORTED_RATES:
        raise WavFormatError(f"不支持的采样率: {frame_rate}")
    frames = _to_bytes(samples)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(frame_rate)
        wf.writeframes(frames)


def _from_bytes(raw: bytes):
    """小端有符号 16 位 -> int 生成器。"""
    for i in range(0, len(raw), 2):
        lo = raw[i]
        hi = raw[i + 1]
        value = lo | (hi << 8)
        if value >= 0x8000:
            value -= 0x10000
        yield value


def _to_bytes(samples: list[int]) -> bytes:
    out = bytearray(len(samples) * 2)
    for i, value in enumerate(samples):
        if not isinstance(value, int):
            raise TypeError("write_wav 只接受 int 样本")
        if value < -32768 or value > 32767:
            raise ValueError(f"样本超出 16 位范围: {value}")
        u16 = value & 0xFFFF
        j = i * 2
        out[j] = u16 & 0xFF
        out[j + 1] = (u16 >> 8) & 0xFF
    return bytes(out)
