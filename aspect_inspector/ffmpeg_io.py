"""ffmpeg frame extraction and evidence screenshot rendering.

Analysis frames are decoded *without* auto-rotation (``-noautorotate``) as
raw RGB24 at a fixed analysis width, keeping every frame's coded pixel grid
identical so per-row/column statistics line up across frames.  Geometry
modules map the findings back to display coordinates.
"""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import List, Optional, Tuple

from .ffmpeg_probe import VideoInfo, ensure_ffmpeg


class FFmpegError(RuntimeError):
    pass


@dataclass(frozen=True)
class RawFrame:
    index: int
    pts: float            # seconds, centre-ish timestamp of the sample
    width: int
    height: int
    rgb: bytes            # width * height * 3, RGB row-major

    def pixel(self, x: int, y: int) -> tuple[int, int, int]:
        off = (y * self.width + x) * 3
        return self.rgb[off], self.rgb[off + 1], self.rgb[off + 2]


def analysis_dimensions(info: VideoInfo, analysis_width: int) -> tuple[int, int]:
    """Width/height used for analysis frames (width fixed, height scaled)."""
    if info.width <= analysis_width:
        return info.width, info.height
    h = info.height * analysis_width / info.width
    # Keep dimensions even, as some rawvideo consumers prefer it.
    return analysis_width, max(2, int(round(h / 2.0)) * 2)


def extract_window_frames(
    info: VideoInfo,
    start: float,
    end: float,
    fps: float,
    analysis_width: int = 480,
) -> List[RawFrame]:
    """Decode one inspection window into raw RGB frames (coded orientation)."""
    width, height = analysis_dimensions(info, analysis_width)
    duration = max(0.0, end - start)
    ffmpeg, _ = ensure_ffmpeg()
    cmd = [
        ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-noautorotate",
        "-ss",
        f"{start:.3f}",
        "-t",
        f"{duration:.3f}",
        "-i",
        str(info.path),
        "-vf",
        f"fps={fps},scale={width}:{height}:flags=fast_bilinear",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "-",
    ]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        raise FFmpegError(
            f"frame extraction failed for {info.path} [{start:.3f},{end:.3f}]: "
            f"{proc.stderr.decode('utf-8', 'replace')[-800:]}"
        )
    frame_size = width * height * 3
    data = proc.stdout
    n = len(data) // frame_size
    frames: List[RawFrame] = []
    step = 1.0 / fps
    for i in range(n):
        chunk = data[i * frame_size : (i + 1) * frame_size]
        pts = start + (i + 0.5) * step
        pts = min(pts, end)
        frames.append(RawFrame(i, pts, width, height, chunk))
    return frames


def extract_single_frame(
    info: VideoInfo, pts: float, target_width: Optional[int] = None
) -> RawFrame:
    """Decode one frame at (or near) ``pts`` in final display orientation.

    Rotation is applied explicitly with transpose filters rather than
    relying on ffmpeg auto-rotation (some builds do not honour container
    rotation tags), and non-square pixels are baked square by scaling onto
    the display aspect ratio.  Output dimensions always follow the display
    canvas, never the coded frame.
    """
    ffmpeg, _ = ensure_ffmpeg()
    seek = max(0.0, min(pts, max(0.0, info.duration - 0.05)))
    disp_w, disp_h = info.display_width, info.display_height
    out_w = target_width or max(2, int(round(disp_w)))
    out_h = max(2, int(round(disp_h * out_w / disp_w / 2.0)) * 2)

    filters = _display_filter_chain(info, out_w, out_h)
    cmd = [
        ffmpeg,
        "-hide_banner",
        "-nostdin",
        "-noautorotate",
        "-ss",
        f"{seek:.3f}",
        "-i",
        str(info.path),
        "-frames:v",
        "1",
        "-vf",
        ",".join(filters),
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "-",
    ]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode != 0:
        raise FFmpegError(
            f"screenshot extraction failed for {info.path}@{pts:.3f}: "
            f"{proc.stderr.decode('utf-8', 'replace')[-800:]}"
        )
    frame_size = out_w * out_h * 3
    if len(proc.stdout) < frame_size:
        raise FFmpegError(
            f"short screenshot frame for {info.path}: got {len(proc.stdout)} bytes, "
            f"need {frame_size} ({out_w}x{out_h})"
        )
    return RawFrame(0, seek, out_w, out_h, proc.stdout[:frame_size])


def _display_filter_chain(info: VideoInfo, out_w: int, out_h: int) -> list:
    """transpose (CCW convention) -> SAR-correct scale -> square pixels."""
    chain = []
    rot = info.rotation % 360
    if rot == 90:      # CCW 90 == transpose=2
        chain.append("transpose=2")
    elif rot == 180:
        chain.append("transpose=2,transpose=2")
    elif rot == 270:   # CCW 270 == CW 90 == transpose=1
        chain.append("transpose=1")
    chain.append(f"scale={out_w}:{out_h},setsar=1")
    return chain
