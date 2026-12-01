"""Offline multi-level waveform cache for local PCM WAV files.

Modules
-------
wav     : chunked, memory-bounded PCM WAV reader (8/16/24/32-bit).
cache   : multi-level min/max pyramid, atomic builds, manifest validation.
query   : arbitrary interval / scale queries with absolute-grid alignment.
server  : stdlib-only local HTTP API + Canvas 2D viewer.
cli     : ``python3 -m wavecache.cli`` command line entry point.
synth   : deterministic synthetic stereo fixtures for verification.
"""

from .wav import WavInfo, WavReader, WavFormatError, normalize_sample
from .cache import (
    CacheError,
    CacheMissing,
    CacheInvalid,
    BuildResult,
    build_cache,
    load_manifest,
    validate_cache,
    ensure_cache,
    cache_dir_for,
    LevelReader,
    FORMAT_NAME,
    FORMAT_VERSION,
)
from .query import QueryResult, query_peaks, query_raw_exact

__version__ = "0.1.0"

__all__ = [
    "WavInfo",
    "WavReader",
    "WavFormatError",
    "normalize_sample",
    "CacheError",
    "CacheMissing",
    "CacheInvalid",
    "BuildResult",
    "build_cache",
    "load_manifest",
    "validate_cache",
    "ensure_cache",
    "cache_dir_for",
    "LevelReader",
    "FORMAT_NAME",
    "FORMAT_VERSION",
    "QueryResult",
    "query_peaks",
    "query_raw_exact",
    "__version__",
]
