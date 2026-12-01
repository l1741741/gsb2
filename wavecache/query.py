"""Arbitrary interval / scale queries over the pyramid cache.

Coordinate contract
--------------------
All time is measured in **absolute frame indices** from frame 0 of the WAV.
Every cache level is a power-of-two grouping of the same base grid
(``span_l = base_bucket * 2**l``), so the grids are nested and share the
origin. A query ``[start, end)`` with ``columns`` output columns defines column
edges on that absolute axis::

    edge[i] = start + floor((end - start) * i / columns)

The cache path picks the coarsest level whose bucket span is <= the average
column width, then assigns each bucket to the column containing the bucket's
absolute start frame (an exact sweep against the column edges). Because the
mapping is a pure function of absolute frame coordinates, zooming across a
level boundary keeps a given time position at the same relative place: the
level switch only changes grouping, never the anchor or origin.

Min/max aggregation is exact for every bucket (min-of-mins / max-of-maxs),
so a spike inside a bucket is never flattened away at any level. A bucket that
straddles a column boundary is reported with the column its start belongs
to; the resulting placement error is at most one bucket span and the level
policy keeps that <= one output column.

For sample-exact queries (``exact=True``) or when the column is narrower than
the finest cache bucket, the engine streams the requested WAV range in chunks
and computes true per-column min/max directly from PCM samples; memory stays
O(chunk + columns).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Optional

from .cache import INT32_MAX, INT32_MIN, LevelReader, cache_dir_for, select_level
from .wav import WavReader


@dataclass
class QueryResult:
    start_frame: int
    end_frame: int
    columns: int
    mode: str                      # "cache" | "raw"
    level: Optional[int]
    span: Optional[int]
    channels: int
    sample_rate: int
    sampwidth: int
    frames: int
    full_scale: float
    min_i: List[List[int]] = field(default_factory=list)
    max_i: List[List[int]] = field(default_factory=list)

    @property
    def duration_sec(self) -> float:
        return (self.end_frame - self.start_frame) / float(self.sample_rate)

    def normalized(self, digits: int = 6) -> List[dict]:
        """Per-channel ``{"min": [...], "max": [...]}`` in [-1, 1]."""
        scale = self.full_scale
        out = []
        for c in range(self.channels):
            out.append(
                {
                    "min": [round(v / scale, digits) for v in self.min_i[c]],
                    "max": [round(v / scale, digits) for v in self.max_i[c]],
                }
            )
        return out


def resolve_range(
    info,
    start_frame: Optional[int] = None,
    end_frame: Optional[int] = None,
    *,
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
) -> tuple[int, int]:
    if start_sec is not None:
        start_frame = int(round(float(start_sec) * info.sample_rate))
    if end_sec is not None:
        end_frame = int(round(float(end_sec) * info.sample_rate))
    if start_frame is None:
        start_frame = 0
    if end_frame is None:
        end_frame = info.frames
    start = max(0, min(int(start_frame), info.frames))
    end = max(0, min(int(end_frame), info.frames))
    if end <= start:
        raise ValueError(
            f"invalid query range frames [{start}, {end}) for "
            f"{info.frames}-frame file"
        )
    return start, end


def column_edges(start: int, end: int, columns: int) -> List[int]:
    """Integer absolute-frame edges; ``edges[columns] == end`` exactly."""
    length = end - start
    return [start + (length * i) // columns for i in range(columns + 1)]


def query_raw_exact(
    wav: WavReader,
    start: int,
    end: int,
    columns: int,
    chunk_frames: int = 16384,
) -> QueryResult:
    """Compute exact per-column min/max by streaming PCM chunks."""
    info = wav.info
    columns = max(1, min(int(columns), end - start))
    edges = column_edges(start, end, columns)
    ch = info.channels
    mins = [[INT32_MAX] * columns for _ in range(ch)]
    maxs = [[INT32_MIN] * columns for _ in range(ch)]

    frame = start
    while frame < end:
        chunk_end = min(end, frame + chunk_frames)
        raw = wav.read_raw_range(frame, chunk_end)
        if not raw:
            break
        arrays = wav.decode(raw)
        n = len(arrays[0]) if arrays else 0
        col = 0
        for j in range(n):
            abs_frame = frame + j
            while col < columns - 1 and abs_frame >= edges[col + 1]:
                col += 1
            for c in range(ch):
                v = arrays[c][j]
                if v < mins[c][col]:
                    mins[c][col] = v
                if v > maxs[c][col]:
                    maxs[c][col] = v
        frame += n if n else (chunk_end - frame)

    # Every column is non-empty because columns <= range length and edges are
    # strictly increasing; guard anyway with a neutral value.
    for c in range(ch):
        for i in range(columns):
            if mins[c][i] == INT32_MAX:
                mins[c][i] = 0
                maxs[c][i] = 0

    return QueryResult(
        start_frame=start,
        end_frame=end,
        columns=columns,
        mode="raw",
        level=None,
        span=None,
        channels=ch,
        sample_rate=info.sample_rate,
        sampwidth=info.sampwidth,
        frames=info.frames,
        full_scale=info.full_scale(),
        min_i=mins,
        max_i=maxs,
    )


def query_peaks(
    wav: WavReader,
    manifest: dict,
    start_frame: Optional[int] = None,
    end_frame: Optional[int] = None,
    *,
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
    columns: int = 1000,
    exact: bool = False,
    cache_dir: Optional[str] = None,
) -> QueryResult:
    """Query the pyramid (or raw PCM) for ``columns`` peak columns.

    See module docstring for the alignment / level-selection contract.
    """
    info = wav.info
    start, end = resolve_range(
        info, start_frame, end_frame, start_sec=start_sec, end_sec=end_sec
    )
    columns = max(1, int(columns))
    if columns > end - start:
        columns = end - start

    col_frames = (end - start) / float(columns)
    base = int(manifest["base_bucket"])

    if exact or col_frames < base:
        return query_raw_exact(wav, start, end, columns)

    level_index = select_level(manifest, col_frames)
    level_meta = manifest["levels"][level_index]
    span = int(level_meta["span"])
    ch = info.channels
    cd = cache_dir or cache_dir_for(info.path)

    b_lo = start // span
    b_hi = (end - 1) // span
    edges = column_edges(start, end, columns)

    mins = [[INT32_MAX] * columns for _ in range(ch)]
    maxs = [[INT32_MIN] * columns for _ in range(ch)]

    with LevelReader(cd, level_meta) as reader:
        values = reader.read_buckets(b_lo, b_hi + 1)

    col = 0
    loaded = b_hi - b_lo + 1
    for k in range(loaded):
        bucket = b_lo + k
        rep = bucket * span  # absolute start frame of the bucket
        if rep <= start:
            col = 0
        else:
            while col < columns - 1 and edges[col + 1] <= rep:
                col += 1
        record = k * ch * 2
        for c in range(ch):
            lo = values[record + 2 * c]
            hi = values[record + 2 * c + 1]
            if lo < mins[c][col]:
                mins[c][col] = lo
            if hi > maxs[c][col]:
                maxs[c][col] = hi

    for c in range(ch):
        for i in range(columns):
            if mins[c][i] == INT32_MAX:
                # Defensive: should be unreachable (column width >= span).
                mins[c][i] = 0
                maxs[c][i] = 0

    return QueryResult(
        start_frame=start,
        end_frame=end,
        columns=columns,
        mode="cache",
        level=level_index,
        span=span,
        channels=ch,
        sample_rate=info.sample_rate,
        sampwidth=info.sampwidth,
        frames=info.frames,
        full_scale=info.full_scale(),
        min_i=mins,
        max_i=maxs,
    )
