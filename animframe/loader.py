"""按文件魔数分派 GIF / APNG / 普通 PNG 解码。"""

from __future__ import annotations

import hashlib
from fractions import Fraction
from pathlib import Path

from .apngcodec import load_apng
from .errors import AnimError
from .gifcodec import load_gif
from .model import Source
from .pngcodec import PNG_SIGNATURE

_GIF_MAGIC = b"GIF87a"
_GIF_MAGIC2 = b"GIF89a"


def detect_format(data: bytes) -> str:
    if data[:6] in (_GIF_MAGIC, _GIF_MAGIC2):
        return "gif"
    if data.startswith(PNG_SIGNATURE):
        # 含 acTL/fcTL 即为 APNG；否则按普通 PNG 单帧处理
        if b"acTL" in data[: min(len(data), 64 * 1024 * 1024)] and (
            b"fcTL" in data or b"acTL" in data
        ):
            return "apng"
        return "png"
    raise AnimError("无法识别的文件格式：仅支持 GIF 或 APNG（PNG 动图）")


def load_source(
    data: bytes,
    *,
    path: str = "",
    zero_delay_ms: Fraction | int | str = 100,
) -> Source:
    """从文件字节解码出 :class:`Source`。损坏输入抛 :class:`AnimError`。"""
    if isinstance(zero_delay_ms, str):
        zero_ms = Fraction(zero_delay_ms)
    else:
        zero_ms = Fraction(zero_delay_ms)
    if zero_ms < 0:
        raise AnimError("zero_delay_ms 不能为负")

    fmt = detect_format(data)
    if fmt == "gif":
        source = load_gif(data, zero_delay_ms=zero_ms, path=path)
    else:
        source = load_apng(data, zero_delay_ms=zero_ms, path=path)
    source.sha256 = hashlib.sha256(data).hexdigest()
    return source


def load_source_file(path: str | Path, *, zero_delay_ms: Fraction | int | str = 100) -> Source:
    p = Path(path)
    if not p.is_file():
        raise AnimError(f"输入文件不存在或不是普通文件: {p}")
    try:
        data = p.read_bytes()
    except OSError as exc:
        raise AnimError(f"读取输入文件失败: {exc}") from exc
    return load_source(data, path=str(p), zero_delay_ms=zero_delay_ms)
