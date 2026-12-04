"""Local true-peak analysis and linked-group limiting for integer PCM WAV.

Run ``python3 run.py --help`` or ``python3 -m tplimiter --help`` for usage.
"""

__version__ = "1.0.0"

from .config import ConfigError, GroupConfig, LimiterConfig, load_config, parse_config
from .limiter import process_file
from .meter import MeterSet
from .wavio import WavFormatError, WavInfo, probe, iter_blocks, write_wav

__all__ = [
    "__version__",
    "ConfigError",
    "GroupConfig",
    "LimiterConfig",
    "load_config",
    "parse_config",
    "process_file",
    "MeterSet",
    "WavFormatError",
    "WavInfo",
    "probe",
    "iter_blocks",
    "write_wav",
]
