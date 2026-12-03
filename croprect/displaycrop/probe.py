"""ffprobe 探测：编码尺寸、SAR、直角旋转，并换算显示尺寸。"""
from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass
from fractions import Fraction

from .geom import display_size


class ProbeError(Exception):
    """读不到视频流或 ffprobe 失败。"""


class UnsupportedTransform(Exception):
    """变换信息不支持（非直角旋转等）。"""


@dataclass
class VideoInfo:
    path: str
    codec: str
    pix_fmt: str
    coded_width: int
    coded_height: int
    sar: Fraction          # 像素宽高比（编码水平轴的拉伸）
    rotation_raw: float    # ffprobe 报告的原始角度（逆时针）
    rotation: int          # 归一化到 {0, 90, 180, 270}
    display_width: int
    display_height: int


def _parse_sar(text: str | None) -> Fraction:
    if not text or text in ("N/A", "0:1", "0:0"):
        return Fraction(1, 1)
    num, den = text.split(":")
    num, den = int(num), int(den)
    if num <= 0 or den <= 0:
        return Fraction(1, 1)
    return Fraction(num, den)


def _normalize_rotation(raw: float) -> int:
    r = raw % 360.0
    nearest = round(r / 90.0) * 90 % 360
    if abs(r - nearest) > 0.01:
        raise UnsupportedTransform(
            f"旋转角度 {raw}° 不是直角（90° 的整数倍），本工具只支持直角旋转")
    return int(nearest)


def parse_probe_json(path: str, data: dict) -> VideoInfo:
    streams = data.get("streams") or []
    if not streams:
        raise ProbeError(f"{path}: 没有视频流")
    st = streams[0]
    try:
        w, h = int(st["width"]), int(st["height"])
    except (KeyError, TypeError, ValueError):
        raise ProbeError(f"{path}: 读不到编码宽高")
    if w <= 0 or h <= 0:
        raise ProbeError(f"{path}: 编码尺寸非法 {w}x{h}")

    sar = _parse_sar(st.get("sample_aspect_ratio"))

    rotation_raw = 0.0
    for sd in st.get("side_data_list") or []:
        if sd.get("side_data_type") == "Display Matrix" and "rotation" in sd:
            rotation_raw = float(sd["rotation"])
            break
    else:
        tag = (st.get("tags") or {}).get("rotate")
        if tag is not None:
            try:
                rotation_raw = float(tag)
            except ValueError:
                raise UnsupportedTransform(f"旋转标记无法解析: {tag!r}")

    rotation = _normalize_rotation(rotation_raw)
    dw, dh = display_size(w, h, sar, rotation)
    return VideoInfo(
        path=path,
        codec=st.get("codec_name", "?"),
        pix_fmt=st.get("pix_fmt", "?"),
        coded_width=w, coded_height=h,
        sar=sar,
        rotation_raw=rotation_raw,
        rotation=rotation,
        display_width=dw, display_height=dh,
    )


def probe(path: str) -> VideoInfo:
    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_entries",
        "stream=codec_name,width,height,pix_fmt,sample_aspect_ratio,display_aspect_ratio"
        ":stream_tags=rotate:stream_side_data=rotation,side_data_type",
        "-of", "json", path,
    ]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise ProbeError(f"ffprobe 失败: {p.stderr.strip()[:300]}")
    try:
        data = json.loads(p.stdout)
    except json.JSONDecodeError:
        raise ProbeError(f"ffprobe 输出无法解析: {p.stdout[:200]}")
    return parse_probe_json(path, data)
