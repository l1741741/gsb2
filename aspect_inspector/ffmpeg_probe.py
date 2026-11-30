"""Minimal ffprobe wrapper: stream geometry, rotation and duration metadata."""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Optional


class ProbeError(RuntimeError):
    pass


@dataclass(frozen=True)
class VideoInfo:
    path: Path
    width: int          # coded width
    height: int         # coded height
    sar: float          # sample aspect ratio (1.0 == square pixels)
    rotation: int       # display rotation in degrees, CCW positive (0/90/180/270)
    duration: float     # seconds
    codec: str
    pix_fmt: str

    @property
    def display_width(self) -> float:
        from .geometry import display_canvas_size

        w, _ = display_canvas_size(self.width, self.height, self.sar, self.rotation)
        return w

    @property
    def display_height(self) -> float:
        from .geometry import display_canvas_size

        _, h = display_canvas_size(self.width, self.height, self.sar, self.rotation)
        return h

    @property
    def display_aspect(self) -> float:
        return self.display_width / self.display_height


def ensure_ffmpeg() -> tuple[str, str]:
    ffmpeg = shutil.which("ffmpeg")
    ffprobe = shutil.which("ffprobe")
    if not ffmpeg or not ffprobe:
        raise ProbeError("ffmpeg/ffprobe not found on PATH")
    return ffmpeg, ffprobe


def probe(path: Path) -> VideoInfo:
    _, ffprobe = ensure_ffmpeg()
    path = Path(path)
    if not path.is_file():
        raise ProbeError(f"video not found: {path}")
    cmd = [
        ffprobe,
        "-v",
        "error",
        "-show_streams",
        "-show_format",
        "-print_format",
        "json",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise ProbeError(f"ffprobe failed for {path}: {proc.stderr.strip()}")
    data = json.loads(proc.stdout)

    streams = [s for s in data.get("streams", []) if s.get("codec_type") == "video"]
    if not streams:
        raise ProbeError(f"no video stream in {path}")
    st = streams[0]

    try:
        width = int(st["width"])
        height = int(st["height"])
    except (KeyError, TypeError, ValueError) as exc:
        raise ProbeError(f"missing coded dimensions in {path}") from exc

    sar = _parse_sar(st.get("sample_aspect_ratio"))
    rotation = _parse_rotation(st)
    duration = _parse_duration(st, data.get("format", {}))
    return VideoInfo(
        path=path,
        width=width,
        height=height,
        sar=sar,
        rotation=rotation,
        duration=duration,
        codec=st.get("codec_name", "unknown"),
        pix_fmt=st.get("pix_fmt", "unknown"),
    )


def _parse_sar(raw: Optional[str]) -> float:
    if not raw or raw in ("0:1", "0/1", "N/A"):
        return 1.0
    for sep in (":", "/"):
        if sep in raw:
            num, den = raw.split(sep, 1)
            try:
                value = float(Fraction(int(num), int(den)))
                if value > 0:
                    return value
            except (ValueError, ZeroDivisionError):
                break
    try:
        value = float(raw)
        return value if value > 0 else 1.0
    except ValueError:
        return 1.0


def _parse_rotation(stream: dict) -> int:
    """Extract display rotation, normalised to CCW degrees in {0,90,180,270}.

    Three encodings are recognised, covering both modern ffmpeg and the
    matrix-less builds that only expose container tags:

    1. display-matrix side data (``rotation`` in degrees, CCW positive);
    2. Matroska ``ROTATION`` tag (degrees, also CCW positive);
    3. legacy QuickTime ``rotate`` tag (degrees, *clockwise* positive).
    """
    for side in stream.get("side_data_list", []) or []:
        rot = side.get("rotation")
        if rot is not None:
            return _normalize_ccw(float(rot))
    tags = stream.get("tags", {}) or {}
    mkv_rot = tags.get("ROTATION")
    if mkv_rot is not None:
        try:
            return _normalize_ccw(float(mkv_rot))
        except ValueError:
            pass
    legacy = tags.get("rotate")
    if legacy is not None:
        try:
            return _normalize_ccw(-float(legacy))
        except ValueError:
            pass
    disposition = stream.get("disposition", {}) or {}
    rot = disposition.get("rotation")
    if rot is not None:
        return _normalize_ccw(float(rot))
    return 0


def _normalize_ccw(degrees: float) -> int:
    # Round to nearest 90, then canonicalise into 0..270 CCW.
    snapped = int(round(degrees / 90.0)) * 90
    return snapped % 360


def _parse_duration(stream: dict, fmt: dict) -> float:
    for source in (stream, fmt):
        raw = source.get("duration")
        if raw is None:
            continue
        try:
            value = float(raw)
            if value > 0:
                return value
        except (TypeError, ValueError):
            continue
    raise ProbeError("could not determine video duration")
