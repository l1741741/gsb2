"""wavecache — offline multi-level waveform cache toolkit."""

from .builder import BuildResult, build_cache, ensure_cache
from .store import CacheInvalid, CacheStore, SourceChanged
from .wavio import WavError, WavReader, read_wav_info

__version__ = "1.0.0"

__all__ = [
    "BuildResult",
    "CacheInvalid",
    "CacheStore",
    "SourceChanged",
    "WavError",
    "WavReader",
    "build_cache",
    "ensure_cache",
    "read_wav_info",
    "__version__",
]
