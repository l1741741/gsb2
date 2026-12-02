"""Multi-level waveform cache format and range queries.

Layout (a directory named ``<wav>.wavecache`` by default)::

    manifest.json            # source signature + per-level checksums (last written)
    levels/
        level_00.bin         # bucket width = base_bucket_frames
        level_01.bin         # bucket width = base * 2
        ...

Each ``level_XX.bin`` starts with a fixed 44-byte header followed by fixed
stride records.  Record ``b`` covers the absolute, origin-anchored frame
range ``[b * width, min((b + 1) * width, total_frames))``.  Every record
stores per channel ``(min, max)`` as float32 normalized values.  Min/max
aggregation is what keeps a one-sample spike visible at every zoom level
(averaging would erase it).

All levels share the same frame-zero grid and widths double, so grids are
nested: switching level at the same time position never shifts the region.
"""

from __future__ import annotations

import json
import os
import struct
from dataclasses import dataclass, field
from typing import Iterator

from .wavio import WavError, WavReader, hash_file_sha256, minmax_per_channel

MAGIC = b"WVC1"
FORMAT_NAME = "wavecache/1"
VERSION = 1
MANIFEST_NAME = "manifest.json"
LEVELS_DIR = "levels"

# Header: magic, version, level index, channels, sample rate,
# total frames, bucket width (frames), bucket count, record stride (bytes).
HEADER_STRUCT = struct.Struct("<4sHHIIQQQI")
HEADER_SIZE = HEADER_STRUCT.size  # 44 bytes
RECORD_FLOAT_STRUCT = struct.Struct("<f")

# Hard safety cap for server/query callers; the library itself can be called
# with any pixels value.
MAX_QUERY_PIXELS = 4096


class CacheError(Exception):
    """Base class for cache problems."""


class CacheInvalid(CacheError):
    """The cache directory is incomplete, corrupt, or checksum-mismatched."""


class SourceChanged(CacheInvalid):
    """The source WAV no longer matches the signature stored in the manifest."""


@dataclass(frozen=True)
class Point:
    """One tiled envelope segment in absolute frame coordinates."""

    t0: int
    t1: int
    lo: tuple[float, ...]
    hi: tuple[float, ...]
    exact: bool  # True iff min/max were computed from PCM for this exact range

    def to_dict(self) -> dict:
        return {
            "t0": self.t0,
            "t1": self.t1,
            "min": [round(float(v), 9) for v in self.lo],
            "max": [round(float(v), 9) for v in self.hi],
            "exact": self.exact,
        }


@dataclass(frozen=True)
class Envelope:
    start_frame: int
    end_frame: int
    sample_rate: int
    channels: int
    total_frames: int
    level: int | None  # None => deep zoom served directly from PCM
    bucket_frames: int | None
    points: list[Point] = field(default_factory=list)
    edges_exact: bool = True
    source_path: str = ""

    def to_dict(self) -> dict:
        return {
            "format": FORMAT_NAME,
            "source_path": self.source_path,
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "total_frames": self.total_frames,
            "start_frame": self.start_frame,
            "end_frame": self.end_frame,
            "level": self.level,
            "bucket_frames": self.bucket_frames,
            "edges_exact": self.edges_exact,
            "points": [p.to_dict() for p in self.points],
        }


def cache_dir_for(wav_path: str, cache_dir: str | None = None) -> str:
    """Default cache location: sibling directory ``<wav>.wavecache``."""
    if cache_dir:
        return os.path.abspath(cache_dir)
    return os.path.abspath(wav_path) + ".wavecache"


def level_relpath(level: int) -> str:
    return os.path.join(LEVELS_DIR, f"level_{level:02d}.bin")


def pack_header(
    *,
    level: int,
    channels: int,
    sample_rate: int,
    total_frames: int,
    bucket_frames: int,
    bucket_count: int,
) -> bytes:
    return HEADER_STRUCT.pack(
        MAGIC,
        VERSION,
        level,
        channels,
        sample_rate,
        total_frames,
        bucket_frames,
        bucket_count,
        channels * 8,  # 2 float32 (min, max) per channel
    )


def unpack_header(buf: bytes) -> dict:
    if len(buf) < HEADER_SIZE:
        raise CacheInvalid("level file header is truncated")
    magic, version, level, channels, rate, total, width, count, stride = (
        HEADER_STRUCT.unpack(buf[:HEADER_SIZE])
    )
    if magic != MAGIC:
        raise CacheInvalid(f"bad level magic {magic!r}")
    if version != VERSION:
        raise CacheInvalid(f"unsupported level version {version}")
    if stride != channels * 8:
        raise CacheInvalid("level record stride does not match channel count")
    return {
        "level": level,
        "channels": channels,
        "sample_rate": rate,
        "total_frames": total,
        "bucket_frames": width,
        "bucket_count": count,
        "stride": stride,
    }


def pack_record(channels: int, lo: list[float], hi: list[float]) -> bytes:
    values: list[float] = []
    for c in range(channels):
        values.append(float(lo[c]))
        values.append(float(hi[c]))
    return struct.pack(f"<{2 * channels}f", *values)


def iter_level_records(path: str, channels: int, batch_records: int = 4096) -> Iterator[tuple[tuple[float, ...], tuple[float, ...]]]:
    """Stream all records of a level file as ``(lo, hi)`` tuples."""
    stride = channels * 8
    rec_struct = struct.Struct(f"<{2 * channels}f")
    with open(path, "rb") as fh:
        header = unpack_header(fh.read(HEADER_SIZE))
        if header["channels"] != channels:
            raise CacheInvalid("channel count mismatch in level file")
        while True:
            block = fh.read(batch_records * stride)
            if not block:
                break
            if len(block) % stride:
                raise CacheInvalid(f"level file {path} ends mid-record (half-written?)")
            n = len(block) // stride
            for i in range(n):
                vals = rec_struct.unpack_from(block, i * stride)
                lo = tuple(vals[2 * c] for c in range(channels))
                hi = tuple(vals[2 * c + 1] for c in range(channels))
                yield lo, hi


@dataclass
class CacheStore:
    """Loaded manifest + verified level layout; queries are range reads."""

    cache_dir: str
    manifest: dict

    # ---- loading / verification ---------------------------------------

    @classmethod
    def open(
        cls,
        wav_path: str | None = None,
        cache_dir: str | None = None,
        *,
        verify_checksums: bool = True,
    ) -> "CacheStore":
        target = cache_dir_for(wav_path or "", cache_dir) if cache_dir or wav_path else None
        if target is None:
            raise CacheError("either wav_path or cache_dir is required")
        manifest_path = os.path.join(target, MANIFEST_NAME)
        if not os.path.isfile(manifest_path):
            raise CacheInvalid(f"manifest not found: {manifest_path} (cache missing or half-written)")
        try:
            with open(manifest_path, "r", encoding="utf-8") as fh:
                manifest = json.load(fh)
        except (OSError, json.JSONDecodeError) as exc:
            raise CacheInvalid(f"cannot read manifest {manifest_path}: {exc}") from exc

        if manifest.get("format") != FORMAT_NAME:
            raise CacheInvalid(f"unknown cache format: {manifest.get('format')!r}")
        store = cls(cache_dir=target, manifest=manifest)
        store.validate_layout(verify_checksums=verify_checksums)
        return store

    def _level_path(self, rel: str) -> str:
        # Defend against manifest path tricks even though we write it ourselves.
        full = os.path.abspath(os.path.join(self.cache_dir, rel))
        if os.path.commonpath([full, self.cache_dir]) != self.cache_dir:
            raise CacheInvalid(f"level path escapes cache dir: {rel}")
        return full

    def validate_layout(self, *, verify_checksums: bool = True) -> None:
        """Check every level header, exact file size and optional SHA-256."""
        ch = int(self.manifest["channels"])
        total = int(self.manifest["total_frames"])
        for meta in self.manifest.get("levels", []):
            path = self._level_path(meta["file"])
            if not os.path.isfile(path):
                raise CacheInvalid(f"level file missing: {meta['file']}")
            try:
                with open(path, "rb") as fh:
                    header = unpack_header(fh.read(HEADER_SIZE))
            except OSError as exc:
                raise CacheInvalid(f"cannot read level {meta['file']}: {exc}") from exc

            width = int(meta["bucket_frames"])
            count = int(meta["buckets"])
            expected_count = (total + width - 1) // width
            if (
                header["level"] != int(meta["level"])
                or header["bucket_frames"] != width
                or header["bucket_count"] != count
                or header["total_frames"] != total
                or header["channels"] != ch
                or count != expected_count
            ):
                raise CacheInvalid(f"level header/manifest mismatch for {meta['file']}")

            expected_size = HEADER_SIZE + count * (ch * 8)
            actual_size = os.path.getsize(path)
            if actual_size != expected_size:
                raise CacheInvalid(
                    f"level {meta['file']} size {actual_size} != expected {expected_size} "
                    f"(truncated or half-written cache)"
                )
            if int(meta.get("bytes", -1)) != actual_size:
                raise CacheInvalid(f"manifest byte size mismatch for {meta['file']}")
            if verify_checksums:
                actual_hash = hash_file_sha256(path)
                if actual_hash != meta.get("sha256"):
                    raise CacheInvalid(
                        f"checksum mismatch for {meta['file']} "
                        f"(cache file corrupted or only partially written)"
                    )

    # ---- source freshness ---------------------------------------------

    @property
    def wav_path(self) -> str:
        return str(self.manifest["source"]["path"])

    def check_source(self) -> None:
        """Cheap stat-based invalidation (size + nanosecond mtime + inode)."""
        src = self.manifest["source"]
        path = str(src["path"])
        try:
            st = os.stat(path)
        except OSError as exc:
            raise SourceChanged(f"source WAV is gone: {path} ({exc})") from exc
        if (
            st.st_size != int(src["size"])
            or st.st_mtime_ns != int(src["mtime_ns"])
            or st.st_ino != int(src.get("ino", -1))
        ):
            raise SourceChanged(
                f"source WAV changed since cache was built: {path} "
                f"(recorded size={src['size']}, mtime_ns={src['mtime_ns']}; "
                f"now size={st.st_size}, mtime_ns={st.st_mtime_ns})"
            )

    def verify_source_hash(self) -> bool:
        """Strong invalidation: re-stream the whole source and compare SHA-256."""
        src = self.manifest["source"]
        actual = hash_file_sha256(str(src["path"]))
        if actual != src.get("sha256"):
            raise SourceChanged(
                f"source WAV content hash mismatch: {src['path']} "
                f"(recorded {src.get('sha256')}, actual {actual})"
            )
        return True

    # ---- query --------------------------------------------------------

    def select_level(self, span_frames: int, pixels: int) -> dict | None:
        """Pick the coarsest level whose bucket width fits ``span/pixels``.

        Integer arithmetic keeps the choice exact: level width ``w`` is
        selected when ``w * pixels <= span``.  If even the base width does
        not fit, return ``None`` and the caller reads PCM directly.
        """
        if pixels < 1:
            pixels = 1
        chosen: dict | None = None
        for meta in self.manifest["levels"]:  # ascending bucket width
            width = int(meta["bucket_frames"])
            if width * pixels <= span_frames:
                chosen = meta
            else:
                break
        return chosen

    def _read_records(self, meta: dict, b0: int, b1: int) -> list[tuple[list[float], list[float]]]:
        ch = int(self.manifest["channels"])
        stride = ch * 8
        path = self._level_path(meta["file"])
        rec_struct = struct.Struct(f"<{2 * ch}f")
        count = b1 - b0 + 1
        with open(path, "rb") as fh:
            fh.seek(HEADER_SIZE + b0 * stride)
            block = fh.read(count * stride)
        if len(block) != count * stride:
            raise CacheInvalid(
                f"short read of {meta['file']} buckets [{b0}, {b1}]: "
                f"got {len(block)} bytes, expected {count * stride}"
            )
        records: list[tuple[list[float], list[float]]] = []
        for i in range(count):
            vals = rec_struct.unpack_from(block, i * stride)
            lo = [vals[2 * c] for c in range(ch)]
            hi = [vals[2 * c + 1] for c in range(ch)]
            records.append((lo, hi))
        return records

    def query(
        self,
        start_frame: int,
        end_frame: int,
        pixels: int = 1200,
        *,
        exact_edges: bool = True,
        check_source: bool = True,
        reader: WavReader | None = None,
    ) -> Envelope:
        """Return a tiled min/max envelope for an absolute frame interval.

        The returned points tile ``[start_frame, end_frame)`` exactly.
        Interior points come from the pyramid; the two buckets touched by
        non-aligned edges (and every point in deep-zoom mode) are computed
        exactly from the PCM when the source is readable.
        """
        if check_source:
            self.check_source()

        total = int(self.manifest["total_frames"])
        ch = int(self.manifest["channels"])
        rate = int(self.manifest["sample_rate"])
        start = int(start_frame)
        end = int(end_frame)
        if not (0 <= start < end <= total):
            raise ValueError(
                f"interval [{start}, {end}) invalid for total_frames={total}"
            )
        pixels = max(1, min(int(pixels), MAX_QUERY_PIXELS))
        span = end - start

        level_meta = self.select_level(span, pixels)

        if level_meta is None:
            points = self._raw_binned(start, end, pixels, ch, reader=reader)
            return Envelope(
                start, end, rate, ch, total, None, None,
                points=points, edges_exact=True, source_path=self.wav_path,
            )

        width = int(level_meta["bucket_frames"])
        level = int(level_meta["level"])
        b0 = start // width
        b1 = (end - 1) // width
        records = self._read_records(level_meta, b0, b1)

        points: list[Point] = []
        for i, bucket in enumerate(range(b0, b1 + 1)):
            t0 = bucket * width
            t1 = min(t0 + width, total)
            lo, hi = records[i]
            points.append(Point(t0, t1, tuple(lo), tuple(hi), exact=False))

        edges_exact = True
        if exact_edges:
            edge_jobs: list[tuple[int, int, int]] = []  # (point index, seg start, seg end)
            if b0 == b1:
                p = points[0]
                if start > p.t0 or end < p.t1:
                    edge_jobs.append((0, start, end))
            else:
                p_left = points[0]
                if start > p_left.t0:
                    edge_jobs.append((0, start, min(end, p_left.t1)))
                p_right = points[-1]
                if end < p_right.t1:
                    edge_jobs.append((len(points) - 1, max(start, p_right.t0), end))

            if edge_jobs:
                own_reader = reader is None
                r = reader
                try:
                    if r is None:
                        r = WavReader(self.wav_path)
                    for idx, seg_start, seg_end in edge_jobs:
                        samples = r.read_frames(seg_start, seg_end - seg_start)
                        lo, hi = minmax_per_channel(samples, ch)
                        points[idx] = Point(
                            seg_start, seg_end, tuple(lo), tuple(hi), exact=True
                        )
                except (OSError, WavError, CacheError):
                    # Source unavailable: keep the bucket-granular envelope
                    # rather than failing the whole view; flag the downgrade.
                    edges_exact = False
                finally:
                    if own_reader and r is not None:
                        r.close()

        return Envelope(
            start, end, rate, ch, total, level, width,
            points=points, edges_exact=edges_exact, source_path=self.wav_path,
        )

    def _raw_binned(
        self,
        start: int,
        end: int,
        pixels: int,
        channels: int,
        *,
        reader: WavReader | None,
        chunk_frames: int = 65536,
    ) -> list[Point]:
        """Deep-zoom path: exact min/max over ``pixels`` proportional bins.

        The range is streamed in chunks so even a long deep-zoom window is
        bounded by the chunk size (and selection guarantees this path only
        runs for windows narrower than ``base_width * pixels``).
        """
        span = end - start
        # Never create empty bins: at most one bin per frame.  This keeps
        # every returned segment non-empty (no +/-inf accumulators).
        bin_count = max(1, min(int(pixels), span))
        # Ceiling edges are the exact boundaries of the floor index formula
        # ``idx = (frame-start)*bin_count // span``, so accumulation and the
        # returned [t0, t1) ranges agree frame-for-frame.
        edges = [
            start + (span * k + bin_count - 1) // bin_count
            for k in range(bin_count + 1)
        ]
        edges[bin_count] = end
        lo = [[float("inf")] * channels for _ in range(bin_count)]
        hi = [[float("-inf")] * channels for _ in range(bin_count)]

        own_reader = reader is None
        r = reader if reader is not None else WavReader(self.wav_path)
        try:
            for frame_offset, samples in r.iter_chunks(chunk_frames, start, end):
                nframes = len(samples) // channels
                for i in range(nframes):
                    frame = frame_offset + i
                    bin_idx = ((frame - start) * bin_count) // span
                    if bin_idx >= bin_count:
                        bin_idx = bin_count - 1
                    base = i * channels
                    for c in range(channels):
                        v = samples[base + c]
                        if v < lo[bin_idx][c]:
                            lo[bin_idx][c] = v
                        if v > hi[bin_idx][c]:
                            hi[bin_idx][c] = v
        finally:
            if own_reader:
                r.close()

        return [
            Point(edges[k], edges[k + 1], tuple(lo[k]), tuple(hi[k]), exact=True)
            for k in range(bin_count)
        ]
