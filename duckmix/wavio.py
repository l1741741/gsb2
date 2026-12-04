"""PCM WAV 读取与 16-bit PCM 写出，只依赖标准库。

读取支持 8/16/24/32-bit 整数 PCM（WAVE_FORMAT_PCM）。
内部统一为 ``array('d')`` 浮点声道，取值范围约 [-1, 1]。

整数与浮点的换算统一使用 2^15 = 32768 作为 16-bit 满刻度基准，
因此增益为 1 时「读入 -> 写出」可以逐样本还原（见 encode_int16）。
"""

from __future__ import annotations

import array
import math
import sys
import wave
from dataclasses import dataclass
from typing import List


@dataclass
class WavData:
    """解码后的 WAV：sr 采样率，channels 为每声道一个 array('d')。"""

    sr: int
    channels: List[array.array]

    @property
    def nchannels(self) -> int:
        return len(self.channels)

    @property
    def frames(self) -> int:
        return len(self.channels[0]) if self.channels else 0


def _little_endian_array(type_code: str, raw: bytes) -> "array.array":
    arr = array.array(type_code)
    arr.frombytes(raw)
    if sys.byteorder != "little":
        arr.byteswap()
    return arr


def read_wav(path: str) -> WavData:
    """读取 PCM WAV 为 :class:`WavData`。非 PCM（如 IEEE float/压缩）会报错。"""
    try:
        wf = wave.open(path, "rb")
    except wave.Error as exc:  # pragma: no cover - 由调用方转成友好错误
        raise ValueError(f"无法打开 WAV {path!r}: {exc}") from exc

    with wf:
        nch = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sr = wf.getframerate()
        nframes = wf.getnframes()
        comptype = wf.getcomptype()
        raw = wf.readframes(nframes)

    if comptype != "NONE":
        raise ValueError(
            f"{path!r} 不是未压缩 PCM WAV（压缩类型 {comptype!r}）；"
            "请先用 ffmpeg 转成 PCM WAV，例如: ffmpeg -i in.wav -c:a pcm_s16le out.wav"
        )
    if nch < 1 or nch > 8:
        raise ValueError(f"{path!r} 声道数异常: {nch}")
    if sr <= 0:
        raise ValueError(f"{path!r} 采样率异常: {sr}")

    chans: List[array.array] = [array.array("d", [0.0]) * nframes for _ in range(nch)]

    if sampwidth == 1:  # 8-bit PCM 是无符号的
        raw8 = _little_endian_array("B", raw)
        for i in range(nframes):
            base = i * nch
            for c in range(nch):
                chans[c][i] = (raw8[base + c] - 128) / 128.0

    elif sampwidth == 2:
        raw16 = _little_endian_array("h", raw)
        for i in range(nframes):
            base = i * nch
            for c in range(nch):
                chans[c][i] = raw16[base + c] / 32768.0

    elif sampwidth == 4:
        if array.array("i").itemsize != 4:
            raise ValueError("当前平台不支持 32-bit PCM 读取")
        raw32 = _little_endian_array("i", raw)
        for i in range(nframes):
            base = i * nch
            for c in range(nch):
                chans[c][i] = raw32[base + c] / 2147483648.0

    elif sampwidth == 3:  # 24-bit 小端有符号
        for i in range(nframes):
            base = i * nch * 3
            for c in range(nch):
                off = base + c * 3
                v = raw[off] | (raw[off + 1] << 8) | (raw[off + 2] << 16)
                if v & 0x800000:
                    v -= 1 << 24
                chans[c][i] = v / 8388608.0

    else:
        raise ValueError(f"{path!r} 不支持的 PCM 位深: {sampwidth * 8}-bit")

    return WavData(sr=sr, channels=chans)


def encode_int16(x: float) -> int:
    """浮点 [-1,1] -> 有符号 16-bit 整数，四舍五入并饱和。

    饱和而非回绕，保证混音超限不会产生整数回绕噪声。
    换算基准与 :func:`read_wav` 一致（32768），gain=1 可逐样本往返。
    """
    if x >= 0.0:
        q = int(math.floor(x * 32768.0 + 0.5))
    else:
        q = -int(math.floor((-x) * 32768.0 + 0.5))
    if q > 32767:
        return 32767
    if q < -32768:
        return -32768
    return q


def write_wav(
    path: str,
    sr: int,
    channels: List[array.array],
    *,
    chunk_frames: int = 8192,
) -> None:
    """把浮点声道数组写成 16-bit PCM WAV（自动饱和，不回绕）。"""
    if not channels:
        raise ValueError("write_wav 需要至少一个声道")
    nframes = len(channels[0])
    for c in channels[1:]:
        if len(c) != nframes:
            raise ValueError("所有声道长度必须一致")

    with wave.open(path, "wb") as wf:
        wf.setnchannels(len(channels))
        wf.setsampwidth(2)
        wf.setframerate(sr)
        for start in range(0, nframes, chunk_frames):
            end = min(nframes, start + chunk_frames)
            chunk = array.array("h")
            append = chunk.append
            for i in range(start, end):
                for c in range(len(channels)):
                    append(encode_int16(channels[c][i]))
            if sys.byteorder != "little":
                chunk.byteswap()
            wf.writeframes(chunk.tobytes())


def read_int16_samples(path: str):
    """直接读取 16-bit WAV 的交错整数样本（测试/核对用）。"""
    with wave.open(path, "rb") as wf:
        nch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        raw = wf.readframes(wf.getnframes())
    if sw != 2:
        raise ValueError(f"{path!r} 不是 16-bit WAV")
    arr = _little_endian_array("h", raw)
    return sr, nch, arr
