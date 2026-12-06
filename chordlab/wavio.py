"""16-bit PCM 单声道 WAV 的读写与按采样号切样。

只用标准库 ``wave`` + ``array``，保证离线、零依赖。
"""

from __future__ import annotations

import array
import os
import wave
from dataclasses import dataclass
from typing import List, Optional, Tuple

PCM_16 = 16


class WavFormatError(ValueError):
    """输入 WAV 不符合工具约定（16-bit PCM 单声道）。"""


@dataclass
class WavData:
    samples: List[float]  # [-1.0, 1.0]
    sample_rate: int
    path: Optional[str] = None

    @property
    def n_samples(self) -> int:
        return len(self.samples)

    @property
    def duration_s(self) -> float:
        return len(self.samples) / self.sample_rate


def read_wav(path: str) -> WavData:
    """读取 WAV。要求 16-bit PCM 单声道（任务约定的输入）。

    对常见的 16-bit 立体声会给出明确错误；其他位深同样拒绝并提示。
    """
    with wave.open(path, "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sr = wf.getframerate()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)

    if sampwidth != 2:
        raise WavFormatError(
            f"{path}: 仅支持 16-bit PCM（sampwidth={sampwidth}），请先转换为 16-bit WAV。"
        )
    if channels != 1:
        raise WavFormatError(
            f"{path}: 仅支持单声道（nchannels={channels}），请先混流/抽取为单声道。"
        )

    ints = array.array("h")
    ints.frombytes(raw)
    # wave 读取的是本机字节序；macOS/x86 与 arm 均为小端，WAV PCM 也是小端。
    if sys_byteorder_big():
        ints.byteswap()
    samples = [v / 32768.0 for v in ints]
    return WavData(samples=samples, sample_rate=sr, path=path)


def sys_byteorder_big() -> bool:
    import sys

    return sys.byteorder == "big"


def write_wav(path: str, samples: List[float], sample_rate: int) -> None:
    """把 [-1,1] 浮点样本写成 16-bit PCM 单声道 WAV（自动限幅）。"""
    out = array.array("h")
    for x in samples:
        if x > 1.0:
            x = 1.0
        elif x < -1.0:
            x = -1.0
        v = int(round(x * 32767.0))
        if v > 32767:
            v = 32767
        elif v < -32768:
            v = -32768
        out.append(v)
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(out.tobytes())


@dataclass
class CutResult:
    """一次留量切样的实际取值（采样号均相对输入全曲）。"""

    requested_start: int   # 区间起点 - 前留量
    requested_end: int     # 区间终点 + 后留量
    actual_start: int      # 夹到 [0, n] 后的实际起点
    actual_end: int        # 夹到 [0, n] 后的实际终点
    clamped_head: bool     # 前留量在输入开头被截断
    clamped_tail: bool     # 后留量在输入结尾被截断
    pad_head_samples: int
    pad_tail_samples: int

    @property
    def actual_duration_s(self) -> float:
        return 0.0  # 由调用方结合 sr 计算；保留字段以简化序列化


def cut_range(
    n_samples: int,
    start_sample: int,
    end_sample: int,
    pad_head: int = 0,
    pad_tail: int = 0,
) -> CutResult:
    """计算带前后留量的实际切取范围，并报告首尾夹取情况。

    ``start_sample/end_sample`` 为区间在输入中的采样号（end 为排他或含端点均可，
    调用方统一按 ``[start, end)`` 处理）。
    """
    req_start = max(0, int(start_sample) - int(pad_head))
    req_end = min(n_samples, int(end_sample) + int(pad_tail))
    actual_start = max(0, req_start)
    actual_end = min(n_samples, req_end)
    return CutResult(
        requested_start=int(start_sample) - int(pad_head),
        requested_end=int(end_sample) + int(pad_tail),
        actual_start=actual_start,
        actual_end=actual_end,
        clamped_head=(int(start_sample) - int(pad_head)) < 0,
        clamped_tail=(int(end_sample) + int(pad_tail)) > n_samples,
        pad_head_samples=int(pad_head),
        pad_tail_samples=int(pad_tail),
    )


def extract_cut(samples: List[float], cut: CutResult) -> List[float]:
    return samples[cut.actual_start:cut.actual_end]
