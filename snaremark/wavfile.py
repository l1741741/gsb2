"""16-bit 单声道 PCM WAV 读写与格式校验（仅依赖标准库 wave + numpy）。"""
from __future__ import annotations

import hashlib
import wave
from dataclasses import dataclass
from pathlib import Path

import numpy as np

SUPPORTED_SAMPLE_RATES = (44100, 48000)
SAMPLE_WIDTH = 2  # 16-bit
INT16_MAX = 32767
# 峰值达到该绝对值即视为“接近削波”（约 -0.21 dBFS）
NEAR_CLIP_INT = 32000


class WavFormatError(ValueError):
    """WAV 不符合本工具输入约定（44.1/48k、16-bit、单声道 PCM）。"""


@dataclass(frozen=True)
class Audio:
    path: str
    sample_rate: int
    pcm: np.ndarray  # dtype=int16, shape=(n,)

    @property
    def n_samples(self) -> int:
        return int(self.pcm.shape[0])

    @property
    def duration_s(self) -> float:
        return self.n_samples / self.sample_rate

    @property
    def float(self) -> np.ndarray:
        """归一化到 [-1, 1] 的 float64 波形。"""
        return self.pcm.astype(np.float64) / (INT16_MAX + 1)

    def sha256(self) -> str:
        h = hashlib.sha256()
        h.update(self.pcm.tobytes())
        return h.hexdigest()


def read_wav(path: str | Path, *, require_rate: bool = True) -> Audio:
    """读取 WAV；严格校验格式。

    参考音频可能来自同次录音的不同导出，默认同样要求 44.1/48k；
    跨采样率参考在 matcher 中做线性重采样，因此这里可传 require_rate=False。
    """
    path = Path(path)
    if not path.is_file():
        raise WavFormatError(f"WAV 文件不存在: {path}")
    try:
        with wave.open(str(path), "rb") as wf:
            channels = wf.getnchannels()
            width = wf.getsampwidth()
            rate = wf.getframerate()
            comp = wf.getcomptype()
            n_frames = wf.getnframes()
            raw = wf.readframes(n_frames)
    except wave.Error as exc:  # pragma: no cover - 取决于损坏文件
        raise WavFormatError(f"无法解析 WAV {path}: {exc}") from exc

    if comp != "NONE":
        raise WavFormatError(f"{path}: 仅支持未压缩 PCM，收到压缩类型 {comp!r}")
    if width != SAMPLE_WIDTH:
        raise WavFormatError(
            f"{path}: 要求 16-bit PCM (sampwidth=2)，实际 {width*8}-bit"
        )
    if channels != 1:
        raise WavFormatError(f"{path}: 要求单声道 (mono)，实际 {channels} 声道")
    if require_rate and rate not in SUPPORTED_SAMPLE_RATES:
        raise WavFormatError(
            f"{path}: 要求采样率 44100 或 48000 Hz，实际 {rate} Hz"
        )
    if len(raw) != n_frames * SAMPLE_WIDTH:
        raise WavFormatError(f"{path}: PCM 数据长度与帧头不一致")

    pcm = np.frombuffer(raw, dtype="<i2").copy()
    return Audio(path=str(path), sample_rate=int(rate), pcm=pcm)


def write_wav(path: str | Path, pcm_int16: np.ndarray, sample_rate: int) -> Path:
    """把 int16 单声道数据写成 16-bit PCM WAV。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    pcm = np.asarray(pcm_int16, dtype="<i2")
    if pcm.ndim != 1:
        raise ValueError("write_wav 仅接受一维单声道数据")
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(SAMPLE_WIDTH)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm.tobytes())
    return path


def float_to_int16(x: np.ndarray) -> np.ndarray:
    """float [-1,1] -> int16，超出范围硬削波（样例生成器用）。"""
    x = np.clip(np.asarray(x, dtype=np.float64), -1.0, 1.0)
    return np.round(x * INT16_MAX).astype("<i2")


def clip_info(pcm: np.ndarray) -> dict:
    """统计一段 int16 数据的峰值与削波情况。"""
    pcm = np.asarray(pcm, dtype="<i2")
    if pcm.size == 0:
        return {"peak_int": 0, "peak_dbfs": float("-inf"),
                "hard_clip_samples": 0, "near_clip_samples": 0,
                "clipped": False, "near_clip": False}
    peak_abs = int(np.max(np.abs(pcm)))
    hard = int(np.count_nonzero(np.abs(pcm) >= INT16_MAX))
    near = int(np.count_nonzero(np.abs(pcm) >= NEAR_CLIP_INT))
    peak_dbfs = 20.0 * np.log10(max(peak_abs, 1) / (INT16_MAX + 1))
    return {
        "peak_int": peak_abs,
        "peak_dbfs": float(peak_dbfs),
        "hard_clip_samples": hard,
        "near_clip_samples": near,
        "clipped": hard > 0,
        "near_clip": peak_abs >= NEAR_CLIP_INT,
    }


def resample_linear(x: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    """线性插值重采样（仅用于把异采样率参考对齐到主文件速率）。"""
    if src_sr == dst_sr:
        return x.astype(np.float64, copy=False)
    n_dst = int(round(x.shape[0] * dst_sr / src_sr))
    if n_dst <= 1:
        return x.astype(np.float64, copy=False)
    src_pos = np.arange(n_dst, dtype=np.float64) * (src_sr / dst_sr)
    i0 = np.floor(src_pos).astype(np.int64)
    frac = src_pos - i0
    i1 = np.minimum(i0 + 1, x.shape[0] - 1)
    i0 = np.minimum(i0, x.shape[0] - 1)
    return x[i0] * (1.0 - frac) + x[i1] * frac
