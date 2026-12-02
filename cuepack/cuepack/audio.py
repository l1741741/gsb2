"""音频探测、抽取、WAV 读写与提示音检测。

所有外部解码都走 ffmpeg/ffprobe；工具内部统一在输出采样率/声道的
signed-16-bit PCM 网格上处理，保证规划样本号与成品样本号一一对应。
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
import sys
import wave
from array import array
from dataclasses import dataclass
from pathlib import Path
from typing import Optional, Sequence

from .errors import ToolMissingError


@dataclass
class ProbeInfo:
    path: Path
    duration: float
    sample_rate: int
    channels: int
    codec: str = ""
    channel_layout: str = ""


def _run(cmd: list[str], *, capture_stdout: bool = True) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            cmd,
            stdout=subprocess.PIPE if capture_stdout else None,
            stderr=subprocess.PIPE,
            check=False,
        )
    except FileNotFoundError as exc:
        raise ToolMissingError(f"外部程序不存在: {cmd[0]}（请安装 ffmpeg 或在配置中指定路径）") from exc


def ensure_tools(ffmpeg_bin: Optional[str] = None, ffprobe_bin: Optional[str] = None) -> tuple[str, str]:
    ff = ffmpeg_bin or shutil.which("ffmpeg")
    fp = ffprobe_bin or shutil.which("ffprobe")
    if not ff:
        raise ToolMissingError("找不到 ffmpeg，请先安装（macOS: brew install ffmpeg）")
    if not fp:
        raise ToolMissingError("找不到 ffprobe（随 ffmpeg 一起安装）")
    return ff, fp


def probe_media(path: str | Path, ffprobe_bin: Optional[str] = None) -> ProbeInfo:
    """探测媒体文件时长与第一条音频流的参数。"""
    fp = ffprobe_bin or shutil.which("ffprobe")
    if not fp:
        raise ToolMissingError("找不到 ffprobe")
    p = Path(path)
    proc = _run(
        [
            fp,
            "-v", "error",
            "-print_format", "json",
            "-show_format",
            "-show_streams",
            str(p),
        ]
    )
    if proc.returncode != 0:
        raise ToolMissingError(
            f"ffprobe 无法读取 {p}: {proc.stderr.decode('utf-8', 'replace')[-500:]}"
        )
    try:
        info = json.loads(proc.stdout.decode("utf-8", "replace"))
    except json.JSONDecodeError as exc:
        raise ToolMissingError(f"ffprobe 输出无法解析: {exc}") from exc

    audio_streams = [s for s in info.get("streams", []) if s.get("codec_type") == "audio"]
    if not audio_streams:
        raise ToolMissingError(f"视频中没有音频流: {p}（本工具需要源音频作为参考轨）")
    stream = audio_streams[0]

    duration = None
    if stream.get("duration"):
        try:
            duration = float(stream["duration"])
        except (TypeError, ValueError):
            duration = None
    if duration is None:
        fmt = info.get("format", {})
        if fmt.get("duration"):
            duration = float(fmt["duration"])
    if duration is None or duration <= 0:
        raise ToolMissingError(f"无法确定媒体时长: {p}")

    return ProbeInfo(
        path=p.resolve(),
        duration=duration,
        sample_rate=int(stream.get("sample_rate", 48000)),
        channels=int(stream.get("channels", 2)),
        codec=str(stream.get("codec_name", "")),
        channel_layout=str(stream.get("channel_layout", "")),
    )


def raw_s16le_to_array(data: bytes) -> array:
    """把 ffmpeg 输出的 s16le 字节解析成交错采样 array('h')。"""
    samples = array("h")
    if data:
        samples.frombytes(data)
        if sys.byteorder != "little":  # 目标平台 macOS 为小端，这里保证可移植
            samples.byteswap()
    return samples


def extract_window_raw(
    video: str | Path,
    src_in_sec: float,
    src_out_sec: float,
    sample_rate: int,
    channels: int,
    ffmpeg_bin: str,
) -> array:
    """抽取 ``[src_in_sec, src_out_sec]`` 窗口，返回目标格式的交错 s16 样本。

    使用输入级 ``-ss`` 快速定位 + ``-t`` 限长；对 PCM 夹具与同采样率源
    可做到样本级一致（测试中有逐样本比对）。返回长度可能因容器取整有
    少量偏差，由调用方按规划样本数截断/补零。
    """
    duration = max(0.0, src_out_sec - src_in_sec)
    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel", "error",
        "-nostdin",
        "-ss", f"{src_in_sec:.6f}",
        "-i", str(video),
        "-t", f"{duration:.6f}",
        "-vn",
        "-ac", str(channels),
        "-ar", str(sample_rate),
        "-c:a", "pcm_s16le",
        "-f", "s16le",
        "pipe:1",
    ]
    proc = _run(cmd)
    if proc.returncode != 0:
        raise ToolMissingError(
            f"ffmpeg 抽取窗口失败 ({src_in_sec:.3f}-{src_out_sec:.3f}s): "
            f"{proc.stderr.decode('utf-8', 'replace')[-800:]}"
        )
    return raw_s16le_to_array(proc.stdout)


def decode_audio_raw(
    media: str | Path,
    sample_rate: int,
    channels: int,
    ffmpeg_bin: str,
) -> array:
    """把任意音频/提示音文件解码成目标格式交错 s16 样本。"""
    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel", "error",
        "-nostdin",
        "-i", str(media),
        "-vn",
        "-ac", str(channels),
        "-ar", str(sample_rate),
        "-c:a", "pcm_s16le",
        "-f", "s16le",
        "pipe:1",
    ]
    proc = _run(cmd)
    if proc.returncode != 0:
        raise ToolMissingError(
            f"ffmpeg 解码提示音文件失败 {media}: "
            f"{proc.stderr.decode('utf-8', 'replace')[-800:]}"
        )
    return raw_s16le_to_array(proc.stdout)


def write_wav(path: str | Path, sample_rate: int, channels: int, samples: Sequence[int]) -> None:
    """把交错 s16 样本写成 16-bit PCM WAV（先写临时文件由调用方决定原子替换）。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(int(channels))
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        # array('h') 在小端机器上即为 s16le；统一用 tobytes 写出
        if isinstance(samples, array):
            data = samples.tobytes()
            if sys.byteorder != "little":
                swapped = array("h", samples)
                swapped.byteswap()
                data = swapped.tobytes()
        else:
            arr = array("h", (int(max(-32768, min(32767, v))) for v in samples))
            data = arr.tobytes()
            if sys.byteorder != "little":
                arr.byteswap()
                data = arr.tobytes()
        wf.writeframes(data)


def read_wav(path: str | Path) -> tuple[int, int, array]:
    """读取本工具写出的 16-bit PCM WAV，返回 (sample_rate, channels, 交错样本)。"""
    with wave.open(str(path), "rb") as wf:
        sr = wf.getframerate()
        ch = wf.getnchannels()
        width = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if width != 2:
        raise ToolMissingError(f"暂只支持 16-bit WAV 读取: {path} (sampwidth={width})")
    samples = raw_s16le_to_array(frames)
    return sr, ch, samples


def mono_mix(samples: Sequence[int], channels: int, start_frame: int = 0,
             frame_count: Optional[int] = None) -> list[float]:
    """把交错多声道样本混合成单声道 float 列表（用于检测）。"""
    total_frames = len(samples) // channels
    if frame_count is None:
        frame_count = total_frames - start_frame
    end = min(total_frames, start_frame + frame_count)
    out: list[float] = []
    for f in range(max(0, start_frame), end):
        base = f * channels
        acc = 0
        for c in range(channels):
            acc += samples[base + c]
        out.append(acc / channels)
    return out


def goertzel_magnitude(mono: Sequence[float], freq: float, sample_rate: int) -> float:
    """Goertzel 算法返回某频率的归一化功率（越大说明该频分量越强）。"""
    n = len(mono)
    if n < 16 or freq <= 0:
        return 0.0
    k = int(round(freq * n / sample_rate))
    k = max(1, min(k, n - 1))
    omega = 2.0 * math.pi * k / n
    coeff = 2.0 * math.cos(omega)
    s_prev2 = 0.0
    s_prev = 0.0
    for x in mono:
        s = float(x) + coeff * s_prev - s_prev2
        s_prev2 = s_prev
        s_prev = s
    power = s_prev2 * s_prev2 + s_prev * s_prev - coeff * s_prev * s_prev2
    return max(0.0, power) / (n * n)


def rms(mono: Sequence[float]) -> float:
    if not mono:
        return 0.0
    return math.sqrt(sum(x * x for x in mono) / len(mono))


def tone_present(
    samples: Sequence[int],
    channels: int,
    sample_rate: int,
    freq: float,
    at_frame: int,
    span_frames: int,
    *,
    ratio_threshold: float = 3.0,
    rms_threshold: float = 400.0,
) -> tuple[bool, float, float]:
    """检测 ``[at_frame, at_frame+span)`` 窗口内是否存在指定频率的提示音。

    返回 (是否命中, 目标频功率比, 窗口 RMS)。比值为目标频 Goertzel 功率
    与两个邻频功率最大值之比。
    """
    mono = mono_mix(samples, channels, at_frame, span_frames)
    if len(mono) < 16:
        return False, 0.0, 0.0
    target = goertzel_magnitude(mono, freq, sample_rate)
    ref1 = goertzel_magnitude(mono, max(60.0, freq * 0.72), sample_rate)
    ref2 = goertzel_magnitude(mono, freq * 1.28, sample_rate)
    ref = max(ref1, ref2, 1e-12)
    ratio = target / ref
    level = rms(mono)
    hit = ratio >= ratio_threshold and level >= rms_threshold
    return hit, ratio, level


def scan_tone(
    samples: Sequence[int],
    channels: int,
    sample_rate: int,
    freq: float,
    *,
    window_sec: float = 0.03,
    hop_sec: float = 0.01,
    ratio_threshold: float = 3.0,
    rms_threshold: float = 400.0,
) -> list[tuple[float, float]]:
    """在整条轨上滑动搜索某频率脉冲，返回命中区间 ``[(start_sec, end_sec)]``。

    用于测试「相邻任务的提示声没有混进来」：若 A 轨里出现了只属于 B
    的标记频率，这里会返回命中区间。
    """
    total_frames = len(samples) // channels
    win = max(16, int(round(window_sec * sample_rate)))
    hop = max(1, int(round(hop_sec * sample_rate)))
    hits: list[tuple[int, int]] = []
    start = 0
    while start + win <= total_frames:
        hit, _, level = tone_present(
            samples, channels, sample_rate, freq, start, win,
            ratio_threshold=ratio_threshold, rms_threshold=rms_threshold,
        )
        if hit:
            hits.append((start, start + win))
        start += hop
    # 合并相邻命中窗口
    merged: list[tuple[int, int]] = []
    for a, b in hits:
        if merged and a <= merged[-1][1] + hop:
            merged[-1] = (merged[-1][0], max(merged[-1][1], b))
        else:
            merged.append((a, b))
    return [(a / sample_rate, b / sample_rate) for a, b in merged]


def estimate_dominant_freq(
    samples: Sequence[int],
    channels: int,
    sample_rate: int,
    at_frame: int = 0,
    span_frames: Optional[int] = None,
    *,
    low: float = 200.0,
    high: float = 4000.0,
) -> float:
    """粗略估计一段音频的主导频率（用于自定义提示音文件的校验指纹）。"""
    mono = mono_mix(samples, channels, at_frame, span_frames)
    if not mono:
        return 0.0
    best_f, best_power = 0.0, -1.0
    f = low
    while f <= high:
        p = goertzel_magnitude(mono, f, sample_rate)
        if p > best_power:
            best_power = p
            best_f = f
        f *= 1.05
    return round(best_f, 1)
