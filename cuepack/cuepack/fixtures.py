"""可复现的测试夹具生成器：定点脉冲音频 + 短视频 + 示例表/配置。

质检或开发者可以用一条命令生成一个自带「已知答案」的小工作区：

    python3 run.py make-fixtures --dir ./demo_workspace

生成的视频音轨是 48kHz PCM，脉冲精确落在指定样本上，因此测试可以
逐样本核对源段裁切、提示音落点、相邻泄漏与多声道下混。
"""

from __future__ import annotations

import csv
import json
import math
import shutil
import subprocess
from array import array
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional, Sequence

from . import audio
from .errors import ToolMissingError
from .timeutil import to_samples


@dataclass
class MarkerEvent:
    """一个定点脉冲标记。

    ``channel`` 为声道索引（0 起），或 ``"all"`` 表示所有声道。
    脉冲从 ``at_sec`` 对应的精确样本开始，持续 ``dur_sec``。
    """

    at_sec: float
    freq: float
    dur_sec: float = 0.04
    channel: object = 0
    amp: float = 0.8
    fade_sec: float = 0.002


def synthesize_marker_audio(
    duration_sec: float,
    sample_rate: int,
    channels: int,
    events: Sequence[MarkerEvent],
) -> array:
    """生成交错 s16 脉冲轨；返回的 array 就是封装前的完整源音频。"""
    n_frames = to_samples(duration_sec, sample_rate)
    samples = array("h", [0]) * (n_frames * channels)
    for ev in events:
        start = to_samples(ev.at_sec, sample_rate)
        n = to_samples(ev.dur_sec, sample_rate)
        fade_n = min(to_samples(ev.fade_sec, sample_rate), n // 2) if ev.fade_sec > 0 else 0
        chans = range(channels) if ev.channel == "all" else [int(ev.channel)]
        for i in range(n):
            frame = start + i
            if frame >= n_frames:
                break
            env = 1.0
            if fade_n > 0:
                if i < fade_n:
                    env = math.sin(0.5 * math.pi * i / fade_n)
                elif i >= n - fade_n:
                    env = math.sin(0.5 * math.pi * (n - i) / fade_n)
            value = int(ev.amp * 32767 * env * math.sin(2 * math.pi * ev.freq * i / sample_rate))
            for c in chans:
                pos = frame * channels + c
                mixed = int(samples[pos]) + value
                if mixed > 32767:
                    mixed = 32767
                elif mixed < -32768:
                    mixed = -32768
                samples[pos] = mixed
    return samples


def make_video_fixture(
    out_dir: str | Path,
    *,
    duration_sec: float = 16.0,
    sample_rate: int = 48000,
    channels: int = 2,
    events: Sequence[MarkerEvent] = (),
    video_name: str = "source_video.mkv",
    ffmpeg_bin: Optional[str] = None,
) -> tuple[Path, Path, array]:
    """生成脉冲 WAV 并用 ffmpeg 配上短视频画面封装成 MKV(PCM 音轨)。

    返回 ``(视频路径, WAV 路径, 完整源音频样本)``。
    """
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    ff = ffmpeg_bin or shutil.which("ffmpeg")
    if not ff:
        raise ToolMissingError("找不到 ffmpeg，无法生成视频夹具")

    samples = synthesize_marker_audio(duration_sec, sample_rate, channels, events)
    wav_path = out_dir / (Path(video_name).stem + "_markers.wav")
    audio.write_wav(wav_path, sample_rate, channels, samples)

    video_path = out_dir / video_name
    cmd = [
        ff, "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi",
        "-i", f"testsrc2=size=320x240:rate=30:duration={duration_sec:g}",
        "-i", str(wav_path),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
        "-pix_fmt", "yuv420p",
        "-c:a", "copy",
        "-shortest",
        str(video_path),
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise ToolMissingError(
            f"ffmpeg 生成夹具视频失败: {proc.stderr.decode('utf-8', 'replace')[-800:]}"
        )
    return video_path, wav_path, samples


def write_table_csv(path: str | Path, rows: Sequence[dict]) -> Path:
    """按工具支持的英文表头写区间表。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    columns = ["id", "name", "start", "end", "pad_before", "pad_after", "cue", "cue_at", "cues", "enabled"]
    with path.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=columns, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow(row)
    return path


def write_config_json(path: str | Path, config: dict) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def make_cue_clip_wav(path: str | Path, sample_rate: int = 48000, channels: int = 2) -> Path:
    """生成一个自定义提示音文件示例：三声 1250Hz 定点短脉冲。"""
    events = [
        MarkerEvent(at_sec=0.0, freq=1250.0, dur_sec=0.07, channel="all", amp=0.9),
        MarkerEvent(at_sec=0.16, freq=1250.0, dur_sec=0.07, channel="all", amp=0.9),
        MarkerEvent(at_sec=0.32, freq=1250.0, dur_sec=0.07, channel="all", amp=0.9),
    ]
    samples = synthesize_marker_audio(0.5, sample_rate, channels, events)
    audio.write_wav(path, sample_rate, channels, samples)
    return Path(path)


@dataclass
class FixtureBundle:
    dir: Path
    video: Path
    table: Path
    config: Path
    cue_clip: Optional[Path]
    duration_sec: float
    sample_rate: int
    channels: int
    source_samples: array
    events: list[MarkerEvent] = field(default_factory=list)
    rows: list[dict] = field(default_factory=list)


def generate_workspace(
    dir: str | Path,
    *,
    duration_sec: float = 16.0,
    ffmpeg_bin: Optional[str] = None,
) -> FixtureBundle:
    """生成完整演示工作区：视频（含已知标记脉冲）+ 区间表 + 自定义提示音 + 配置。

    表中刻意覆盖：片头越界（pad）、普通条、两条相邻（冲突消解）、
    片尾越界（pad）、自定义 WAV 提示音。
    """
    out = Path(dir)
    out.mkdir(parents=True, exist_ok=True)
    sr = 48000
    ch = 2

    rows = [
        {"id": "F01", "name": "片头热身", "start": "1.0", "end": "2.2",
         "pad_before": "1.5", "pad_after": "1.0", "cue": "beep", "cue_at": "start"},
        {"id": "F02", "name": "基础节奏", "start": "4.5", "end": "6.0",
         "pad_before": "0.8", "pad_after": "1.0", "cue": "tone:880:0.2", "cue_at": "start"},
        {"id": "F03", "name": "相邻练习A", "start": "8.0", "end": "8.8",
         "pad_before": "0.9", "pad_after": "1.2", "cue": "double", "cue_at": "start"},
        {"id": "F04", "name": "相邻练习B", "start": "9.3", "end": "10.2",
         "pad_before": "0.9", "pad_after": "1.0", "cue": "beep", "cue_at": "start"},
        {"id": "F06", "name": "自定义提示音", "start": "12.0", "end": "13.0",
         "pad_before": "0.5", "pad_after": "0.6", "cue": "cue_clip.wav", "cue_at": "start"},
        {"id": "F05", "name": "片尾收尾", "start": "14.2", "end": "15.4",
         "pad_before": "0.6", "pad_after": "1.2", "cue": "high", "cue_at": "end"},
    ]

    # 与每行起点对齐的「原片标记脉冲」，频率互不相同，便于核对源段归属
    events = [
        MarkerEvent(0.10, 2000.0, 0.03, "all", 0.6),          # 片头边界标记
        MarkerEvent(1.00, 620.0, 0.05, 0),                     # F01 起点（左声道）
        MarkerEvent(4.50, 800.0, 0.05, 0),                     # F02
        MarkerEvent(8.00, 1000.0, 0.05, 0),                    # F03
        MarkerEvent(9.30, 1500.0, 0.05, 1),                    # F04（右声道）
        MarkerEvent(12.00, 1100.0, 0.05, 0),                    # F06
        MarkerEvent(14.20, 1200.0, 0.05, 1),                    # F05
        MarkerEvent(15.90, 2100.0, 0.03, "all", 0.6),          # 片尾边界标记
    ]

    video, _wav, samples = make_video_fixture(
        out, duration_sec=duration_sec, sample_rate=sr, channels=ch,
        events=events, video_name="source_video.mkv", ffmpeg_bin=ffmpeg_bin,
    )
    table = write_table_csv(out / "intervals.csv", rows)
    cue_clip = make_cue_clip_wav(out / "cue_clip.wav", sr, ch)
    config = {
        "video": "source_video.mkv",
        "table": "intervals.csv",
        "out_dir": "out",
        "sample_rate": sr,
        "channels": 2,
        "default_pad_before": 1.0,
        "default_pad_after": 1.5,
        "edge_policy": "pad",
        "adjacency_policy": "trim",
        "adjacency_gap": 0.0,
        "cue_overlap": "mix",
        "cue": {"preset": "beep", "freq": 880.0, "duration": 0.2, "gain": 0.85, "fade_ms": 6.0},
    }
    cfg_path = write_config_json(out / "cuepack.json", config)
    return FixtureBundle(
        dir=out, video=video, table=table, config=cfg_path, cue_clip=cue_clip,
        duration_sec=duration_sec, sample_rate=sr, channels=ch,
        source_samples=samples, events=events, rows=rows,
    )
