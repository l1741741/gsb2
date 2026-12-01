"""调用本机 ffprobe/ffmpeg 读取真实画面时间。

核心原则：章节落点只信 ffprobe 读出的每一帧呈现时间（PTS），
绝不按 ``avg_frame_rate`` 或 ``r_frame_rate`` 假设恒定帧间隔。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .errors import ChapterToolError


def find_binary(name: str) -> str:
    """查找 ffmpeg/ffprobe：CLI 参数 > 环境变量 > PATH。"""
    env_key = "CHAPTERTOOL_" + name.upper()
    candidate = os.environ.get(env_key)
    if candidate:
        path = Path(candidate).expanduser()
        if path.exists():
            return str(path)
        found = shutil.which(candidate)
        if found:
            return found
    found = shutil.which(name)
    if found:
        return found
    raise ChapterToolError(
        f"未在 PATH 中找到 {name}。本工具依赖本机 ffmpeg（含 ffprobe），"
        f"可通过 --{name} 参数或环境变量 {env_key} 指定可执行文件路径。"
    )


def _run_json(cmd: list[str], *, timeout: int = 300) -> dict[str, Any]:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except FileNotFoundError as exc:
        raise ChapterToolError(f"无法执行 {cmd[0]}: {exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise ChapterToolError(f"命令超时: {' '.join(cmd)}") from exc
    if proc.returncode != 0:
        tail = (proc.stderr or "").strip().splitlines()[-12:]
        raise ChapterToolError(
            f"命令失败 ({proc.returncode}): {' '.join(cmd[:3])} ...\n" + "\n".join(tail)
        )
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise ChapterToolError(f"无法解析 {cmd[0]} 的 JSON 输出: {exc}") from exc


@dataclass
class FramePoint:
    index: int          # 按呈现时间排序后的 0 基帧序号（即报告里的“交付片帧号”）
    pts_raw: float      # 容器时钟下的帧呈现时间（秒，可能带非零起点）
    rel: float          # 相对第一可见帧的时间（秒，时间轴坐标）
    duration: float     # 该帧时长估计（秒；可能为 0/缺失）


@dataclass
class VideoProbe:
    path: str
    ffprobe: str
    codec_name: str
    width: int
    height: int
    r_frame_rate: str
    avg_frame_rate: str
    container_start: float
    format_duration: float | None
    base_pts: float                 # 第一可见帧的原始 PTS（非零起点检测）
    frames: list[FramePoint] = field(default_factory=list)
    last_frame_end_rel: float = 0.0  # 末帧结束的相对时间估计
    median_interval: float = 0.0    # 相邻帧间隔中位数（VFR 下仅用于兜底/容差）
    streams: list[dict[str, Any]] = field(default_factory=list)

    def frame_times(self, coordinate: str) -> list[float]:
        """返回与表时间同一坐标系的帧时间序列。coordinate: 'rel' | 'raw'。"""
        if coordinate == "raw":
            return [f.pts_raw for f in self.frames]
        return [f.rel for f in self.frames]

    def to_dict(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "codec_name": self.codec_name,
            "width": self.width,
            "height": self.height,
            "r_frame_rate": self.r_frame_rate,
            "avg_frame_rate": self.avg_frame_rate,
            "container_start": self.container_start,
            "format_duration": self.format_duration,
            "base_pts": self.base_pts,
            "frame_count": len(self.frames),
            "last_frame_end_rel": self.last_frame_end_rel,
            "median_interval_sec": self.median_interval,
            "frames": [
                {"index": f.index, "pts_raw": f.pts_raw, "time_rel": f.rel, "duration": f.duration}
                for f in self.frames
            ],
        }


def _parse_rate(text: str | None) -> float:
    if not text or "/" not in text:
        return 0.0
    try:
        num, den = text.split("/", 1)
        den_f = float(den)
        return float(num) / den_f if den_f else 0.0
    except (ValueError, ZeroDivisionError):
        return 0.0


def probe_video(path: str | Path, ffprobe_bin: str | None = None) -> VideoProbe:
    """探测视频流的全部帧呈现时间与流信息。"""
    video_path = str(path)
    ffprobe = ffprobe_bin or find_binary("ffprobe")
    data = _run_json([
        ffprobe, "-v", "error",
        "-print_format", "json",
        "-show_format", "-show_streams", "-show_frames",
        "-select_streams", "v:0",
        video_path,
    ])
    streams = data.get("streams", [])
    vstream = next((s for s in streams if s.get("codec_type") == "video"), None)
    if vstream is None:
        raise ChapterToolError(f"文件中没有视频流: {video_path}")

    raw_frames: list[tuple[float, float]] = []
    for fr in data.get("frames", []):
        pts_time = fr.get("pts_time")
        if pts_time is None:
            pts = fr.get("pts")
            tb = fr.get("time_base")
            if pts is None or not tb or "/" not in str(tb):
                continue
            num, den = str(tb).split("/")
            pts_time = float(pts) * float(num) / float(den)
        else:
            pts_time = float(pts_time)
        dur = 0.0
        if fr.get("duration_time") not in (None, "N/A", "0"):
            try:
                dur = float(fr["duration_time"])
            except (TypeError, ValueError):
                dur = 0.0
        raw_frames.append((pts_time, dur))

    if not raw_frames:
        raise ChapterToolError(
            f"ffprobe 未读出任何视频帧（可能不是可解码视频）: {video_path}"
        )

    # 按呈现时间排序（防御 B 帧/解码顺序与呈现顺序不一致），并去重同 PTS。
    raw_frames.sort(key=lambda x: x[0])
    deduped: list[tuple[float, float]] = []
    for pts, dur in raw_frames:
        if deduped and abs(pts - deduped[-1][0]) < 1e-9:
            # 同 PTS 保留带时长信息的一条
            if dur > deduped[-1][1]:
                deduped[-1] = (pts, dur)
            continue
        deduped.append((pts, dur))
    raw_frames = deduped

    base = raw_frames[0][0]
    frames: list[FramePoint] = []
    intervals: list[float] = []
    for i, (pts, dur) in enumerate(raw_frames):
        rel = pts - base
        frames.append(FramePoint(index=i, pts_raw=pts, rel=rel, duration=dur))
        if i > 0:
            intervals.append(rel - frames[i - 1].rel)

    intervals_pos = [d for d in intervals if d > 1e-9]
    median_interval = _median(intervals_pos) if intervals_pos else 0.0

    # 末帧时长：优先 ffprobe 给出的帧时长；否则用相邻间隔中位数；再退回速率倒数。
    last_dur = frames[-1].duration
    if last_dur <= 1e-9:
        last_dur = median_interval if median_interval > 0 else 0.0
    if last_dur <= 1e-9:
        rate = _parse_rate(vstream.get("avg_frame_rate")) or _parse_rate(vstream.get("r_frame_rate"))
        last_dur = 1.0 / rate if rate > 0 else 1.0 / 30.0

    container_start = 0.0
    fmt = data.get("format") or {}
    for candidate in (fmt.get("start_time"), vstream.get("start_time")):
        if candidate not in (None, "N/A"):
            try:
                container_start = float(candidate)
                break
            except (TypeError, ValueError):
                continue
    format_duration = None
    if fmt.get("duration") not in (None, "N/A"):
        try:
            format_duration = float(fmt["duration"])
        except (TypeError, ValueError):
            format_duration = None

    stream_summary = [
        {
            "index": s.get("index"),
            "codec_type": s.get("codec_type"),
            "codec_name": s.get("codec_name"),
            "codec_tag_string": s.get("codec_tag_string"),
            "width": s.get("width"),
            "height": s.get("height"),
            "pix_fmt": s.get("pix_fmt"),
            "sample_rate": s.get("sample_rate"),
            "channels": s.get("channels"),
            "language": (s.get("tags") or {}).get("language"),
        }
        for s in streams
    ]

    return VideoProbe(
        path=video_path,
        ffprobe=ffprobe,
        codec_name=vstream.get("codec_name", "unknown"),
        width=int(vstream.get("width") or 0),
        height=int(vstream.get("height") or 0),
        r_frame_rate=str(vstream.get("r_frame_rate") or "0/0"),
        avg_frame_rate=str(vstream.get("avg_frame_rate") or "0/0"),
        container_start=container_start,
        format_duration=format_duration,
        base_pts=base,
        frames=frames,
        last_frame_end_rel=frames[-1].rel + last_dur,
        median_interval=median_interval,
        streams=stream_summary,
    )


def _median(values: list[float]) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    n = len(s)
    mid = n // 2
    if n % 2:
        return s[mid]
    return (s[mid - 1] + s[mid]) / 2.0


@dataclass
class PacketSummary:
    stream_index: int
    count: int
    sizes: list[int]
    pts_times: list[float | None]


def probe_streams(path: str | Path, ffprobe_bin: str | None = None) -> list[dict[str, Any]]:
    """读取文件的全部流信息（不加 -select_streams，音频/数据轨都包含）。"""
    ffprobe = ffprobe_bin or find_binary("ffprobe")
    data = _run_json([
        ffprobe, "-v", "error", "-show_streams", "-of", "json", str(path)
    ])
    return data.get("streams", []) or []


def probe_packets(path: str | Path, ffprobe_bin: str | None = None) -> list[PacketSummary]:
    """逐流读取包（用于副本“只改容器”核对：包大小序列必须一致）。"""
    ffprobe = ffprobe_bin or find_binary("ffprobe")
    data = _run_json([
        ffprobe, "-v", "error", "-show_packets", "-of", "json", str(path)
    ])
    grouped: dict[int, list[dict[str, Any]]] = {}
    for pkt in data.get("packets", []):
        grouped.setdefault(int(pkt.get("stream_index", 0)), []).append(pkt)
    result: list[PacketSummary] = []
    for idx in sorted(grouped):
        pkts = grouped[idx]
        sizes = [int(p.get("size") or 0) for p in pkts]
        pts: list[float | None] = []
        for p in pkts:
            t = p.get("pts_time")
            pts.append(float(t) if t not in (None, "N/A") else None)
        result.append(PacketSummary(stream_index=idx, count=len(pkts), sizes=sizes, pts_times=pts))
    return result


def run_ffmpeg(args: list[str], *, timeout: int = 3600) -> subprocess.CompletedProcess:
    """执行 ffmpeg，失败时抛出带 stderr 尾部的 ChapterToolError。"""
    try:
        proc = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except FileNotFoundError as exc:
        raise ChapterToolError(f"无法执行 ffmpeg: {exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise ChapterToolError(f"ffmpeg 执行超时: {' '.join(args[:4])}") from exc
    if proc.returncode != 0:
        tail = (proc.stderr or "").strip().splitlines()[-20:]
        raise ChapterToolError(
            f"ffmpeg 失败 (returncode={proc.returncode}):\n" + "\n".join(tail)
        )
    return proc
