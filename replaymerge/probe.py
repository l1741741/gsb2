"""用本机 ffprobe 读取素材元数据 (时长、固定帧率、是否有音轨、采样率等)。"""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Any, Optional

from .timeutil import Time


class ProbeError(RuntimeError):
    """ffprobe 本身不可用或无法执行。"""


@dataclass
class StreamInfo:
    index: int
    codec_type: str
    codec_name: str
    duration: Optional[Time] = None
    width: Optional[int] = None
    height: Optional[int] = None
    pix_fmt: Optional[str] = None
    r_frame_rate: Optional[Time] = None
    avg_frame_rate: Optional[Time] = None
    nb_frames: Optional[int] = None
    sample_rate: Optional[int] = None
    channels: Optional[int] = None
    channel_layout: Optional[str] = None


@dataclass
class MediaInfo:
    path: Path
    exists: bool
    openable: bool
    error: Optional[str] = None
    duration: Optional[Time] = None
    format_name: Optional[str] = None
    format_duration: Optional[Time] = None
    video: Optional[StreamInfo] = None
    audio: Optional[StreamInfo] = None
    streams: list[StreamInfo] = field(default_factory=list)

    @property
    def has_audio(self) -> bool:
        return self.audio is not None and self.audio.codec_type == "audio"

    def report(self) -> dict[str, Any]:
        def t(v: Optional[Time]) -> Optional[str]:
            return str(v) if v is not None else None

        return {
            "path": str(self.path),
            "exists": self.exists,
            "openable": self.openable,
            "error": self.error,
            "duration_seconds": t(self.duration),
            "format": self.format_name,
            "video": None if self.video is None else {
                "codec": self.video.codec_name,
                "width": self.video.width,
                "height": self.video.height,
                "pix_fmt": self.video.pix_fmt,
                "r_frame_rate": t(self.video.r_frame_rate),
                "avg_frame_rate": t(self.video.avg_frame_rate),
                "nb_frames": self.video.nb_frames,
                "duration_seconds": t(self.video.duration),
            },
            "audio": None if self.audio is None else {
                "codec": self.audio.codec_name,
                "sample_rate": self.audio.sample_rate,
                "channels": self.audio.channels,
                "channel_layout": self.audio.channel_layout,
                "duration_seconds": t(self.audio.duration),
            },
        }


def _parse_rate(value: Optional[str]) -> Optional[Time]:
    if not value or value in ("0/0", "N/A"):
        return None
    try:
        return Fraction(value)
    except (ValueError, ZeroDivisionError):
        return None


def _parse_duration(value: Optional[str]) -> Optional[Time]:
    if value is None or value in ("N/A", ""):
        return None
    try:
        return Fraction(value)
    except ValueError:
        try:
            return Fraction(float(value))
        except (TypeError, ValueError):
            return None


def find_tool(name: str) -> str:
    found = shutil.which(name)
    if not found:
        raise ProbeError(
            f"找不到 {name}; 请先安装 ffmpeg (含 ffprobe) 并加入 PATH, "
            f"或通过 --{name.replace('ffprobe', 'ffprobe')} 指定路径")
    return found


def probe_media(path: str | Path, ffprobe_bin: str = "ffprobe", *, timeout: int = 60) -> MediaInfo:
    p = Path(path)
    info = MediaInfo(path=p, exists=p.exists(), openable=False)
    if not p.exists():
        info.error = "文件不存在"
        return info

    try:
        proc = subprocess.run(
            [ffprobe_bin, "-v", "error", "-print_format", "json",
             "-show_format", "-show_streams", str(p)],
            capture_output=True, text=True, timeout=timeout,
        )
    except FileNotFoundError as exc:
        raise ProbeError(f"无法执行 ffprobe ({ffprobe_bin}): {exc}") from exc
    except subprocess.TimeoutExpired:
        info.error = f"ffprobe 超时 ({timeout}s)"
        return info

    if proc.returncode != 0:
        detail = (proc.stderr or "").strip().splitlines()
        info.error = "ffprobe 无法读取: " + (detail[-1] if detail else f"退出码 {proc.returncode}")
        return info

    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        info.error = f"ffprobe 输出无法解析: {exc}"
        return info

    fmt = data.get("format") or {}
    info.format_name = fmt.get("format_name")
    info.format_duration = _parse_duration(fmt.get("duration"))

    for raw_stream in data.get("streams", []):
        st = StreamInfo(
            index=int(raw_stream.get("index", -1)),
            codec_type=str(raw_stream.get("codec_type", "")),
            codec_name=str(raw_stream.get("codec_name", "unknown")),
            duration=_parse_duration(raw_stream.get("duration")),
            width=raw_stream.get("width"),
            height=raw_stream.get("height"),
            pix_fmt=raw_stream.get("pix_fmt"),
            r_frame_rate=_parse_rate(raw_stream.get("r_frame_rate")),
            avg_frame_rate=_parse_rate(raw_stream.get("avg_frame_rate")),
            sample_rate=int(raw_stream["sample_rate"]) if raw_stream.get("sample_rate") else None,
            channels=int(raw_stream["channels"]) if raw_stream.get("channels") else None,
            channel_layout=raw_stream.get("channel_layout"),
        )
        nb = raw_stream.get("nb_frames")
        if nb not in (None, "N/A"):
            try:
                st.nb_frames = int(nb)
            except (TypeError, ValueError):
                st.nb_frames = None
        info.streams.append(st)
        if st.codec_type == "video" and info.video is None:
            info.video = st
        elif st.codec_type == "audio" and info.audio is None:
            info.audio = st

    info.duration = info.format_duration
    if info.duration is None and info.video is not None:
        info.duration = info.video.duration
    if info.duration is None and info.audio is not None:
        info.duration = info.audio.duration

    if info.video is None and info.audio is None:
        info.error = "未发现视频或音频流"
        return info

    info.openable = True
    return info


def count_video_frames(path: str | Path, ffprobe_bin: str = "ffprobe", *, timeout: int = 300) -> Optional[int]:
    """解码并统计视频帧数 (``-count_frames``), 用于成片的硬性核对。"""
    try:
        proc = subprocess.run(
            [ffprobe_bin, "-v", "error", "-count_frames", "-select_streams", "v:0",
             "-show_entries", "stream=nb_read_frames", "-of", "json", str(path)],
            capture_output=True, text=True, timeout=timeout,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    try:
        data = json.loads(proc.stdout)
        return int(data["streams"][0]["nb_read_frames"])
    except (KeyError, IndexError, TypeError, ValueError, json.JSONDecodeError):
        return None
