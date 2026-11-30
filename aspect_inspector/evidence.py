"""Side-by-side evidence screenshots with master/delivery boundary overlays."""

from __future__ import annotations

from pathlib import Path
from typing import Optional, Tuple

from .analyze import Box
from .ffmpeg_io import RawFrame, extract_single_frame
from .ffmpeg_probe import VideoInfo
from .geometry import Rect, coded_rect_to_display
from .imageio import Image

GREEN = (90, 230, 120)
ORANGE = (255, 170, 60)
RED = (240, 80, 80)
WHITE = (235, 235, 235)
DARK = (24, 24, 24)


def analysis_box_to_display_rect(
    box: Box, analysis_w: int, analysis_h: int, info: VideoInfo
) -> Rect:
    """Scale an analysis-grid box back to coded pixels, then to display."""
    sx = info.width / analysis_w
    sy = info.height / analysis_h
    coded = (
        int(round(box[0] * sx)),
        int(round(box[1] * sy)),
        int(round(box[2] * sx)),
        int(round(box[3] * sy)),
    )
    return coded_rect_to_display(coded, info.width, info.height, info.sar, info.rotation)


def render_evidence(
    master_info: VideoInfo,
    delivery_info: VideoInfo,
    pts: float,
    master_norm: Optional[Tuple[float, float, float, float]],
    delivery_norm: Optional[Tuple[float, float, float, float]],
    out_path: Path,
    shot_width: int = 640,
    caption: str = "",
) -> Path:
    """Build a master-vs-delivery comparison PNG and return its path.

    Boundaries are display-normalized boxes; screenshots are rendered in
    display orientation with square pixels, so the same fractions map
    directly onto both images regardless of coded rotation/SAR.
    """
    master_frame = extract_single_frame(master_info, pts, shot_width)
    delivery_frame = extract_single_frame(delivery_info, pts, shot_width)

    master_img = _annotate(master_frame, master_info, master_norm,
                           "MASTER", GREEN, pts)
    delivery_img = _annotate(delivery_frame, delivery_info, delivery_norm,
                             "DELIVERY", ORANGE, pts)
    from .imageio import hstack, vstack

    body = hstack(master_img, delivery_img, gap=16, bg=DARK)

    if caption:
        header = Image.blank(body.width, 24, DARK)
        header.text(8, 8, caption, WHITE, scale=2)
        sheet = vstack(header, body, gap=0, bg=DARK)
    else:
        sheet = body
    sheet.save_png(out_path)
    return out_path


def _annotate(
    frame: RawFrame,
    info: VideoInfo,
    norm_box: Optional[Tuple[float, float, float, float]],
    label: str,
    color: Tuple[int, int, int],
    pts: float,
) -> Image:
    footer_h = 22
    img = Image.blank(frame.width, frame.height + footer_h, DARK)
    img.pixels[: len(frame.rgb)] = frame.rgb

    if norm_box is not None:
        nx0, ny0, nx1, ny1 = norm_box
        x0 = int(round(nx0 * frame.width))
        x1 = int(round(nx1 * frame.width))
        y0 = int(round(ny0 * frame.height))
        y1 = int(round(ny1 * frame.height))
        img.outline_rect(x0, y0, x1, y1, color, thickness=3, outline=(0, 0, 0))
        tag = f"{label} BOX"
        tw = img.text_width(tag, scale=1) + 6
        img.fill_rect(x0, max(0, y0 - 12), min(frame.width, x0 + tw), y0, color)
        img.text(x0 + 3, max(1, y0 - 10), tag, (20, 20, 20), scale=1)
    else:
        img.text(8, 8, f"{label} NO STABLE BOX", RED, scale=1)

    footer = (
        f"{label} T={pts:07.3f}S "
        f"{int(round(info.display_width))}X{int(round(info.display_height))} "
        f"ROT={info.rotation} SAR={info.sar:.4f}"
    )
    img.fill_rect(0, frame.height, frame.width, frame.height + footer_h, DARK)
    img.text(6, frame.height + 8, footer, WHITE, scale=1)
    return img
