"""本机 ffmpeg / ffprobe 的薄封装。

* 工具路径优先取环境变量 ``AUDIO_DELIVERY_FFMPEG`` /
  ``AUDIO_DELIVERY_FFPROBE``, 否则在 PATH 上查找。
* 所有调用都用参数数组(不经 shell), 失败时把 stderr 尾部放进异常。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .errors import ProbeError

FFMPEG_BIN = os.environ.get("AUDIO_DELIVERY_FFMPEG") or shutil.which("ffmpeg") or "ffmpeg"
FFPROBE_BIN = os.environ.get("AUDIO_DELIVERY_FFPROBE") or shutil.which("ffprobe") or "ffprobe"


@dataclass
class StreamInfo:
    index: int
    codec_type: str
    codec_name: str | None
    tags: dict[str, str]
    disposition: dict[str, int]
    duration: float | None
    start_time: float | None
    # 音频专用
    sample_rate: int | None = None
    channels: int | None = None
    # 视频专用
    width: int | None = None
    height: int | None = None
    r_frame_rate: str | None = None
    avg_frame_rate: str | None = None
    nb_frames: int | None = None

    def tag(self, *names: str) -> str | None:
        """大小写不敏感地取标签值(MP4 的 title 常被 ffprobe 显示为 name)。"""
        lowered = {k.lower(): v for k, v in self.tags.items()}
        for n in names:
            if n.lower() in lowered and lowered[n.lower()] not in (None, ""):
                return str(lowered[n.lower()])
        return None

    @property
    def language_raw(self) -> str | None:
        return self.tag("language", "lang")

    @property
    def is_default_disposition(self) -> bool:
        return int(self.disposition.get("default", 0) or 0) == 1


@dataclass
class MediaInfo:
    path: Path
    format_duration: float | None
    streams: list[StreamInfo] = field(default_factory=list)

    @property
    def video_streams(self) -> list[StreamInfo]:
        return [s for s in self.streams if s.codec_type == "video"]

    @property
    def audio_streams(self) -> list[StreamInfo]:
        return [s for s in self.streams if s.codec_type == "audio"]

    @property
    def primary_video(self) -> StreamInfo | None:
        return self.video_streams[0] if self.video_streams else None

    def audio_by_ordinal(self, ordinal: int) -> StreamInfo:
        return self.audio_streams[ordinal]


def _to_float(v: Any) -> float | None:
    if v is None:
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _to_int(v: Any) -> int | None:
    if v is None:
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        try:
            return int(float(v))
        except (TypeError, ValueError):
            return None


def probe(path: str | Path, *, timeout: float = 120.0) -> MediaInfo:
    """用 ffprobe 读取容器/流信息(JSON)。"""
    cmd = [
        FFPROBE_BIN, "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except FileNotFoundError as exc:
        raise ProbeError(
            f"找不到 ffprobe({FFPROBE_BIN}); 请安装 ffmpeg 或设置 AUDIO_DELIVERY_FFPROBE"
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise ProbeError(f"ffprobe 超时: {path}") from exc
    if proc.returncode != 0:
        raise ProbeError(
            f"ffprobe 探测失败: {path}\n命令: {' '.join(cmd)}\nstderr: {proc.stderr[-1500:]}"
        )
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise ProbeError(f"ffprobe 输出不是合法 JSON: {path}: {exc}") from exc

    info = MediaInfo(path=Path(path), format_duration=_to_float(data.get("format", {}).get("duration")))
    for raw in data.get("streams", []):
        if not isinstance(raw, dict):
            continue
        tags = {str(k): str(v) for k, v in (raw.get("tags") or {}).items()}
        disp_raw = raw.get("disposition") or {}
        disposition = {str(k): int(v or 0) for k, v in disp_raw.items() if isinstance(v, (int, float))}
        info.streams.append(StreamInfo(
            index=int(raw.get("index", -1)),
            codec_type=str(raw.get("codec_type", "unknown")),
            codec_name=raw.get("codec_name"),
            tags=tags,
            disposition=disposition,
            duration=_to_float(raw.get("duration")),
            start_time=_to_float(raw.get("start_time")),
            sample_rate=_to_int(raw.get("sample_rate")),
            channels=_to_int(raw.get("channels")),
            width=_to_int(raw.get("width")),
            height=_to_int(raw.get("height")),
            r_frame_rate=raw.get("r_frame_rate"),
            avg_frame_rate=raw.get("avg_frame_rate"),
            nb_frames=_to_int(raw.get("nb_frames")),
        ))
    return info


def run_ffmpeg(args: list[str], *, desc: str, timeout: float = 3600.0,
               log_path: str | Path | None = None) -> str:
    """运行 ffmpeg; 成功返回 stderr 文本(ffmpeg 进度走 stderr)。

    失败时抛出 :class:`ProbeError`, 附带命令与 stderr 尾部; 若给了
    ``log_path`` 则把完整 stderr 落盘便于排障。
    """
    cmd = [FFMPEG_BIN, "-hide_banner", *args]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except FileNotFoundError as exc:
        raise ProbeError(
            f"找不到 ffmpeg({FFMPEG_BIN}); 请安装 ffmpeg 或设置 AUDIO_DELIVERY_FFMPEG"
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise ProbeError(f"ffmpeg 超时({timeout}s): {desc}") from exc

    if log_path is not None:
        try:
            Path(log_path).write_text(
                f"$ {' '.join(cmd)}\n\n--- stderr ---\n{proc.stderr}\n", encoding="utf-8"
            )
        except OSError:
            pass

    if proc.returncode != 0:
        tail = (proc.stderr or "")[-2500:]
        raise ProbeError(
            f"ffmpeg 执行失败: {desc}\n命令: {' '.join(cmd)}\n退出码: {proc.returncode}\nstderr 尾部:\n{tail}"
        )
    return proc.stderr or ""


def decode_mono_wav(src: str | Path, dst_wav: str | Path, *,
                    sample_rate: int = 48000, timeout: float = 600.0,
                    audio_stream: int | None = None) -> Path:
    """把音/视频中的音频解码为单声道 s16 WAV, 供标识音检测。

    ``audio_stream`` 为输出音频流序号(0 基, 对应清单轨序); 不给则由 ffmpeg
    自行选择(单音轨文件适用)。
    """
    dst = Path(dst_wav)
    dst.parent.mkdir(parents=True, exist_ok=True)
    args = ["-v", "error", "-i", str(src)]
    if audio_stream is not None:
        args += ["-map", f"0:a:{audio_stream}"]
    args += ["-ac", "1", "-ar", str(sample_rate), "-c:a", "pcm_s16le", "-y", str(dst)]
    run_ffmpeg(args, desc=f"解码分析音轨 {src} -> {dst}", timeout=timeout)
    return dst
