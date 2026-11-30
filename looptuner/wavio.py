"""PCM WAV 读写(仅标准库,支持 8/16/24/32 位整型 PCM,任意声道数)。

采样在内部统一为 float,范围 [-1.0, 1.0)。写回时保持原始位深与声道,
浮点先按位深缩放、四舍五入到整数,越界样本被夹住并计入裁剪计数。
"""

from __future__ import annotations

import array
import hashlib
import os
import wave
from dataclasses import dataclass

_SIGNED_SCALE = {1: 128.0, 2: 32768.0, 3: 8388608.0, 4: 2147483648.0}
_INT_MAX = {1: 127, 2: 32767, 3: 8388607, 4: 2147483647}
_INT_MIN = {1: -128, 2: -32768, 3: -8388608, 4: -2147483648}


@dataclass
class WavData:
    """内存中的 WAV 数据。

    channels: 每声道一个 float list,长度均等于 nframes。
    sampwidth: 原始位宽(字节)。
    """

    channels: list[list[float]]
    framerate: int
    sampwidth: int
    path: str | None = None

    @property
    def nchannels(self) -> int:
        return len(self.channels)

    @property
    def nframes(self) -> int:
        return len(self.channels[0]) if self.channels else 0

    def sha256(self) -> str:
        if not self.path:
            raise ValueError("内存数据没有源文件路径")
        h = hashlib.sha256()
        with open(self.path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()


def read_wav(path: str) -> WavData:
    """读取整型 PCM WAV;非 PCM / 非支持位深会抛 ValueError。"""
    with wave.open(path, "rb") as wf:
        nch, sw, fr, nframes = wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.getnframes()
        raw = wf.readframes(nframes)
        comp = wf.getcomptype()
    if comp != "NONE":
        raise ValueError(f"仅支持整型 PCM WAV,文件压缩类型为 {comp}")
    if sw not in _SIGNED_SCALE:
        raise ValueError(f"不支持的位宽 {sw * 8} 位,仅支持 8/16/24/32 位整型 PCM")

    total = nframes * nch
    if sw == 1:
        # 8 位 PCM 是无符号的,中点 128
        vals = [(b - 128) / 128.0 for b in raw]
    elif sw == 2:
        a = array.array("h")
        a.frombytes(raw)
        if sys_byteorder_native_big():
            a.byteswap()
        vals = [x / 32768.0 for x in a]
    elif sw == 4:
        a = array.array("i")
        a.frombytes(raw)
        if sys_byteorder_native_big():
            a.byteswap()
        vals = [x / 2147483648.0 for x in a]
    else:  # 24 位小端有符号,逐样本解析
        vals = [0.0] * total
        scale = _SIGNED_SCALE[3]
        for i in range(total):
            b0, b1, b2 = raw[i * 3], raw[i * 3 + 1], raw[i * 3 + 2]
            x = b0 | (b1 << 8) | (b2 << 16)
            if x & 0x800000:
                x -= 1 << 24
            vals[i] = x / scale

    channels = [vals[ch::nch] for ch in range(nch)]
    return WavData(channels=channels, framerate=fr, sampwidth=sw, path=os.path.abspath(path))


def sys_byteorder_native_big() -> bool:
    import sys

    return sys.byteorder == "big"


def encode_samples(channels: list[list[float]], sampwidth: int) -> tuple[bytes, int]:
    """把多声道 float 交错编码为 PCM 字节,返回 (字节, 裁剪样本数)。

    裁剪按交错后的样本计数(一个声道一次越界算一个)。
    """

    nframes = len(channels[0])
    nch = len(channels)
    scale = _SIGNED_SCALE[sampwidth]
    lo, hi = _INT_MIN[sampwidth], _INT_MAX[sampwidth]
    clipped = 0

    if sampwidth == 1:
        out = bytearray(nframes * nch)
        k = 0
        for n in range(nframes):
            for ch in range(nch):
                r = round_int(channels[ch][n] * scale)
                if r < lo or r > hi:
                    clipped += 1
                    r = lo if r < lo else hi
                out[k] = r + 128
                k += 1
        return bytes(out), clipped

    if sampwidth == 3:
        out = bytearray(nframes * nch * 3)
        k = 0
        for n in range(nframes):
            for ch in range(nch):
                r = round_int(channels[ch][n] * scale)
                if r < lo or r > hi:
                    clipped += 1
                    r = lo if r < lo else hi
                # WAV 始终小端
                out[k] = r & 0xFF
                out[k + 1] = (r >> 8) & 0xFF
                out[k + 2] = (r >> 16) & 0xFF
                k += 3
        return bytes(out), clipped

    code = {2: "h", 4: "i"}[sampwidth]
    ints = array.array(code)
    for n in range(nframes):
        for ch in range(nch):
            r = round_int(channels[ch][n] * scale)
            if r < lo or r > hi:
                clipped += 1
                r = lo if r < lo else hi
            ints.append(r)
    if sys_byteorder_native_big():
        ints.byteswap()
    return ints.tobytes(), clipped


def round_int(x: float) -> int:
    """四舍五入到整数(负数按绝对值对称,避免 round() 的银行家规则)。"""

    import math

    return int(math.floor(x + 0.5) if x >= 0 else math.ceil(x - 0.5))


def write_wav(path: str, channels: list[list[float]], framerate: int, sampwidth: int) -> int:
    """写整型 PCM WAV,返回写回过程中被夹住的越界样本数。"""

    nch = len(channels)
    nframes = len(channels[0])
    if any(len(c) != nframes for c in channels):
        raise ValueError("各声道长度不一致")
    payload, clipped = encode_samples(channels, sampwidth)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(nch)
        wf.setsampwidth(sampwidth)
        wf.setframerate(framerate)
        wf.writeframes(payload)
    return clipped
