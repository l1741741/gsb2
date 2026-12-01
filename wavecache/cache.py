"""Multi-level min/max waveform cache.

Disk layout (a sidecar directory next to the source WAV)::

    <name>.wav.wavecache/
        manifest.json      # written LAST, describes every level + hashes
        level_00.bin       # finest level: bucket = base_bucket frames
        level_01.bin       # each level doubles the bucket span
        ...

Each ``level_XX.bin`` starts with a fixed 32-byte header and then stores
bucket-major records::

    for bucket b:
        for channel c:
            int32 LE min, int32 LE max

Aggregating a parent bucket from its two children uses min-of-mins and
max-of-maxs, which is exact for the union of frames: a one-sample spike
survives at every coarseness. The final bucket of every level is emitted even
when it covers fewer frames than the span (the "tail is not dropped" rule).

Failure handling
----------------
* Builds stream the WAV in chunks and roll levels up from the previous level
  in bounded batches; peak memory is governed by ``chunk_frames``.
* All files are written inside a private staging directory; the staging
  directory is atomically renamed into place (with backup/rollback of an
  existing cache). Readers only ever see a complete cache.
* :func:`validate_cache` re-checks the source SHA-256, source stat, WAV
  header parameters, and every level file's size/SHA-256/header. A changed
  source, a truncated level file, or a half-written manifest raises
  :class:`CacheInvalid`; callers must not return cached results.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import struct
import tempfile
import time
from array import array
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, List, Optional

from .wav import WavReader, hash_file

FORMAT_NAME = "wavecache"
FORMAT_VERSION = 1
CACHE_SUFFIX = ".wavecache"

MAGIC = b"WVC1"
# magic(4s) version(H) level(H) channels(H) span(I) buckets(Q) reserved(10x)
HEADER_STRUCT = struct.Struct("<4sHHHIQ10x")
HEADER_SIZE = HEADER_STRUCT.size  # 32

INT32_MAX = (1 << 31) - 1
INT32_MIN = -(1 << 31)


class CacheError(RuntimeError):
    """Base class for cache problems."""


class CacheMissing(CacheError):
    """No cache directory / manifest exists yet."""


class CacheInvalid(CacheError):
    """The cache exists but cannot be trusted (stale source or partial write)."""


@dataclass
class BuildResult:
    cache_dir: Path
    manifest: dict
    source_sha256: str
    elapsed_sec: float


def cache_dir_for(wav_path: str | os.PathLike[str]) -> Path:
    """Default sidecar cache directory: ``<abspath-of-wav>.wavecache``."""
    return Path(str(Path(wav_path).resolve()) + CACHE_SUFFIX)


def _fsync_dir(path: Path) -> None:
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _read_exact(f, size: int) -> bytes:
    chunks = []
    remaining = size
    while remaining > 0:
        chunk = f.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _finalize_level(path: Path, index: int, span: int, buckets: int,
                    channels: int) -> Dict[str, object]:
    st = path.stat()
    digest = hash_file(path)
    with open(path, "rb") as f:
        header = f.read(HEADER_SIZE)
    if len(header) != HEADER_SIZE:
        raise CacheInvalid(f"level file {path.name} header truncated")
    magic, version, lvl, ch, hspan, hbuckets = HEADER_STRUCT.unpack(header)
    if magic != MAGIC or version != FORMAT_VERSION or lvl != index:
        raise CacheInvalid(f"level file {path.name} has bad header identity")
    if ch != channels or hspan != span or hbuckets != buckets:
        raise CacheInvalid(f"level file {path.name} header disagrees with build")
    return {
        "index": index,
        "span": span,
        "buckets": buckets,
        "channels": channels,
        "file": path.name,
        "size": st.st_size,
        "sha256": digest,
    }


class _Level0Aggregator:
    """Consumes decoded chunks and streams level-0 bucket records to a file."""

    def __init__(self, out, channels: int, base_bucket: int):
        self.out = out
        self.ch = channels
        self.base = base_bucket
        self.cur_bucket = -1
        self.mn = [INT32_MAX] * channels
        self.mx = [INT32_MIN] * channels
        self.records_written = 0

    def add_chunk(self, arrays: List[array], pos: int) -> None:
        ch = self.ch
        n = len(arrays[0])
        i = 0
        while i < n:
            abs_frame = pos + i
            bucket = abs_frame // self.base
            if bucket != self.cur_bucket:
                self._flush()
                self.cur_bucket = bucket
                self.mn = [INT32_MAX] * ch
                self.mx = [INT32_MIN] * ch
            block_end = (bucket + 1) * self.base
            take = min(n - i, block_end - abs_frame)
            for c in range(ch):
                seg = arrays[c][i:i + take]
                lo = min(seg)
                hi = max(seg)
                if lo < self.mn[c]:
                    self.mn[c] = lo
                if hi > self.mx[c]:
                    self.mx[c] = hi
            i += take

    def _flush(self) -> None:
        if self.cur_bucket < 0:
            return
        record = b"".join(
            struct.pack("<ii", self.mn[c], self.mx[c]) for c in range(self.ch)
        )
        self.out.write(record)
        self.records_written += 1

    def finish(self) -> int:
        self._flush()
        return self.records_written


def _roll_up(prev_path: Path, prev_meta: dict, out_path: Path,
             level_index: int, span: int, channels: int) -> int:
    """Build one coarser level by pairing child buckets (tail may have 1)."""
    prev_buckets = int(prev_meta["buckets"])
    parent_buckets = (prev_buckets + 1) // 2
    child_block_bytes = channels * 8  # one child bucket: ch * (min,max) int32
    swap = sys_byteorder_big()
    with open(out_path, "wb") as out, open(prev_path, "rb") as pin:
        out.write(
            HEADER_STRUCT.pack(
                MAGIC, FORMAT_VERSION, level_index, channels, span, parent_buckets
            )
        )
        pin.seek(HEADER_SIZE)
        for parent in range(parent_buckets):
            mn = [INT32_MAX] * channels
            mx = [INT32_MIN] * channels
            for child in (2 * parent, 2 * parent + 1):
                if child >= prev_buckets:
                    break  # odd tail: last parent has a single child
                blob = _read_exact(pin, child_block_bytes)
                if len(blob) < child_block_bytes:
                    raise CacheInvalid(
                        f"{prev_path.name}: truncated child bucket at {child}"
                    )
                vals = array("i")
                vals.frombytes(blob)
                if swap:
                    vals.byteswap()
                for c in range(channels):
                    lo = vals[2 * c]
                    hi = vals[2 * c + 1]
                    if lo < mn[c]:
                        mn[c] = lo
                    if hi > mx[c]:
                        mx[c] = hi
            out.write(
                b"".join(struct.pack("<ii", mn[c], mx[c]) for c in range(channels))
            )
        out.flush()
        os.fsync(out.fileno())
    return parent_buckets


def sys_byteorder_big() -> bool:
    import sys

    return sys.byteorder != "little"


def build_cache(
    wav_path: str | os.PathLike[str],
    cache_dir: str | os.PathLike[str] | None = None,
    *,
    base_bucket: int = 128,
    chunk_frames: int = 16384,
    progress: Optional[Callable[[str, int, int], None]] = None,
) -> BuildResult:
    """Build (or atomically replace) the pyramid cache for ``wav_path``.

    Parameters
    ----------
    base_bucket:
        Frames per bucket at the finest level. Coarser levels double it.
    chunk_frames:
        Maximum frames decoded per streaming chunk. Working memory is O of
        this plus a handful of bucket accumulators.
    progress:
        Optional callback ``(stage, done, total)`` for CLI reporting.
    """
    if not isinstance(base_bucket, int) or base_bucket < 1:
        raise ValueError("base_bucket must be a positive integer")
    if not isinstance(chunk_frames, int) or chunk_frames < 1:
        raise ValueError("chunk_frames must be a positive integer")

    started = time.monotonic()
    wav_path = Path(wav_path)
    if not wav_path.is_file():
        raise FileNotFoundError(f"WAV not found: {wav_path}")

    with WavReader(wav_path) as reader:
        info = reader.info
        cache_dir = Path(cache_dir) if cache_dir is not None else cache_dir_for(wav_path)
        cache_dir = cache_dir.expanduser().resolve()
        parent = cache_dir.parent
        parent.mkdir(parents=True, exist_ok=True)

        staging = Path(
            tempfile.mkdtemp(prefix=f".{cache_dir.name}.building-", dir=str(parent))
        )
        try:
            if progress:
                progress("hash-source", 0, 1)
            source_sha = hash_file(info.path)
            source_stat = os.stat(info.path)

            levels_meta: List[Dict[str, object]] = []

            # ---- finest level: single streaming pass over the WAV ----------
            base = base_bucket
            nb0 = (info.frames + base - 1) // base
            l0_name = "level_00.bin"
            l0_path = staging / l0_name
            if progress:
                progress("level-0", 0, info.frames)
            with open(l0_path, "wb") as out:
                out.write(
                    HEADER_STRUCT.pack(
                        MAGIC, FORMAT_VERSION, 0, info.channels, base, nb0
                    )
                )
                agg = _Level0Aggregator(out, info.channels, base)
                consumed = 0
                for pos, arrays in reader.iter_decoded(chunk_frames):
                    agg.add_chunk(arrays, pos)
                    consumed += len(arrays[0])
                    if progress and consumed % (chunk_frames * 16) < chunk_frames:
                        progress("level-0", min(consumed, info.frames), info.frames)
                if progress:
                    progress("level-0", info.frames, info.frames)
                written = agg.finish()
                if written != nb0:
                    raise CacheInvalid(
                        f"internal: level 0 wrote {written} buckets, expected {nb0}"
                    )
                out.flush()
                os.fsync(out.fileno())
            levels_meta.append(
                _finalize_level(l0_path, 0, base, nb0, info.channels)
            )

            # ---- coarser levels: pairwise roll-up from the previous one ----
            prev_path = l0_path
            prev_meta = levels_meta[0]
            level_index = 1
            while int(prev_meta["buckets"]) > 1:
                span = int(prev_meta["span"]) * 2
                name = f"level_{level_index:02d}.bin"
                out_path = staging / name
                if progress:
                    progress(f"level-{level_index}", 0, int(prev_meta["buckets"]))
                nb = _roll_up(
                    prev_path, prev_meta, out_path,
                    level_index, span, info.channels,
                )
                levels_meta.append(
                    _finalize_level(out_path, level_index, span, nb, info.channels)
                )
                prev_path = out_path
                prev_meta = levels_meta[-1]
                level_index += 1

            manifest = {
                "format": FORMAT_NAME,
                "version": FORMAT_VERSION,
                "tool": "wavecache",
                "source": {
                    "path": info.path,
                    "name": wav_path.name,
                    "sha256": source_sha,
                    "size": source_stat.st_size,
                    "mtime_ns": source_stat.st_mtime_ns,
                    "inode": source_stat.st_ino,
                },
                "audio": {
                    "channels": info.channels,
                    "sample_rate": info.sample_rate,
                    "sampwidth": info.sampwidth,
                    "frames": info.frames,
                    "encoding": info.encoding,
                },
                "base_bucket": base,
                "chunk_frames": chunk_frames,
                "levels": levels_meta,
            }
            manifest_path = staging / "manifest.json"
            manifest_path.write_text(
                json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            with open(manifest_path, "rb") as f:
                os.fsync(f.fileno())
            _fsync_dir(staging)

            # ---- atomic swap into the final cache directory ---------------
            backup: Optional[Path] = None
            if cache_dir.exists() or cache_dir.is_symlink():
                backup = cache_dir.with_name(
                    f"{cache_dir.name}.old-{os.getpid()}-{secrets.token_hex(4)}"
                )
                os.rename(cache_dir, backup)
            try:
                os.rename(staging, cache_dir)
            except BaseException:
                if backup is not None and backup.exists():
                    os.rename(backup, cache_dir)  # roll back the old cache
                raise
            _fsync_dir(parent)
            if backup is not None:
                shutil.rmtree(backup, ignore_errors=True)

            elapsed = time.monotonic() - started
            return BuildResult(cache_dir=cache_dir, manifest=manifest,
                               source_sha256=source_sha, elapsed_sec=elapsed)
        except BaseException:
            shutil.rmtree(staging, ignore_errors=True)
            raise


def load_manifest(cache_dir: str | os.PathLike[str]) -> dict:
    """Load and minimally parse ``manifest.json`` from a cache directory."""
    cd = Path(cache_dir)
    mf = cd / "manifest.json"
    if not mf.is_file():
        raise CacheMissing(f"manifest not found in {cd}")
    try:
        data = json.loads(mf.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError) as exc:
        raise CacheInvalid(f"manifest.json unreadable (half-written?): {exc}") from exc
    if not isinstance(data, dict):
        raise CacheInvalid("manifest.json is not a JSON object")
    if data.get("format") != FORMAT_NAME:
        raise CacheInvalid(f"unknown cache format {data.get('format')!r}")
    if data.get("version") != FORMAT_VERSION:
        raise CacheInvalid(f"unsupported cache version {data.get('version')!r}")
    if not isinstance(data.get("levels"), list) or not data["levels"]:
        raise CacheInvalid("manifest has no levels")
    return data


def validate_cache(
    wav_path: str | os.PathLike[str],
    cache_dir: str | os.PathLike[str] | None = None,
    *,
    hash_source: bool = True,
    hash_levels: bool = True,
) -> dict:
    """Verify that a cache is complete and matches the current source WAV.

    Returns the manifest on success; raises :class:`CacheMissing` or
    :class:`CacheInvalid` with a human-readable reason otherwise. Never returns
    a cache whose identity or contents cannot be trusted.
    """
    wav_path = Path(wav_path)
    cd = Path(cache_dir) if cache_dir is not None else cache_dir_for(wav_path)
    if not cd.is_dir():
        raise CacheMissing(f"cache directory does not exist: {cd}")

    manifest = load_manifest(cd)

    # The source must still be a readable PCM WAV with identical parameters.
    try:
        with WavReader(wav_path) as reader:
            info = reader.info
    except (WavFormatError, FileNotFoundError, OSError) as exc:
        raise CacheInvalid(f"source WAV cannot be read: {exc}") from exc

    audio = manifest.get("audio", {})
    expected_audio = {
        "channels": info.channels,
        "sample_rate": info.sample_rate,
        "sampwidth": info.sampwidth,
        "frames": info.frames,
        "encoding": info.encoding,
    }
    for key, expected in expected_audio.items():
        if audio.get(key) != expected:
            raise CacheInvalid(
                f"audio parameter {key} changed: cache={audio.get(key)!r} "
                f"source={expected!r}; rebuild the cache"
            )

    source = manifest.get("source", {})
    try:
        st = os.stat(wav_path)
    except OSError as exc:
        raise CacheInvalid(f"source WAV stat failed: {exc}") from exc
    if source.get("size") is not None and source["size"] != st.st_size:
        raise CacheInvalid(
            f"source WAV size changed ({source.get('size')} -> {st.st_size}); "
            "the cache is stale, rebuild it"
        )
    if hash_source and source.get("sha256"):
        current = hash_file(wav_path)
        if current != source["sha256"]:
            raise CacheInvalid(
                "source WAV content changed (SHA-256 mismatch); "
                "the cache is stale, rebuild it"
            )

    for lm in manifest["levels"]:
        name = lm.get("file")
        if not name or Path(name).name != name:
            raise CacheInvalid(f"unsafe level file name in manifest: {name!r}")
        lp = cd / name
        if not lp.is_file():
            raise CacheInvalid(f"missing level file {name} (cache write incomplete)")
        actual_size = lp.stat().st_size
        if lm.get("size") is not None and actual_size != lm["size"]:
            raise CacheInvalid(
                f"level file {name} size {actual_size} != manifest {lm['size']} "
                "(truncated / half-written cache)"
            )
        if hash_levels and lm.get("sha256"):
            digest = hash_file(lp)
            if digest != lm["sha256"]:
                raise CacheInvalid(
                    f"level file {name} SHA-256 mismatch (corrupt or half-written)"
                )
        try:
            with open(lp, "rb") as f:
                header = f.read(HEADER_SIZE)
            magic, version, lvl, ch, span, buckets = HEADER_STRUCT.unpack(header)
        except (struct.error, OSError) as exc:
            raise CacheInvalid(f"level file {name} header unreadable: {exc}") from exc
        if magic != MAGIC or version != FORMAT_VERSION:
            raise CacheInvalid(f"level file {name} has bad magic/version")
        if (lvl != lm.get("index") or ch != lm.get("channels")
                or span != lm.get("span") or buckets != lm.get("buckets")):
            raise CacheInvalid(
                f"level file {name} header does not match its manifest entry"
            )

    return manifest


def ensure_cache(
    wav_path: str | os.PathLike[str],
    cache_dir: str | os.PathLike[str] | None = None,
    *,
    base_bucket: int = 128,
    chunk_frames: int = 16384,
    progress: Optional[Callable[[str, int, int], None]] = None,
) -> tuple[dict, bool, Optional[str]]:
    """Validate the cache; build it if missing or invalid.

    Returns ``(manifest, rebuilt, reason)``. ``reason`` describes why a
    rebuild was needed (``None`` when the existing cache validated).
    """
    try:
        return validate_cache(wav_path, cache_dir), False, None
    except CacheError as exc:
        result = build_cache(
            wav_path,
            cache_dir,
            base_bucket=base_bucket,
            chunk_frames=chunk_frames,
            progress=progress,
        )
        return result.manifest, True, str(exc)


class LevelReader:
    """Random-access reader for one ``level_XX.bin`` via ``os.pread``."""

    def __init__(self, cache_dir: str | os.PathLike[str], level_meta: dict):
        self.cache_dir = Path(cache_dir)
        self.meta = level_meta
        self.path = self.cache_dir / level_meta["file"]
        self._fd = os.open(str(self.path), os.O_RDONLY)
        header = self.read_at(0, HEADER_SIZE)
        (self.magic, self.version, self.level, self.channels,
         self.span, self.buckets) = HEADER_STRUCT.unpack(header)
        self._swap = sys_byteorder_big()

    def close(self) -> None:
        try:
            os.close(self._fd)
        except OSError:
            pass

    def __enter__(self) -> "LevelReader":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def read_at(self, offset: int, size: int) -> bytes:
        chunks = []
        remaining = size
        cur = offset
        while remaining > 0:
            chunk = os.pread(self._fd, remaining, cur)
            if not chunk:
                break
            chunks.append(chunk)
            cur += len(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def read_buckets(self, b0: int, b1: int) -> array:
        """Return int32 array of bucket records for buckets ``[b0, b1)``.

        Layout in the returned array: for bucket ``k`` relative to ``b0`` and
        channel ``c``::

            a[(k * channels + c) * 2 + 0] == min
            a[(k * channels + c) * 2 + 1] == max
        """
        b0 = max(0, b0)
        b1 = min(self.buckets, b1)
        if b1 <= b0:
            return array("i")
        ch = self.channels
        nbytes = (b1 - b0) * ch * 8
        offset = HEADER_SIZE + b0 * ch * 8
        raw = self.read_at(offset, nbytes)
        vals = array("i")
        vals.frombytes(raw[: len(raw) - (len(raw) % 4)])
        if self._swap:
            vals.byteswap()
        return vals


def select_level(manifest: dict, col_frames: float) -> int:
    """Pick the coarsest level whose bucket span is <= the per-column width.

    All spans are ``base_bucket * 2**l`` on one absolute frame grid, so the
    choice is continuous as zoom changes: switching level only changes the
    grouping factor, never the time origin or alignment.
    """
    spans = [int(lv["span"]) for lv in manifest["levels"]]
    chosen = 0
    for i, span in enumerate(spans):
        if span <= col_frames + 1e-9:
            chosen = i
        else:
            break
    return chosen
