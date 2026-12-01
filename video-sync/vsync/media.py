"""ffmpeg / ffprobe wrappers: probing, exact frame extraction, raw piping."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Optional

FFMPEG = os.environ.get("VSYNC_FFMPEG") or shutil.which("ffmpeg") or "ffmpeg"
FFPROBE = os.environ.get("VSYNC_FFPROBE") or shutil.which("ffprobe") or "ffprobe"


class MediaError(RuntimeError):
    pass


def _run(cmd: list[str], *, input_bytes: Optional[bytes] = None,
         capture: bool = True, timeout: Optional[float] = None) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            cmd,
            input=input_bytes,
            capture_output=capture,
            text=False,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as exc:
        raise MediaError(f"找不到可执行文件 {cmd[0]}；请安装 ffmpeg 并放入 PATH") from exc
    except subprocess.TimeoutExpired as exc:
        raise MediaError(f"命令超时: {' '.join(cmd[:3])}…") from exc


def check_tools() -> None:
    for tool, args in ((FFPROBE, ["-version"]), (FFMPEG, ["-version"])):
        r = _run([tool, *args], timeout=30)
        if r.returncode != 0:
            raise MediaError(f"{tool} 无法运行")


def ffprobe_json(path: str | Path) -> dict:
    r = _run([
        FFPROBE, "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", str(path),
    ], timeout=120)
    if r.returncode != 0:
        raise MediaError(
            f"ffprobe 读取失败 {path}: {r.stderr.decode('utf-8', 'replace')[:500]}"
        )
    try:
        return json.loads(r.stdout.decode("utf-8", "replace"))
    except json.JSONDecodeError as exc:
        raise MediaError(f"ffprobe 输出无法解析: {path}") from exc


def parse_rate_value(value: Optional[str]) -> Optional[Fraction]:
    if not value or value in ("0/0", "N/A"):
        return None
    try:
        if "/" in value:
            num, den = value.split("/", 1)
            den_i = int(den)
            if den_i == 0:
                return None
            return Fraction(int(num), den_i)
        return Fraction(value)
    except (ValueError, ZeroDivisionError):
        return None


@dataclass
class AudioInfo:
    index: int
    codec: str
    sample_rate: int
    channels: int
    duration: Optional[Fraction] = None


@dataclass
class MediaInfo:
    path: Path
    video_index: int = 0
    width: int = 0
    height: int = 0
    codec: str = ""
    frame_rate: Optional[Fraction] = None      # r_frame_rate (base cadence)
    avg_frame_rate: Optional[Fraction] = None
    start_time: Fraction = Fraction(0)
    duration: Optional[Fraction] = None
    nb_frames: Optional[int] = None
    has_audio: bool = False
    audio: list[AudioInfo] = field(default_factory=list)
    format_duration: Optional[Fraction] = None

    @property
    def fps(self) -> Fraction:
        """Best known constant frame cadence."""
        for cand in (self.frame_rate, self.avg_frame_rate):
            if cand and cand > 0:
                return cand
        raise MediaError(f"{self.path} 没有可用的视频帧率")

    @property
    def frame_count(self) -> Optional[int]:
        if self.nb_frames is not None:
            return self.nb_frames
        return None

    @property
    def duration_seconds(self) -> Fraction:
        if self.duration is not None:
            return self.duration
        if self.nb_frames is not None and self.frame_rate:
            return Fraction(self.nb_frames) / self.frame_rate
        if self.format_duration is not None:
            return self.format_duration
        raise MediaError(f"{self.path} 时长未知")


def probe_media(path: str | Path) -> MediaInfo:
    path = Path(path)
    if not path.exists():
        raise MediaError(f"视频文件不存在: {path}")
    data = ffprobe_json(path)
    info = MediaInfo(path=path)
    fmt = data.get("format", {})
    if fmt.get("duration"):
        try:
            info.format_duration = Fraction(float(fmt["duration"])).limit_denominator(1_000_000)
        except (ValueError, TypeError):
            pass
    for stream in data.get("streams", []):
        ctype = stream.get("codec_type")
        if ctype == "video" and info.width == 0:
            info.video_index = stream.get("index", 0)
            info.codec = stream.get("codec_name", "")
            info.width = int(stream.get("width") or 0)
            info.height = int(stream.get("height") or 0)
            info.frame_rate = parse_rate_value(stream.get("r_frame_rate"))
            info.avg_frame_rate = parse_rate_value(stream.get("avg_frame_rate"))
            if stream.get("start_time") not in (None, "N/A"):
                try:
                    info.start_time = Fraction(float(stream["start_time"])).limit_denominator(1_000_000)
                except (ValueError, TypeError):
                    pass
            if stream.get("duration"):
                try:
                    info.duration = Fraction(float(stream["duration"])).limit_denominator(1_000_000)
                except (ValueError, TypeError):
                    pass
            nb = stream.get("nb_frames")
            if nb and str(nb).isdigit():
                info.nb_frames = int(nb)
        elif ctype == "audio":
            info.has_audio = True
            dur = None
            if stream.get("duration"):
                try:
                    dur = Fraction(float(stream["duration"])).limit_denominator(1_000_000)
                except (ValueError, TypeError):
                    pass
            info.audio.append(AudioInfo(
                index=stream.get("index", 0),
                codec=stream.get("codec_name", ""),
                sample_rate=int(stream.get("sample_rate") or 0),
                channels=int(stream.get("channels") or 0),
                duration=dur,
            ))
    if info.width == 0:
        raise MediaError(f"{path} 中没有视频流")
    return info


def _scale_pad_filter(tile_w: Optional[int], tile_h: Optional[int]) -> str:
    if not tile_w or not tile_h:
        return "format=rgb24"
    return (
        f"scale={tile_w}:{tile_h}:force_original_aspect_ratio=decrease:flags=fast_bilinear,"
        f"pad={tile_w}:{tile_h}:(ow-iw)/2:(oh-ih)/2:color=black,format=rgb24"
    )


def extract_frame_rgb(
    path: str | Path,
    frame_index: int,
    tile_w: Optional[int] = None,
    tile_h: Optional[int] = None,
) -> bytes:
    """Extract one decoded frame by its *actual decode order index* (0-based).

    The index is derived from real PTS/fps mapping by the timeline layer —
    never from a program timecode's nominal frame field.
    """
    vf = f"select=eq(n\\,{int(frame_index)}),{_scale_pad_filter(tile_w, tile_h)}"
    cmd = [
        FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(path),
        "-map", "0:v:0", "-an",
        "-vf", vf,
        "-frames:v", "1",
        "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ]
    r = _run(cmd, timeout=300)
    if r.returncode != 0 or not r.stdout:
        raise MediaError(
            f"抽取第 {frame_index} 帧失败 {path}: "
            f"{r.stderr.decode('utf-8', 'replace')[:400]}"
        )
    return r.stdout


def extract_frames_rgb_range(
    path: str | Path,
    lo: int,
    hi: int,
    tile_w: int,
    tile_h: int,
) -> list[bytes]:
    """Extract decoded frames ``[lo, hi]`` inclusive, scaled/padded to tile.

    Uses passthrough frame timing so the ``select`` window is emitted exactly
    (default CFR sync would duplicate leading frames to fill the PTS gap
    before the first selected frame, which would break index mapping).
    """
    if hi < lo:
        return []
    count = hi - lo + 1
    frame_size = tile_w * tile_h * 3
    vf = f"select=between(n\\,{int(lo)}\\,{int(hi)}),{_scale_pad_filter(tile_w, tile_h)}"
    cmd = [
        FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(path),
        "-map", "0:v:0", "-an",
        "-vf", vf,
        "-fps_mode", "passthrough",
        "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ]
    r = _run(cmd, timeout=600)
    if r.returncode != 0:
        raise MediaError(
            f"批量抽帧失败 {path} [{lo},{hi}]: "
            f"{r.stderr.decode('utf-8', 'replace')[:400]}"
        )
    data = r.stdout
    n_frames = len(data) // frame_size
    if n_frames != count:
        raise MediaError(
            f"抽帧数量不符 {path} [{lo},{hi}]：期望 {count} 帧，实际解析到 {n_frames} 帧"
        )
    frames = [data[i * frame_size:(i + 1) * frame_size] for i in range(count)]
    return frames


def extract_frame_png(path: str | Path, frame_index: int, out_png: str | Path) -> Path:
    out_png = Path(out_png)
    out_png.parent.mkdir(parents=True, exist_ok=True)
    vf = f"select=eq(n\\,{int(frame_index)})"
    cmd = [
        FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(path),
        "-map", "0:v:0", "-an",
        "-vf", vf,
        "-frames:v", "1",
        "-compression_level", "2",
        str(out_png),
    ]
    r = _run(cmd, timeout=300)
    if r.returncode != 0 or not out_png.exists():
        raise MediaError(
            f"导出 PNG 失败 {path} 帧 {frame_index}: "
            f"{r.stderr.decode('utf-8', 'replace')[:400]}"
        )
    return out_png


def extract_audio_s16le(
    path: str | Path,
    sample_rate: int = 48000,
    channels: int = 2,
) -> bytes:
    """Decode the first audio stream to interleaved signed-16-bit PCM."""
    cmd = [
        FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(path),
        "-map", "0:a:0?",
        "-ac", str(channels), "-ar", str(sample_rate),
        "-f", "s16le", "-",
    ]
    r = _run(cmd, timeout=600)
    if r.returncode != 0:
        raise MediaError(
            f"解码音频失败 {path}: {r.stderr.decode('utf-8', 'replace')[:400]}"
        )
    return r.stdout or b""


def encode_raw_video(
    raw_frames: bytes | None,
    width: int,
    height: int,
    fps: Fraction,
    out_path: str | Path,
    audio_wav: Optional[str | Path] = None,
    crf: int = 22,
    preset: str = "veryfast",
    extra_args: Optional[list[str]] = None,
) -> subprocess.Popen:
    """Start an ffmpeg process encoding RGB24 raw frames piped on stdin.

    The caller writes frame bytes to ``proc.stdin`` and calls ``wait``.
    If ``audio_wav`` is given it is added as the second input.
    """
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    rate_arg = f"{fps.numerator}/{fps.denominator}" if fps.denominator != 1 else str(fps.numerator)
    cmd = [
        FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}", "-framerate", rate_arg,
        "-i", "-",
    ]
    if audio_wav is not None:
        cmd += ["-i", str(audio_wav)]
    cmd += [
        "-map", "0:v:0",
    ]
    if audio_wav is not None:
        cmd += ["-map", "1:a:0?", "-c:a", "aac", "-b:a", "128k"]
    cmd += [
        "-c:v", "libx264", "-preset", preset, "-crf", str(crf),
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    ]
    if extra_args:
        cmd += extra_args
    cmd.append(str(out_path))
    return subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE)
