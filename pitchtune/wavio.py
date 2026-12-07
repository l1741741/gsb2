"""16-bit PCM 单声道 WAV 读写。

只支持本工具需要的格式：PCM、单声道、采样位深 16 bit。
读入时归一化到 float64 的 [-1, 1)；写出时做防削波软限制并量化回 int16。
"""

from __future__ import annotations

import wave

import numpy as np


def read_wav(path: str) -> tuple[np.ndarray, int]:
    """读取单声道 16-bit PCM WAV。

    返回 (samples float64, sample_rate)。
    """
    with wave.open(path, "rb") as wf:
        n_channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sample_rate = wf.getframerate()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)

    if n_channels != 1:
        raise ValueError(f"只支持单声道 WAV，文件有 {n_channels} 个声道: {path}")
    if sampwidth != 2:
        raise ValueError(f"只支持 16-bit PCM WAV，文件位深为 {sampwidth * 8} bit: {path}")

    samples = np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0
    return samples, sample_rate


def write_wav(path: str, samples: np.ndarray, sample_rate: int) -> None:
    """把 float 样本写成 16-bit PCM 单声道 WAV，样本数保持不变。"""
    x = np.asarray(samples, dtype=np.float64)
    if x.ndim != 1:
        raise ValueError("只支持单声道样本")

    peak = float(np.max(np.abs(x))) if x.size else 0.0
    if peak > 1.0:
        # 变调本身不改变幅度，这里只防御浮点误差/叠加误差造成的越界。
        x = x / peak * 0.999
    clipped = np.clip(x, -1.0, 1.0)
    pcm = np.round(clipped * 32767.0).astype("<i2")

    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm.tobytes())


def sample_count(path: str) -> int:
    with wave.open(path, "rb") as wf:
        return wf.getnframes()
