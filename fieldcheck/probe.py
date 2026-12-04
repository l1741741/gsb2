"""ffprobe 封装：只读取容器/码流元数据，不做任何场序判定。

ffprobe 报告的 field_order（tt/bb/progressive 等）只是码流标记，
本工具仅把它作为“片头标签/标记”记录在案，绝不参与区间结论。
"""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import asdict, dataclass
from fractions import Fraction
from typing import Any


class ProbeError(RuntimeError):
    pass


def find_ffmpeg() -> str:
    exe = shutil.which("ffmpeg")
    if not exe:
        raise ProbeError("未在 PATH 中找到 ffmpeg，请先安装 ffmpeg 并确保 ffmpeg/ffprobe 可用")
    return exe


def find_ffprobe() -> str:
    exe = shutil.which("ffprobe")
    if not exe:
        raise ProbeError("未在 PATH 中找到 ffprobe，请先安装 ffmpeg（含 ffprobe）")
    return exe


@dataclass
class VideoInfo:
    path: str
    width: int
    height: int
    fps: float                 # r_frame_rate 换算的标称帧率（固定帧率素材以此为准）
    rate_num: int
    rate_den: int
    avg_fps: float
    duration: float | None      # 容器时长（秒）
    nb_frames: int | None       # 码流声明帧数（可能缺失）
    codec: str | None
    pix_fmt: str | None
    field_order_hint: str | None
    has_audio: bool
    ffmpeg_version: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @property
    def frame_count_estimate(self) -> int | None:
        if self.nb_frames is not None:
            return self.nb_frames
        if self.duration is not None and self.fps > 0:
            return int(round(self.duration * self.fps))
        return None


def _parse_rate(text: str | None) -> tuple[int, int, float]:
    if not text or text in ("0/0", "N/A"):
        return 0, 1, 0.0
    try:
        f = Fraction(text)
        if f.denominator == 0 or f.numerator == 0:
            return 0, 1, 0.0
        return f.numerator, f.denominator, float(f)
    except (ValueError, ZeroDivisionError):
        return 0, 1, 0.0


def ffmpeg_version() -> str | None:
    try:
        out = subprocess.run(
            [find_ffmpeg(), "-version"], capture_output=True, text=True, check=False
        ).stdout
        return out.splitlines()[0] if out else None
    except OSError:
        return None


def probe_video(path: str) -> VideoInfo:
    """用 ffprobe 读取首个视频流的固定帧率等信息。"""
    ffprobe = find_ffprobe()
    cmd = [
        ffprobe, "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", path,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise ProbeError(f"ffprobe 无法读取文件 {path}:\n{proc.stderr.strip()[-2000:]}")
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise ProbeError(f"ffprobe 输出无法解析: {exc}") from exc

    streams = data.get("streams", [])
    vstreams = [s for s in streams if s.get("codec_type") == "video"]
    if not vstreams:
        raise ProbeError(f"文件中没有视频流: {path}")
    vs = vstreams[0]

    num, den, fps = _parse_rate(vs.get("r_frame_rate"))
    _, _, avg_fps = _parse_rate(vs.get("avg_frame_rate"))

    duration: float | None = None
    fmt = data.get("format", {})
    for raw in (vs.get("duration"), fmt.get("duration")):
        if raw:
            try:
                duration = float(raw)
                break
            except (TypeError, ValueError):
                continue

    nb_frames: int | None = None
    raw_nb = vs.get("nb_frames")
    if raw_nb and str(raw_nb) != "N/A":
        try:
            nb_frames = int(raw_nb)
        except ValueError:
            nb_frames = None

    width = int(vs["width"])
    height = int(vs["height"])
    if width <= 0 or height <= 0:
        raise ProbeError(f"视频分辨率异常: {width}x{height}")

    return VideoInfo(
        path=path,
        width=width,
        height=height,
        fps=fps,
        rate_num=num,
        rate_den=den,
        avg_fps=avg_fps,
        duration=duration,
        nb_frames=nb_frames,
        codec=vs.get("codec_name"),
        pix_fmt=vs.get("pix_fmt"),
        field_order_hint=vs.get("field_order"),
        has_audio=any(s.get("codec_type") == "audio" for s in streams),
        ffmpeg_version=ffmpeg_version(),
    )


def constant_rate_warning(info: VideoInfo) -> str | None:
    """固定帧率是本工具的前提；标称帧率与平均帧率偏差大时给出警告。"""
    if info.fps <= 0:
        return "无法从 r_frame_rate 解析标称帧率，帧号映射可能不可靠"
    if info.avg_fps > 0:
        drift = abs(info.avg_fps - info.fps) / info.fps
        if drift > 0.01:
            return (
                f"标称帧率 {info.fps:.6f} 与平均帧率 {info.avg_fps:.6f} 偏差 "
                f"{drift*100:.2f}%，可能是变帧率素材；本工具按固定帧率做帧号映射，"
                "结论请谨慎核对"
            )
    return None
