"""pcmcache —— 面向剪辑随机读取的 16 位 PCM WAV 小体积无损缓存。

公开接口：

* :func:`encode_wav`：WAV -> ``.pcmc`` 缓存；
* :func:`decode_cache`：整段或半开区间 -> WAV / 采样；
* :func:`verify_cache`：块 CRC 校验与坏块定位；
* :class:`CacheReader`：底层随机读取 / 区间解码；
* :class:`BlockCorrupt`：坏块异常（带块号与原采样范围）。

命令行见仓库根目录的 ``pcm_pack.py`` 与 ``pcm_unpack.py``，
自检与素材生成见 ``selftest.py``。
"""

from .api import (
    DEFAULT_BLOCK_FRAMES,
    DecodeReport,
    EncodeStats,
    decode_cache,
    encode_wav,
    verify_cache,
)
from .container import (
    MAGIC,
    VERSION,
    BlockCorrupt,
    BlockStatus,
    CacheError,
    CacheReader,
    CacheWriter,
    RangeResult,
    VerifyReport,
)
from .wav import WavData, WavError, read_wav, write_wav

__version__ = "1.0.0"

__all__ = [
    "__version__",
    "DEFAULT_BLOCK_FRAMES",
    "DecodeReport",
    "EncodeStats",
    "decode_cache",
    "encode_wav",
    "verify_cache",
    "MAGIC",
    "VERSION",
    "BlockCorrupt",
    "BlockStatus",
    "CacheError",
    "CacheReader",
    "CacheWriter",
    "RangeResult",
    "VerifyReport",
    "WavData",
    "WavError",
    "read_wav",
    "write_wav",
]
