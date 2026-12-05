"""16 位 PCM WAV 的最小读写器（仅标准库）。

读取时自行遍历 RIFF chunk，支持：

* ``WAVE_FORMAT_PCM`` (1)；
* ``WAVE_FORMAT_EXTENSIBLE`` (0xFFFE) 且子格式为 PCM；
* 单声道 / 立体声、16 位小端。

写出的 WAV 是标准 44 字节头 + 小端 int16 交错数据，区间导出时
只写该半开区间内的帧。
"""

from __future__ import annotations

import array
import struct
import sys
from dataclasses import dataclass

WAVE_FORMAT_PCM = 0x0001
WAVE_FORMAT_EXTENSIBLE = 0xFFFE


class WavError(ValueError):
    pass


@dataclass
class WavData:
    sample_rate: int
    channels: int
    frames: list[list[int]]  # frames[c]：第 c 声道、按帧排列的采样列表

    @property
    def nframes(self) -> int:
        return len(self.frames[0]) if self.frames else 0

    def interleaved_bytes(self) -> bytes:
        """返回与 WAV data chunk 等价的小端交错 PCM 字节。"""
        n = self.nframes
        a = array.array("h")
        # 逐帧、逐声道交错
        a.extend(
            self.frames[c][i]
            for i in range(n)
            for c in range(self.channels)
        )
        if sys.byteorder != "little":
            a.byteswap()
        return a.tobytes()


def _pcm_to_channels(pcm: bytes, channels: int, nframes: int) -> list[list[int]]:
    total_samples = nframes * channels
    a = array.array("h")
    a.frombytes(pcm[: total_samples * 2])
    if sys.byteorder != "little":
        a.byteswap()
    return [list(a[c::channels]) for c in range(channels)]


def read_wav(path: str) -> WavData:
    with open(path, "rb") as f:
        blob = f.read()

    if len(blob) < 12 or blob[:4] != b"RIFF" or blob[8:12] != b"WAVE":
        raise WavError(f"{path}: 不是 RIFF/WAVE 文件")

    pos = 12
    fmt = None
    pcm: bytes | None = None

    while pos + 8 <= len(blob):
        chunk_id = blob[pos : pos + 4]
        (chunk_size,) = struct.unpack_from("<I", blob, pos + 4)
        body_start = pos + 8
        body_end = body_start + chunk_size
        if body_end > len(blob):
            raise WavError(f"{path}: RIFF chunk {chunk_id!r} 长度超出文件")
        body = blob[body_start:body_end]

        if chunk_id == b"fmt ":
            if chunk_size < 16:
                raise WavError(f"{path}: fmt chunk 过短")
            tag, channels, rate, _byte_rate, block_align, bits = struct.unpack_from(
                "<HHIIHH", body, 0
            )
            if tag == WAVE_FORMAT_EXTENSIBLE:
                if chunk_size < 40:
                    raise WavError(f"{path}: EXTENSIBLE fmt chunk 过短")
                sub_tag = struct.unpack_from("<H", body, 24)[0]
                if sub_tag != WAVE_FORMAT_PCM:
                    raise WavError(
                        f"{path}: 仅支持 PCM 子格式，extensible 子格式标签 {sub_tag}"
                    )
                tag = WAVE_FORMAT_PCM
            if tag != WAVE_FORMAT_PCM:
                raise WavError(f"{path}: 不支持的 WAV 格式标签 0x{tag:04x}（仅 PCM）")
            if bits != 16:
                raise WavError(f"{path}: 仅支持 16 位 PCM（实际 {bits} 位）")
            if channels not in (1, 2):
                raise WavError(f"{path}: 仅支持单声道/立体声（实际 {channels} 声道）")
            fmt = (rate, channels, block_align)

        elif chunk_id == b"data":
            pcm = body

        # RIFF chunk 按偶数字节对齐，奇数长度时有 1 字节填充。
        pos = body_end + (chunk_size & 1)

    if fmt is None:
        raise WavError(f"{path}: 缺少 fmt chunk")
    if pcm is None:
        raise WavError(f"{path}: 缺少 data chunk")

    rate, channels, block_align = fmt
    frame_bytes = 2 * channels
    if block_align and block_align != frame_bytes:
        # 不阻断读取，但按实际 16bit*声道 计算帧数。
        pass
    nframes = len(pcm) // frame_bytes
    if nframes == 0:
        raise WavError(f"{path}: data chunk 中没有音频帧")

    frames = _pcm_to_channels(pcm, channels, nframes)
    return WavData(sample_rate=rate, channels=channels, frames=frames)


def write_wav(path: str, sample_rate: int, channels: int, frames: list[list[int]]) -> None:
    """把按声道排列的采样写成标准 16 位 PCM WAV。"""
    if not frames:
        raise WavError("没有可写出的采样")
    n = len(frames[0])
    if channels != len(frames):
        raise WavError("声道数与 frames 列表不一致")
    if any(len(ch) != n for ch in frames):
        raise WavError("各声道帧数不一致")
    if sample_rate <= 0:
        raise WavError("采样率必须为正数")

    data = WavData(sample_rate=sample_rate, channels=channels, frames=frames).interleaved_bytes()
    byte_rate = sample_rate * 2 * channels
    fmt_chunk = struct.pack(
        "<HHIIHH",
        WAVE_FORMAT_PCM,
        channels,
        sample_rate,
        byte_rate,
        2 * channels,
        16,
    )
    header = (
        b"RIFF"
        + struct.pack("<I", 36 + len(data))
        + b"WAVE"
        + b"fmt "
        + struct.pack("<I", len(fmt_chunk))
        + fmt_chunk
        + b"data"
        + struct.pack("<I", len(data))
    )
    with open(path, "wb") as f:
        f.write(header)
        f.write(data)
