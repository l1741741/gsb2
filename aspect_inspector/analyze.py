"""Per-window content-boundary analysis.

The detector is deliberately conservative about what counts as "content":

* A single all-black frame (leader/trailer black, a dip in a dissolve) does
  not shrink the window's boundary.
* Fades are handled by a temporal frequency vote -- rows/columns that hold
  visible picture for a configurable share of the window define the
  boundary, so ramps to/from black never count as letterboxing.
* Small bright objects sitting *inside* a black bar (burnt-in timecode,
  watermark text) are removed with a minimum run-length rule: a content row
  has to belong to a contiguous band of active rows whose thickness exceeds
  the noise-band threshold.  Isolated thin bands are dropped.
* Morphological closing seals small holes (graphics on dark backgrounds)
  without expanding the box into the surrounding bars.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Optional, Sequence, Tuple

from .ffmpeg_io import RawFrame

Box = Tuple[int, int, int, int]  # x0, y0, x1, y1 in analysis-frame pixels


@dataclass
class AnalysisConfig:
    luma_black: int = 16            # <= this luma is "black" (headroom for MPEG range)
    luma_active: int = 28           # > this luma counts as picture content
    content_vote_ratio: float = 0.35  # row/col must be active in >= this share of frames
    min_band_fraction: float = 0.04  # min content band thickness as fraction of frame dim
    close_radius_fraction: float = 0.01  # morphological closing radius
    min_segment_frames: int = 4     # below this, a sustained verdict is "unconfirmed"
    box_change_tol: float = 0.02    # normalized box change that counts as an aspect switch
    black_frame_ratio: float = 0.995  # share of near-black pixels for an all-black frame


@dataclass
class FrameStat:
    index: int
    pts: float
    is_black: bool
    black_pixel_ratio: float
    box: Optional[Box]  # content box on this single frame (before temporal voting)


@dataclass
class WindowReport:
    start: float
    end: float
    frame_count: int
    black_frame_count: int
    status: str                       # "ok" | "all_black" | "unconfirmed"
    content_box: Optional[Box]        # temporally stable box on the analysis grid
    segments: List["SegmentReport"] = field(default_factory=list)
    frame_stats: List[FrameStat] = field(default_factory=list)
    reason: str = ""


@dataclass
class SegmentReport:
    start: float
    end: float
    frame_count: int
    content_box: Optional[Box]
    status: str                       # "ok" | "black" | "unconfirmed"
    note: str = ""


# --------------------------------------------------------------------------- #
# Single-frame pass
# --------------------------------------------------------------------------- #

def frame_black_ratio(frame: RawFrame, cfg: AnalysisConfig) -> float:
    rgb, n = frame.rgb, frame.width * frame.height
    dark = 0
    for i in range(0, len(rgb), 3):
        # ITU-R BT.601 luma, integer arithmetic.
        y = (19595 * rgb[i] + 38470 * rgb[i + 1] + 7471 * rgb[i + 2]) >> 16
        if y <= cfg.luma_black:
            dark += 1
    return dark / n


def frame_content_box(frame: RawFrame, cfg: AnalysisConfig) -> Optional[Box]:
    """Tight content box of one frame, with thin-band noise removal.

    Two-stage detection: rows first (a letterbox watermark forms only a thin
    row band and is dropped by the thickness rule), then columns are counted
    *inside the surviving row band only*, so a horizontal text line in a bar
    can never stretch the horizontal extent of the box.
    """
    w, h, rgb = frame.width, frame.height, frame.rgb
    active = cfg.luma_active
    row_max = bytearray(h)

    for y in range(h):
        row_off = y * w * 3
        m = 0
        for x in range(w):
            off = row_off + x * 3
            lum = (19595 * rgb[off] + 38470 * rgb[off + 1] + 7471 * rgb[off + 2]) >> 16
            if lum > m:
                m = lum
        row_max[y] = m

    rows = [1 if v > active else 0 for v in row_max]
    _close_mask(rows, max(1, int(round(h * cfg.close_radius_fraction))))
    min_row_band = max(2, int(round(h * cfg.min_band_fraction)))
    row_bands = [b for b in _bands(rows) if b[1] - b[0] >= min_row_band]
    if not row_bands:
        return None
    y0 = min(b[0] for b in row_bands)
    y1 = max(b[1] for b in row_bands)

    # Column pass restricted to the established content rows.
    col_hit = [0] * w
    for y in range(y0, y1):
        row_off = y * w * 3
        for x in range(w):
            off = row_off + x * 3
            lum = (19595 * rgb[off] + 38470 * rgb[off + 1] + 7471 * rgb[off + 2]) >> 16
            if lum > active:
                col_hit[x] = 1
    _close_mask(col_hit, max(1, int(round(w * cfg.close_radius_fraction))))
    min_col_band = max(2, int(round(w * cfg.min_band_fraction)))
    col_bands = [b for b in _bands(col_hit) if b[1] - b[0] >= min_col_band]
    if not col_bands:
        return None

    x0 = min(b[0] for b in col_bands)
    x1 = max(b[1] for b in col_bands)
    if x1 - x0 < min_col_band or y1 - y0 < min_row_band:
        return None
    return x0, y0, x1, y1


def _close_mask(mask: List[int], radius: int) -> None:
    """1-D morphological closing (dilate then erode), in place."""
    n = len(mask)

    def dilate(src: Sequence[int]) -> List[int]:
        out = [0] * n
        for i in range(n):
            lo, hi = max(0, i - radius), min(n, i + radius + 1)
            if any(src[lo:hi]):
                out[i] = 1
        return out

    dilated = dilate(mask)
    eroded = [0] * n
    for i in range(n):
        lo, hi = max(0, i - radius), min(n, i + radius + 1)
        # Near the borders the structuring element is clipped; require the
        # whole *available* window to be set, never the nominal full width.
        if all(dilated[lo:hi]):
            eroded[i] = 1
    mask[:] = eroded


def _bands(mask: Sequence[int]) -> List[Tuple[int, int]]:
    bands: List[Tuple[int, int]] = []
    start: Optional[int] = None
    for i, v in enumerate(mask):
        if v and start is None:
            start = i
        elif not v and start is not None:
            bands.append((start, i))
            start = None
    if start is not None:
        bands.append((start, len(mask)))
    return bands


# --------------------------------------------------------------------------- #
# Window-level temporal analysis
# --------------------------------------------------------------------------- #

def analyze_window(frames: List[RawFrame], start: float, end: float,
                   cfg: AnalysisConfig) -> WindowReport:
    if not frames:
        return WindowReport(start, end, 0, 0, "unconfirmed", None,
                            reason="no frames decoded in window")

    stats: List[FrameStat] = []
    for fr in frames:
        black_ratio = frame_black_ratio(fr, cfg)
        is_black = black_ratio >= cfg.black_frame_ratio
        box = None if is_black else frame_content_box(fr, cfg)
        stats.append(FrameStat(fr.index, fr.pts, is_black, black_ratio, box))

    black_count = sum(1 for s in stats if s.is_black)
    if black_count == len(stats):
        return WindowReport(
            start, end, len(stats), black_count, "all_black", None,
            frame_stats=stats, reason="every sampled frame is all black",
        )

    stable_box = _temporal_box(stats, frames[0].width, frames[0].height, cfg)
    segments = _split_segments(stats, start, end, cfg)
    status = "ok"
    reason = ""
    if stable_box is None:
        status = "unconfirmed"
        reason = "insufficient persistent content to establish a boundary"
    elif len([s for s in segments if s.status == "ok"]) < 1:
        status = "unconfirmed"
        reason = "no sustained content segment"
    return WindowReport(
        start=start, end=end, frame_count=len(stats),
        black_frame_count=black_count, status=status,
        content_box=stable_box, segments=segments,
        frame_stats=stats, reason=reason,
    )


def _temporal_box(stats: Sequence[FrameStat], w: int, h: int,
                  cfg: AnalysisConfig) -> Optional[Box]:
    """Vote content rows/columns across non-black frames.

    Row bands are decided first; column votes use only boxes whose rows lie
    inside the winning row band, keeping bar text out of the horizontal box.
    """
    usable = [s for s in stats if not s.is_black and s.box is not None]
    if not usable:
        return None
    row_votes = [0] * h
    for s in usable:
        _, y0, _, y1 = s.box  # type: ignore[misc]
        for y in range(y0, y1):
            row_votes[y] += 1

    need = max(1, int(round(cfg.content_vote_ratio * len(usable))))
    rows = [1 if v >= need else 0 for v in row_votes]
    _close_mask(rows, max(1, int(round(h * cfg.close_radius_fraction))))
    row_bands = [b for b in _bands(rows)
                 if b[1] - b[0] >= max(2, int(round(h * cfg.min_band_fraction)))]
    if not row_bands:
        return None
    y0 = min(b[0] for b in row_bands)
    y1 = max(b[1] for b in row_bands)

    # Columns: count only frames whose content rows overlap the winning band.
    col_votes = [0] * w
    contributing = 0
    for s in usable:
        bx0, by0, bx1, by1 = s.box  # type: ignore[misc]
        if by1 <= y0 or by0 >= y1:
            continue
        contributing += 1
        for x in range(bx0, bx1):
            col_votes[x] += 1
    if not contributing:
        return None
    col_need = max(1, int(round(cfg.content_vote_ratio * contributing)))
    cols = [1 if v >= col_need else 0 for v in col_votes]
    _close_mask(cols, max(1, int(round(w * cfg.close_radius_fraction))))
    col_bands = [b for b in _bands(cols)
                 if b[1] - b[0] >= max(2, int(round(w * cfg.min_band_fraction)))]
    if not col_bands:
        return None
    return (
        min(b[0] for b in col_bands), y0,
        max(b[1] for b in col_bands), y1,
    )


def _split_segments(stats: Sequence[FrameStat], start: float, end: float,
                    cfg: AnalysisConfig) -> List[SegmentReport]:
    """Group consecutive frames with the same (quantized) content box."""
    if not stats:
        return []
    # Quantize boxes onto a normalized 0..1 grid so sub-pixel jitter merges.
    groups: List[List[FrameStat]] = []
    current: List[FrameStat] = []
    current_key = None
    for s in stats:
        key = _quantize(s.box, cfg.box_change_tol)
        if key != current_key:
            if current:
                groups.append(current)
            current = [s]
            current_key = key
        else:
            current.append(s)
    if current:
        groups.append(current)

    segments: List[SegmentReport] = []
    for grp in groups:
        g_start = grp[0].pts
        g_end = grp[-1].pts + (grp[-1].pts - grp[0].pts if len(grp) > 1 else 0)
        g_end = min(end, max(g_end, g_start + 1e-6))
        if all(s.is_black for s in grp):
            segments.append(SegmentReport(g_start, g_end, len(grp), None, "black",
                                          note="all-black frames"))
            continue
        boxes = [s.box for s in grp if s.box is not None]
        if not boxes:
            segments.append(SegmentReport(g_start, g_end, len(grp), None,
                                          "unconfirmed", note="no detectable content"))
            continue
        merged = (
            min(b[0] for b in boxes), min(b[1] for b in boxes),
            max(b[2] for b in boxes), max(b[3] for b in boxes),
        )
        status = "ok" if len(grp) >= cfg.min_segment_frames else "unconfirmed"
        note = "" if status == "ok" else f"only {len(grp)} sample frame(s)"
        segments.append(SegmentReport(g_start, g_end, len(grp), merged, status, note))
    return segments


def _quantize(box: Optional[Box], tol: float) -> Optional[Tuple[int, ...]]:
    if box is None:
        return None
    step = max(1, int(round(tol * 1000)))
    return tuple(int(round(v / step)) for v in box)
