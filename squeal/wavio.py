"""16 位 PCM WAV 的只读加载与短样写出。

设计约束:

- 只接受 16 位 PCM、单/双声道、44.1k/48kHz,其余格式直接报错。
- 源录音只读: :class:`WaveRead` 以 ``rb`` 打开,全模块没有任何写源文件的路径;
  短样通过 :func:`write_wav` 写到调用方指定的输出目录。
- 所有时间都能追到采样: 报告里的采样下标即本模块返回的帧序号。
"""

from __future__ import annotations

import wave
from dataclasses import dataclass

SUPPORTED_RATES = (44100, 48000)
SUPPORTED_CHANNELS = (1, 2)
SAMPLE_WIDTH = 2  # 16 bit
_INT16_SCALE = 32768.0


class WavFormatError(ValueError):
    """输入 WAV 不满足工具约定的格式。"""


@dataclass(frozen=True)
class WaveData:
    """解码后的录音。

    channels: 每声道一个 ``list[int]``,长度均为 :attr:`n_frames`,
    元素是原始 16 位有符号整数(不做归一化,保证短样写回时位精确)。
    """

    path: str
    sample_rate: int
    channels: tuple[list[int], ...]

    @property
    def n_frames(self) -> int:
        return len(self.channels[0])

    @property
    def n_channels(self) -> int:
        return len(self.channels)

    @property
    def duration(self) -> float:
        return self.n_frames / self.sample_rate

    def mono_float(self, channel: int) -> list[float]:
        """取一个声道并归一化到 [-1, 1),供分析使用。"""
        return [s / _INT16_SCALE for s in self.channels[channel]]


def load_wav(path: str) -> WaveData:
    """加载并校验一个 16 位 PCM WAV。

    只读打开 (``rb``),不修改源文件。非 PCM 压缩、位深/声道/采样率不符
    都会抛 :class:`WavFormatError`。
    """
    with wave.open(path, "rb") as wf:
        n_channels = wf.getnchannels()
        sample_width = wf.getsampwidth()
        sample_rate = wf.getframerate()
        compression = wf.getcomptype()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)
        # wave.readframes 在数据不足时静默只返回已有字节,必须自行核对 EOF。
        if wf.getnframes() > 0 and len(raw) < n_frames * wf.getnchannels() * sample_width:
            raise WavFormatError(f"{path}: 数据块被截断,帧数声明与实际字节不符")

    if compression != "NONE":
        raise WavFormatError(f"{path}: 仅支持无压缩 PCM,实际压缩类型 {compression}")
    if sample_width != SAMPLE_WIDTH:
        raise WavFormatError(f"{path}: 仅支持 16 位 PCM,实际位深 {sample_width * 8} bit")
    if n_channels not in SUPPORTED_CHANNELS:
        raise WavFormatError(f"{path}: 仅支持单声道/双声道,实际 {n_channels} 声道")
    if sample_rate not in SUPPORTED_RATES:
        raise WavFormatError(
            f"{path}: 仅支持 {SUPPORTED_RATES[0]}/{SUPPORTED_RATES[1]} Hz,实际 {sample_rate} Hz"
        )

    expected = n_frames * n_channels * SAMPLE_WIDTH
    if len(raw) != expected:
        raise WavFormatError(
            f"{path}: 数据块长度 {len(raw)} 与声明帧数 {n_frames} 不一致(期望 {expected} 字节)"
        )

    planar: list[list[int]] = [[] for _ in range(n_channels)]
    # 小端 16 位有符号; WAV PCM 一律小端,本机若为大端需转码,这里做显式处理。
    import sys

    swap = sys.byteorder == "big"
    for frame in range(n_frames):
        base = frame * n_channels * 2
        for ch in range(n_channels):
            lo = raw[base + ch * 2]
            hi = raw[base + ch * 2 + 1]
            value = (hi << 8) | lo
            if value >= 0x8000:
                value -= 0x10000
            if swap:  # pragma: no cover - 现网均为小端,保留正确性分支
                value = ((value & 0xFF) << 8) | ((value >> 8) & 0xFF)
            planar[ch].append(value)

    return WaveData(path=path, sample_rate=sample_rate, channels=tuple(planar))


def write_wav(path: str, sample_rate: int, channels: tuple[list[int], ...]) -> None:
    """把 16 位整数声道数据写成标准 PCM WAV(短样导出用)。"""
    n_channels = len(channels)
    if n_channels not in SUPPORTED_CHANNELS:
        raise WavFormatError(f"写出仅支持 1/2 声道,实际 {n_channels}")
    n_frames = len(channels[0])
    if any(len(ch) != n_frames for ch in channels):
        raise WavFormatError("写出时各声道长度不一致")

    interleaved = bytearray(n_frames * n_channels * 2)
    idx = 0
    for frame in range(n_frames):
        for ch in range(n_channels):
            value = channels[ch][frame]
            value = max(-32768, min(32767, int(value)))
            if value < 0:
                value += 0x10000
            interleaved[idx] = value & 0xFF
            interleaved[idx + 1] = (value >> 8) & 0xFF
            idx += 2

    with wave.open(path, "wb") as wf:
        wf.setnchannels(n_channels)
        wf.setsampwidth(SAMPLE_WIDTH)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(interleaved))
