"""Robust effective-picture-boundary detection and temporal segmentation.

Design goals (see task spec):

* A single all-black frame, fade in/out frames, or a small amount of text on
  the black bars must not move the reported window boundary.
* Boundaries are estimated from temporal-median row/column *support profiles*,
  so sparse outliers (one black frame, a few glyphs in a bar) are voted down.
* The sampled timeline is split into persistent framing segments; short states
  are kept but flagged weak/non-persistent so comparison can mark them
  待确认 instead of reporting a hard aspect error.
"""
from __future__ import annotations

import statistics
from dataclasses import dataclass, field
from typing import Optional

from .media import DisplayTransform, iter_sampled_frames


# ---------------------------------------------------------------------------
# Tuning defaults (all overridable from the CLI / config)
# ---------------------------------------------------------------------------
DEFAULT_SAMPLE_FPS = 4.0
DEFAULT_MAX_SAMPLES = 120
DEFAULT_ANALYSIS_WIDTH = 384
DEFAULT_BLACK_THRESHOLD = 26      # luma <= this counts as black bar / black frame
DEFAULT_FRAME_CUT = 0.20          # per-frame profile fill ratio crossing
DEFAULT_SUPPORT_CUT: Optional[float] = None  # None -> adaptive cut
BLACK_ACTIVE_MAX = 0.004          # active pixel fraction below this = all-black frame
FADE_MEAN_RATIO = 0.62           # frame mean below ratio*window median = transition
EDGE_BIN = 0.02                  # quantization for temporal state keys
MIN_RUN_SAMPLES = 3
MIN_PERSIST_DUR = 0.5
STRONG_MIN_SAMPLES = 4
STRONG_MIN_DUR = 0.6
STRONG_MAX_JITTER = 0.035
MIN_RECT_AREA = 0.03


@dataclass
class DetectSettings:
    sample_fps: float = DEFAULT_SAMPLE_FPS
    max_samples: int = DEFAULT_MAX_SAMPLES
    analysis_width: int = DEFAULT_ANALYSIS_WIDTH
    black_threshold: int = DEFAULT_BLACK_THRESHOLD
    frame_cut: float = DEFAULT_FRAME_CUT
    support_cut: Optional[float] = DEFAULT_SUPPORT_CUT

    def effective_rate(self, window_duration: float) -> float:
        rate = self.sample_fps
        if window_duration > 0 and window_duration * rate > self.max_samples:
            rate = self.max_samples / window_duration
        return max(0.5, rate)


@dataclass
class Sample:
    ts: float
    mean: float
    active_frac: float
    row_fill: list[float]
    col_fill: list[float]
    bounds: Optional[tuple[float, float, float, float]]
    kind: str = "normal"  # normal | black | transition


@dataclass
class Segment:
    seg_id: str
    start: float
    end: float
    bounds: tuple[float, float, float, float]
    aspect: float
    samples: int
    jitter: float
    confidence: str  # strong | weak
    persistent: bool

    @property
    def duration(self) -> float:
        return max(0.0, self.end - self.start)

    def to_dict(self) -> dict:
        return {
            "id": self.seg_id,
            "start_sec": round(self.start, 3),
            "end_sec": round(self.end, 3),
            "duration_sec": round(self.duration, 3),
            "bounds": [round(v, 4) for v in self.bounds],
            "aspect": round(self.aspect, 4),
            "samples": self.samples,
            "edge_jitter": round(self.jitter, 4),
            "confidence": self.confidence,
            "persistent": self.persistent,
        }


@dataclass
class Gap:
    kind: str
    start: float
    end: float
    samples: int

    @property
    def duration(self) -> float:
        return max(0.0, self.end - self.start)

    def to_dict(self) -> dict:
        return {"kind": self.kind, "start_sec": round(self.start, 3),
                "end_sec": round(self.end, 3),
                "duration_sec": round(self.duration, 3), "samples": self.samples}


@dataclass
class WindowAnalysis:
    window_id: str
    window_label: str
    start: float
    end: float
    side: str  # master | deliverable
    source_path: str
    transform: dict
    grid_w: int
    grid_h: int
    sample_rate: float
    sample_count: int
    status: str  # ok | uncertain | no_picture
    segments: list[Segment] = field(default_factory=list)
    gaps: list[Gap] = field(default_factory=list)
    dominant_id: Optional[str] = None

    @property
    def duration(self) -> float:
        return self.end - self.start

    def to_dict(self) -> dict:
        picture_dur = sum(s.duration for s in self.segments)
        black_dur = sum(g.duration for g in self.gaps if g.kind == "black")
        fade_dur = sum(g.duration for g in self.gaps if g.kind in ("fade", "unknown"))
        return {
            "window_id": self.window_id,
            "label": self.window_label,
            "start_sec": self.start,
            "end_sec": self.end,
            "side": self.side,
            "source": self.source_path,
            "display_transform": self.transform,
            "analysis_grid": {"width": self.grid_w, "height": self.grid_h},
            "sample_rate_fps": round(self.sample_rate, 3),
            "sample_count": self.sample_count,
            "status": self.status,
            "dominant_segment": self.dominant_id,
            "picture_duration_sec": round(picture_dur, 3),
            "black_duration_sec": round(black_dur, 3),
            "transition_duration_sec": round(fade_dur, 3),
            "segments": [s.to_dict() for s in self.segments],
            "gaps": [g.to_dict() for g in self.gaps],
        }


# ---------------------------------------------------------------------------
# Profile / bounds math
# ---------------------------------------------------------------------------
_TABLE_CACHE: dict[int, bytes] = {}


def activity_table(threshold: int) -> bytes:
    table = _TABLE_CACHE.get(threshold)
    if table is None:
        table = bytes(1 if v > threshold else 0 for v in range(256))
        _TABLE_CACHE[threshold] = table
    return table


def frame_profiles(buf: bytes, w: int, h: int, threshold: int
                   ) -> tuple[list[float], list[float], float, float]:
    """Return (row_fill[h], col_fill[w], mean_luma, active_fraction)."""
    mask = buf.translate(activity_table(threshold))
    active = mask.count(1)
    row_fill = [mask[y * w:(y + 1) * w].count(1) / w for y in range(h)]
    col_counts = [0] * w
    for y in range(h):
        row = mask[y * w:(y + 1) * w]
        for x, v in enumerate(row):
            col_counts[x] += v
    col_fill = [c / h for c in col_counts]
    mean = sum(buf) / (w * h)
    return row_fill, col_fill, mean, active / (w * h)


def bridge_short_gaps(flags: list[bool], bridge: int = 2) -> list[bool]:
    out = flags[:]
    n = len(out)
    i = 0
    while i < n:
        if out[i]:
            i += 1
            continue
        j = i
        while j < n and not out[j]:
            j += 1
        if i > 0 and j < n and (j - i) <= bridge:
            for k in range(i, j):
                out[k] = True
        i = j
    return out


def bounds_from_fill(row_fill: list[float], col_fill: list[float],
                     cut: float, bridge: int = 2
                     ) -> Optional[tuple[float, float, float, float]]:
    """Locate the main content rectangle from row/column support profiles.

    Returns normalized ``(left, top, right, bottom)`` with right/bottom exclusive
    fractions, or None when no sustained content run exists.
    """
    def main_run(fill: list[float]) -> Optional[tuple[int, int]]:
        flags = bridge_short_gaps([v >= cut for v in fill], bridge=bridge)
        best: Optional[tuple[int, int]] = None
        best_len = 0
        i = 0
        n = len(flags)
        while i < n:
            if not flags[i]:
                i += 1
                continue
            j = i
            while j < n and flags[j]:
                j += 1
            if j - i > best_len:
                best_len = j - i
                best = (i, j - 1)
            i = j
        return best

    rows = main_run(row_fill)
    cols = main_run(col_fill)
    if rows is None or cols is None:
        return None
    rt0, rt1 = rows
    cl0, cl1 = cols
    h = len(row_fill)
    w = len(col_fill)
    return (cl0 / w, rt0 / h, (cl1 + 1) / w, (rt1 + 1) / h)


def percentile(sorted_values: list[float], q: float) -> float:
    if not sorted_values:
        return 0.0
    idx = min(len(sorted_values) - 1, max(0, int(round(q * (len(sorted_values) - 1)))))
    return sorted_values[idx]


def adaptive_cut(support: list[float], override: Optional[float] = None) -> float:
    if override is not None:
        return override
    s = sorted(support)
    lo = percentile(s, 0.10)
    hi = percentile(s, 0.90)
    cut = lo + 0.35 * (hi - lo)
    return min(0.5, max(0.10, cut))


def median_edge_series(edges: list[Optional[tuple[float, float, float, float]]],
                       window: int = 3) -> list[tuple[float, float, float, float] | None]:
    """Median-filter each edge component across a (normal-frame) series."""
    valid_idx = [i for i, e in enumerate(edges) if e is not None]
    if not valid_idx:
        return edges
    cols = list(zip(*[edges[i] for i in valid_idx]))  # 4 tuples of floats
    smoothed_cols: list[list[float]] = []
    half = window // 2
    m = len(valid_idx)
    for col in cols:
        out_col = []
        for k in range(m):
            lo = max(0, k - half)
            hi = min(m, k + half + 1)
            out_col.append(statistics.median(col[lo:hi]))
        smoothed_cols.append(out_col)
    result = list(edges)
    for k, i in enumerate(valid_idx):
        result[i] = tuple(smoothed_c[k] for smoothed_c in smoothed_cols)  # type: ignore
    return result


def quantize_key(bounds: tuple[float, float, float, float],
                  bin_size: float = EDGE_BIN) -> str:
    return "P:" + ",".join(str(int(round(v / bin_size))) for v in bounds)


def rect_aspect(bounds: tuple[float, float, float, float], w: int, h: int) -> float:
    l, t, r, b = bounds
    return max(1e-6, (r - l) * w) / max(1e-6, (b - t) * h)


# ---------------------------------------------------------------------------
# Window analysis
# ---------------------------------------------------------------------------
def analyze_window(tr: DisplayTransform, window: dict, side: str,
                   settings: DetectSettings) -> WindowAnalysis:
    wid = str(window.get("id") or "w")
    label = str(window.get("label") or wid)
    start = float(window["start"])
    end = float(window["end"])
    duration = max(0.01, end - start)
    rate = settings.effective_rate(duration)
    out_w = int(settings.analysis_width)
    out_h = tr.out_height(out_w)

    samples: list[Sample] = []
    for idx, ts, buf, w, h in iter_sampled_frames(
            tr, start, duration, rate, out_w, pixfmt="gray"):
        row_fill, col_fill, mean, active_frac = frame_profiles(
            buf, w, h, settings.black_threshold)
        bounds = bounds_from_fill(row_fill, col_fill, settings.frame_cut, bridge=3)
        samples.append(Sample(ts=ts, mean=mean, active_frac=active_frac,
                              row_fill=row_fill, col_fill=col_fill, bounds=bounds))

    return analyze_sample_list(wid, label, start, end, side, tr,
                                out_w, out_h, rate, samples,
                                settings.support_cut)


def analyze_sample_list(wid: str, label: str, start: float, end: float, side: str,
                        tr: DisplayTransform, out_w: int, out_h: int,
                        rate: float, samples: list[Sample],
                        support_cut: float | None = None) -> WindowAnalysis:
    """Pure aggregation/segmentation over already-decoded samples (testable)."""
    if not samples:
        # Decode produced nothing: treat as no picture with a gap covering window.
        analysis = WindowAnalysis(
            window_id=wid, window_label=label, start=start, end=end, side=side,
            source_path=tr.path, transform=tr.to_dict(), grid_w=out_w, grid_h=out_h,
            sample_rate=rate, sample_count=0, status="no_picture")
        analysis.gaps.append(Gap("black", start, end, 0))
        return analysis

    # Brightness reference from frames that contain something above black.
    bright_means = [s.mean for s in samples if s.active_frac > BLACK_ACTIVE_MAX]
    ref_mean = statistics.median(bright_means) if bright_means else 0.0

    for s in samples:
        if s.active_frac <= BLACK_ACTIVE_MAX:
            s.kind = "black"
        elif ref_mean > 1.0 and s.mean < FADE_MEAN_RATIO * ref_mean:
            s.kind = "transition"
        elif s.bounds is None:
            s.kind = "transition"  # content-like but no stable rectangle
        else:
            s.kind = "normal"

    # Timing grid spacing for cell-duration accounting.
    ts_list = [s.ts for s in samples]
    diffs = [b - a for a, b in zip(ts_list, ts_list[1:]) if b > a]
    dt = statistics.median(diffs) if diffs else 1.0 / rate

    # Stabilize per-frame edge series (median filter) for state segmentation.
    raw_edges = [s.bounds if s.kind == "normal" else None for s in samples]
    smoothed = median_edge_series(raw_edges)

    labels: list[str] = []
    for s, sm in zip(samples, smoothed):
        if s.kind == "normal" and sm is not None:
            labels.append(quantize_key(sm))
        elif s.kind == "black":
            labels.append("G:black")
        else:
            labels.append("G:fade")

    # Run-length encode.
    runs: list[dict] = []
    for i, lab in enumerate(labels):
        if runs and runs[-1]["label"] == lab:
            runs[-1]["indices"].append(i)
        else:
            runs.append({"label": lab, "indices": [i]})

    segments: list[Segment] = []
    gaps: list[Gap] = []
    seg_counter = 0
    for run in runs:
        inds = run["indices"]
        first_ts = samples[inds[0]].ts
        last_ts = samples[inds[-1]].ts
        rstart = max(start, first_ts - dt / 2)
        rend = min(end, last_ts + dt / 2)
        if run["label"].startswith("G:"):
            kind = run["label"][2:]
            gaps.append(Gap(kind=kind, start=rstart, end=rend, samples=len(inds)))
            continue

        seg_counter += 1
        members = [samples[i] for i in inds]
        med_row = [statistics.median(m.row_fill[y] for m in members)
                   for y in range(out_h)]
        med_col = [statistics.median(m.col_fill[x] for m in members)
                   for x in range(out_w)]
        cut = adaptive_cut(med_row, support_cut)
        consensus = bounds_from_fill(med_row, med_col, cut, bridge=2)
        if consensus is None:
            edge_list = [m.bounds for m in members if m.bounds is not None]
            if not edge_list:
                gaps.append(Gap("unknown", rstart, rend, len(inds)))
                continue
            consensus = tuple(statistics.median(e[k] for e in edge_list)
                              for k in range(4))  # type: ignore

        member_edges = [m.bounds for m in members if m.bounds is not None]
        if member_edges:
            med_edge = [statistics.median(e[k] for e in member_edges) for k in range(4)]
            jitter = max(
                statistics.median(abs(e[k] - med_edge[k]) for e in member_edges)
                for k in range(4))
        else:
            jitter = 0.0

        duration = max(0.0, rend - rstart)
        area = (consensus[2] - consensus[0]) * (consensus[3] - consensus[1])
        n = len(inds)
        persistent = duration >= MIN_PERSIST_DUR and n >= MIN_RUN_SAMPLES
        strong = (n >= STRONG_MIN_SAMPLES and duration >= STRONG_MIN_DUR
                  and jitter <= STRONG_MAX_JITTER and area >= MIN_RECT_AREA)
        segments.append(Segment(
            seg_id=f"S{seg_counter}", start=rstart, end=rend,
            bounds=tuple(round(v, 5) for v in consensus),  # type: ignore
            aspect=rect_aspect(consensus, out_w, out_h),
            samples=n, jitter=jitter,
            confidence="strong" if strong else "weak",
            persistent=persistent))

    strong_segs = [s for s in segments if s.confidence == "strong"]
    if not segments:
        status = "no_picture"
    elif strong_segs:
        status = "ok"
    else:
        status = "uncertain"

    dominant = max(segments, key=lambda s: (s.confidence == "strong", s.duration)) \
        if segments else None

    return WindowAnalysis(
        window_id=wid, window_label=label, start=start, end=end, side=side,
        source_path=tr.path, transform=tr.to_dict(), grid_w=out_w, grid_h=out_h,
        sample_rate=rate, sample_count=len(samples), status=status,
        segments=segments, gaps=gaps,
        dominant_id=dominant.seg_id if dominant else None)
