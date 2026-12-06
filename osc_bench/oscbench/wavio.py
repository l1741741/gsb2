"""单声道 PCM16 WAV 读写。

``WavWriter`` 支持多次 ``write_samples`` 分块写入：文件头先占位，
``close()`` 时回填 RIFF/data 长度。分块只影响写出次数，不参与任何
相位计算——相位由 :mod:`oscbench.synth` 的绝对采样核心保证。
"""

from __future__ import annotations

import struct
from pathlib import Path
from typing import Iterable, Sequence

PCM16_MAX = 32767


def float_to_pcm16(samples: Sequence[float] | Iterable[float]) -> bytes:
    if not isinstance(samples, Sequence):
        samples = list(samples)
    out = bytearray(len(samples) * 2)
    for i, x in enumerate(samples):
        if x != x:  # NaN
            x = 0.0
        if x > 1.0:
            x = 1.0
        elif x < -1.0:
            x = -1.0
        # 四舍五入到最近整数；-1.0 -> -32768
        v = int(round(x * PCM16_MAX))
        if v > PCM16_MAX:
            v = PCM16_MAX
        elif v < -32768:
            v = -32768
        struct.pack_into("<h", out, i * 2, v)
    return bytes(out)


class WavWriter:
    def __init__(self, path: str | Path, fs: int) -> None:
        self.path = Path(path)
        self.fs = int(fs)
        self.n_frames = 0
        self._f = self.path.open("wb")
        # 44 字节标准 PCM 头，长度字段先写 0，close 回填
        self._header = bytearray(44)
        struct.pack_into("<4s", self._header, 0, b"RIFF")
        struct.pack_into("<I", self._header, 4, 0)          # RIFF size 占位
        struct.pack_into("<4s", self._header, 8, b"WAVE")
        struct.pack_into("<4s", self._header, 12, b"fmt ")
        struct.pack_into("<I", self._header, 16, 16)        # fmt chunk size
        struct.pack_into("<H", self._header, 20, 1)        # PCM
        struct.pack_into("<H", self._header, 22, 1)        # mono
        struct.pack_into("<I", self._header, 24, self.fs)
        struct.pack_into("<I", self._header, 28, self.fs * 2)  # byte rate
        struct.pack_into("<H", self._header, 32, 2)        # block align
        struct.pack_into("<H", self._header, 34, 16)       # bits per sample
        struct.pack_into("<4s", self._header, 36, b"data")
        struct.pack_into("<I", self._header, 40, 0)        # data size 占位
        self._f.write(self._header)
        self._closed = False

    def write_samples(self, samples: Sequence[float]) -> int:
        """写入一块浮点采样（[-1,1]），返回本块帧数。"""
        data = float_to_pcm16(samples)
        self._f.write(data)
        self.n_frames += len(samples)
        return len(samples)

    def write_pcm16_bytes(self, pcm: bytes) -> int:
        if len(pcm) % 2:
            raise ValueError("PCM16 字节数必须为偶数")
        self._f.write(pcm)
        self.n_frames += len(pcm) // 2
        return len(pcm) // 2

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        data_bytes = self.n_frames * 2
        riff_size = 36 + data_bytes
        self._f.seek(4)
        self._f.write(struct.pack("<I", riff_size))
        self._f.seek(40)
        self._f.write(struct.pack("<I", data_bytes))
        self._f.close()

    def __enter__(self) -> "WavWriter":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if exc_type is None:
            self.close()
        else:
            self._f.close()


def write_wav(path: str | Path, samples: Sequence[float], fs: int, chunk: int = 4096) -> int:
    """一次性/分块写出 WAV；chunk 只决定每次 write 的块大小。"""
    n = len(samples)
    with WavWriter(path, fs) as w:
        for s in range(0, n, chunk):
            w.write_samples(samples[s:s + chunk])
        return w.n_frames


def read_wav(path: str | Path) -> tuple[int, list[float]]:
    """读取本工具写出的单声道 PCM16 WAV，返回 (fs, float samples)。"""
    p = Path(path)
    data = p.read_bytes()
    if len(data) < 44 or data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError(f"{p} 不是合法 WAV（缺少 RIFF/WAVE 标识）")
    pos = 12
    fs = None
    pcm = None
    while pos + 8 <= len(data):
        tag = data[pos:pos + 4]
        size = struct.unpack_from("<I", data, pos + 4)[0]
        body = pos + 8
        if tag == b"fmt ":
            if size < 16:
                raise ValueError("fmt chunk 过短")
            fmt, channels, rate, _brate, _balign, bits = struct.unpack_from(
                "<HHIIHH", data, body
            )
            if fmt != 1 or channels != 1 or bits != 16:
                raise ValueError(
                    f"只支持单声道 PCM16 WAV，收到 fmt={fmt} ch={channels} bits={bits}"
                )
            fs = rate
        elif tag == b"data":
            pcm = data[body:body + size]
            break
        pos = body + size + (size & 1)  # chunk 偶数字节对齐
    if fs is None or pcm is None:
        raise ValueError(f"{p} 缺少 fmt/data chunk")
    n = len(pcm) // 2
    samples = [0.0] * n
    for i in range(n):
        v = struct.unpack_from("<h", pcm, i * 2)[0]
        samples[i] = v / PCM16_MAX
    return fs, samples
