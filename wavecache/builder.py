"""Offline multi-level cache builder.

Memory discipline
-----------------
* The source WAV is streamed in frame chunks (default 65536 frames); the
  decoded chunk is the only large audio buffer.
* Level 0 buckets are computed straight from each chunk with strided
  ``array`` min/max; chunks are aligned to the base bucket width so bucket
  boundaries never need cross-chunk carry state.
* Every coarser level is produced by streaming the previous level's fixed
  stride records and grouping pairs (last group may be partial -> tail is
  kept, never dropped).
* Level files are written in buffered binary form; the manifest (with source
  SHA-256 and per-level SHA-256/sizes) is written last into a temp directory
  and atomically swapped into place.  A crashed/interrupted build leaves
  either the old cache untouched or a ``*.tmp-*`` directory that the loader
  never reads.
"""

from __future__ import annotations

import json
import os
import shutil
import struct
import tempfile
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone

from .wavio import WavReader, WavInfo, hash_file_sha256, read_wav_info
from .store import (
    FORMAT_NAME,
    HEADER_SIZE,
    LEVELS_DIR,
    MANIFEST_NAME,
    CacheStore,
    cache_dir_for,
    pack_header,
)

DEFAULT_BASE_BUCKET_FRAMES = 128
DEFAULT_CHUNK_FRAMES = 65536
DEFAULT_MAX_LEVELS = 12
# Stop doubling once the coarsest level has at most this many buckets.
COARSE_BUCKET_TARGET = 64


@dataclass
class BuildResult:
    cache_dir: str
    wav_path: str
    total_frames: int
    sample_rate: int
    channels: int
    source_sha256: str
    levels: list[dict] = field(default_factory=list)
    elapsed_seconds: float = 0.0
    reused: bool = False


def _fsync_dir(path: str) -> None:
    try:
        fd = os.open(path, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        # Some platforms/filesystems do not support directory fsync; the
        # checksum + atomic rename design still detects partial caches.
        pass


def _write_level0(
    wav_path: str,
    info: WavInfo,
    out_path: str,
    width: int,
    chunk_frames: int,
) -> int:
    """Build the finest level directly from PCM chunks. Returns bucket count."""
    channels = info.channels
    expected_buckets = (info.total_frames + width - 1) // width
    # Align read chunks to bucket boundaries; never read less than one bucket.
    read_chunk = max(width, (chunk_frames // width) * width)

    rec_struct = struct.Struct(f"<{2 * channels}f")
    written = 0
    with open(out_path, "wb", buffering=1 << 20) as out, WavReader(wav_path) as reader:
        out.write(
            pack_header(
                level=0,
                channels=channels,
                sample_rate=info.sample_rate,
                total_frames=info.total_frames,
                bucket_frames=width,
                bucket_count=expected_buckets,
            )
        )
        for _offset, samples in reader.iter_chunks(read_chunk):
            nframes = len(samples) // channels
            full_groups = nframes // width
            for g in range(full_groups):
                frame_start = g * width
                lo = []
                hi = []
                for c in range(channels):
                    seg = samples[
                        (frame_start * channels + c) :
                        ((frame_start + width) * channels + c) :
                        channels
                    ]
                    lo.append(min(seg))
                    hi.append(max(seg))
                out.write(rec_struct.pack(*_interleave(lo, hi, channels)))
                written += 1
            remainder = nframes - full_groups * width
            if remainder:
                # This only happens for the final (tail) chunk: emit the
                # incomplete last bucket instead of discarding it.
                frame_start = full_groups * width
                lo = []
                hi = []
                for c in range(channels):
                    seg = samples[
                        (frame_start * channels + c) :
                        (nframes * channels + c) :
                        channels
                    ]
                    lo.append(min(seg))
                    hi.append(max(seg))
                out.write(rec_struct.pack(*_interleave(lo, hi, channels)))
                written += 1
        out.flush()
        os.fsync(out.fileno())

    if written != expected_buckets:
        raise RuntimeError(
            f"level 0 bucket count mismatch: wrote {written}, expected {expected_buckets}"
        )
    return written


def _interleave(lo: list[float], hi: list[float], channels: int) -> list[float]:
    values: list[float] = []
    for c in range(channels):
        values.append(lo[c])
        values.append(hi[c])
    return values


def _aggregate_level(
    prev_path: str,
    out_path: str,
    *,
    level: int,
    channels: int,
    sample_rate: int,
    total_frames: int,
    new_width: int,
    group_size: int,
) -> int:
    """Aggregate ``group_size`` previous-level buckets into one new bucket.

    Min of mins / max of maxes preserves spikes.  A trailing partial group
    (fewer than ``group_size`` children) is still written.
    """
    prev_stride = channels * 8
    rec_struct = struct.Struct(f"<{2 * channels}f")
    new_count = (total_frames + new_width - 1) // new_width

    with open(prev_path, "rb") as pin, open(out_path, "wb", buffering=1 << 20) as out:
        prev_header = pin.read(HEADER_SIZE)
        if len(prev_header) < HEADER_SIZE:
            raise RuntimeError(f"truncated previous level: {prev_path}")
        out.write(
            pack_header(
                level=level,
                channels=channels,
                sample_rate=sample_rate,
                total_frames=total_frames,
                bucket_frames=new_width,
                bucket_count=new_count,
            )
        )

        group_lo = [float("inf")] * channels
        group_hi = [float("-inf")] * channels
        in_group = 0
        written = 0
        batch = 8192
        while True:
            block = pin.read(batch * prev_stride)
            if not block:
                break
            if len(block) % prev_stride:
                raise RuntimeError(f"{prev_path} ends mid-record")
            nrec = len(block) // prev_stride
            for i in range(nrec):
                vals = rec_struct.unpack_from(block, i * prev_stride)
                for c in range(channels):
                    mn = vals[2 * c]
                    mx = vals[2 * c + 1]
                    if mn < group_lo[c]:
                        group_lo[c] = mn
                    if mx > group_hi[c]:
                        group_hi[c] = mx
                in_group += 1
                if in_group == group_size:
                    out.write(rec_struct.pack(*_interleave(group_lo, group_hi, channels)))
                    written += 1
                    group_lo = [float("inf")] * channels
                    group_hi = [float("-inf")] * channels
                    in_group = 0

        if in_group:  # partial trailing group -> tail bucket preserved
            out.write(rec_struct.pack(*_interleave(group_lo, group_hi, channels)))
            written += 1

        out.flush()
        os.fsync(out.fileno())

    if written != new_count:
        raise RuntimeError(
            f"level {level} bucket count mismatch: wrote {written}, expected {new_count}"
        )
    return written


def build_cache(
    wav_path: str,
    cache_dir: str | None = None,
    *,
    base_bucket_frames: int = DEFAULT_BASE_BUCKET_FRAMES,
    chunk_frames: int = DEFAULT_CHUNK_FRAMES,
    max_levels: int = DEFAULT_MAX_LEVELS,
    progress=None,
) -> BuildResult:
    """Build (or atomically replace) the pyramid cache for ``wav_path``."""
    started = time.monotonic()
    wav_path = os.path.abspath(wav_path)
    if not os.path.isfile(wav_path):
        raise FileNotFoundError(f"WAV not found: {wav_path}")
    if base_bucket_frames < 1:
        raise ValueError("base_bucket_frames must be >= 1")
    if chunk_frames < 1:
        raise ValueError("chunk_frames must be >= 1")
    if max_levels < 1:
        raise ValueError("max_levels must be >= 1")

    info = read_wav_info(wav_path)
    target = cache_dir_for(wav_path, cache_dir)
    parent = os.path.dirname(target) or "."
    os.makedirs(parent, exist_ok=True)

    def log(msg: str) -> None:
        if progress is not None:
            progress(msg)

    # Source signature is computed by a separate streaming pass; the builder
    # itself only touches chunk-sized audio buffers.
    log(f"hashing source {wav_path}")
    source_sha = hash_file_sha256(wav_path)
    st = os.stat(wav_path)

    tmp_dir = tempfile.mkdtemp(prefix=f".{os.path.basename(target)}.tmp-", dir=parent)
    levels_tmp = os.path.join(tmp_dir, LEVELS_DIR)
    os.makedirs(levels_tmp)

    level_metas: list[dict] = []
    try:
        widths = [base_bucket_frames]
        level_files: list[str] = []

        l0_name = "level_00.bin"
        l0_path = os.path.join(levels_tmp, l0_name)
        log(f"building level 0: width={base_bucket_frames} frames")
        count0 = _write_level0(wav_path, info, l0_path, base_bucket_frames, chunk_frames)
        level_files.append(l0_path)

        prev_path = l0_path
        prev_width = base_bucket_frames
        for level in range(1, max_levels):
            new_width = prev_width * 2
            name = f"level_{level:02d}.bin"
            path = os.path.join(levels_tmp, name)
            log(f"building level {level}: width={new_width} frames")
            _aggregate_level(
                prev_path,
                path,
                level=level,
                channels=info.channels,
                sample_rate=info.sample_rate,
                total_frames=info.total_frames,
                new_width=new_width,
                group_size=2,
            )
            widths.append(new_width)
            level_files.append(path)
            prev_path = path
            prev_width = new_width
            bucket_count = (info.total_frames + new_width - 1) // new_width
            if bucket_count <= COARSE_BUCKET_TARGET:
                break

        for level, (width, path) in enumerate(zip(widths, level_files)):
            digest = hash_file_sha256(path)
            size = os.path.getsize(path)
            level_metas.append(
                {
                    "level": level,
                    "file": level_relpath_name(level),
                    "bucket_frames": width,
                    "buckets": (info.total_frames + width - 1) // width,
                    "bytes": size,
                    "sha256": digest,
                }
            )

        manifest = {
            "format": FORMAT_NAME,
            "created_utc": datetime.now(timezone.utc).isoformat(),
            "tool": "wavecache",
            "source": {
                "path": info.path,
                "size": st.st_size,
                "mtime_ns": st.st_mtime_ns,
                "ino": st.st_ino,
                "sha256": source_sha,
            },
            "sample_rate": info.sample_rate,
            "channels": info.channels,
            "bits_per_sample": info.bits_per_sample,
            "encoding": info.encoding,
            "total_frames": info.total_frames,
            "base_bucket_frames": base_bucket_frames,
            "chunk_frames": chunk_frames,
            "levels": level_metas,
        }
        manifest_tmp = os.path.join(tmp_dir, MANIFEST_NAME)
        with open(manifest_tmp, "w", encoding="utf-8") as fh:
            json.dump(manifest, fh, indent=2, sort_keys=True)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        _fsync_dir(tmp_dir)

        # Atomic-ish publish: move any previous cache aside, move the complete
        # new cache in, then remove the old one.  A crash in the small window
        # leaves target missing (loader reports "manifest not found") or the
        # old cache under ``target.old``; never a half-written live cache.
        backup = target + ".old"
        if os.path.exists(backup):
            shutil.rmtree(backup, ignore_errors=True)
        if os.path.exists(target):
            os.rename(target, backup)
        os.rename(tmp_dir, target)
        _fsync_dir(parent)
        if os.path.exists(backup):
            shutil.rmtree(backup, ignore_errors=True)
    except BaseException:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise

    elapsed = time.monotonic() - started
    log(f"cache ready at {target} ({len(level_metas)} levels, {elapsed:.2f}s)")
    return BuildResult(
        cache_dir=target,
        wav_path=wav_path,
        total_frames=info.total_frames,
        sample_rate=info.sample_rate,
        channels=info.channels,
        source_sha256=source_sha,
        levels=level_metas,
        elapsed_seconds=elapsed,
    )


def level_relpath_name(level: int) -> str:
    return os.path.join(LEVELS_DIR, f"level_{level:02d}.bin")


def ensure_cache(
    wav_path: str,
    cache_dir: str | None = None,
    *,
    force: bool = False,
    **build_kwargs,
) -> tuple[CacheStore, bool]:
    """Return ``(store, rebuilt)``, building only when missing/invalid/stale."""
    target = cache_dir_for(wav_path, cache_dir)
    if not force and os.path.isfile(os.path.join(target, MANIFEST_NAME)):
        try:
            store = CacheStore.open(cache_dir=target, verify_checksums=True)
            store.check_source()
            return store, False
        except Exception:
            # Any invalidity -> rebuild from the current source.
            pass
    build_cache(wav_path, target, **build_kwargs)
    store = CacheStore.open(cache_dir=target, verify_checksums=True)
    return store, True
