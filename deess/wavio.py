"""单声道 16-bit PCM WAV 读写（仅用标准库 wave/struct/array）。"""

from __future__ import annotations

import struct
import sys
import wave
from array import array
from pathlib import Path


class WavError(ValueError):
    pass


def read_wav(path: str | Path) -> tuple[list[float], int, dict]:
    """读取 WAV，返回 (float32 范围样本列表[-1,1], 采样率, 信息)。

    严格要求单声道、16-bit PCM；其他格式抛出 WavError。
    """
    path = Path(path)
    with wave.open(str(path), "rb") as w:
        nch = w.getnchannels()
        sampwidth = w.getsampwidth()
        sr = w.getframerate()
        nframes = w.getnframes()
        comptype = w.getcomptype()
        raw = w.readframes(nframes)

    if comptype != "NONE":
        raise WavError(f"不支持压缩 WAV（comp={comptype}），请提供 PCM WAV")
    if sampwidth != 2:
        raise WavError(f"仅支持 16-bit PCM WAV，实际位深 {sampwidth * 8}-bit：{path}")
    if nch != 1:
        raise WavError(f"仅支持单声道 WAV，实际 {nch} 声道：{path}")

    count = len(raw) // 2
    if count:
        ints = struct.unpack("<%dh" % count, raw)
        samples = [v / 32768.0 for v in ints]
    else:
        samples = []
    info = {"channels": nch, "sampwidth": sampwidth, "frames": nframes, "sample_rate": sr}
    return samples, sr, info


def write_wav(path: str | Path, samples: list[float] | tuple[float, ...], sr: int) -> Path:
    """把 [-1,1] float 样本写成单声道 16-bit PCM WAV（削波保护，确定性、无抖动）。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    a = array("h")
    append = a.append
    for v in samples:
        if v > 1.0:
            v = 1.0
        elif v < -1.0:
            v = -1.0
        append(int(round(v * 32767.0)))
    if sys.byteorder != "little":
        a.byteswap()
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(a.tobytes())
    return path


def wav_info(path: str | Path) -> dict:
    with wave.open(str(path), "rb") as w:
        return {
            "channels": w.getnchannels(),
            "sampwidth": w.getsampwidth(),
            "sample_rate": w.getframerate(),
            "frames": w.getnframes(),
            "comptype": w.getcomptype(),
        }
