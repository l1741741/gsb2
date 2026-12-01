"""Chunked reader for local PCM WAV files.

The reader parses the RIFF container itself (no dependency on the stdlib
``wave`` module's format restrictions) and exposes:

* :class:`WavInfo` -- header facts, including the exact frame count;
* :meth:`WavReader.iter_raw_chunks` -- raw interleaved PCM bytes in chunks
  whose size is bounded by ``chunk_frames * block_align``;
* :meth:`WavReader.iter_decoded` -- the same chunks decoded into per-channel
  signed ``array('i')`` arrays (one Python int32 per sample);
* :meth:`WavReader.read_raw_range` -- bounded random reads for exact queries.

All I/O uses ``os.pread`` on a single fd with explicit offsets, so the same
reader can be used from a threaded HTTP server without seek races.

Channel alignment is structural: a *frame* is one sample from every channel at
the same time position, and every downstream bucket index is a frame index on
the shared time grid starting at frame 0.
"""

from __future__ import annotations

import os
import struct
import sys
from array import array
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator, List, Optional, Sequence

# WAVE format tags.
WAVE_FORMAT_PCM = 0x0001
WAVE_FORMAT_IEEE_FLOAT = 0x0003
WAVE_FORMAT_EXTENSIBLE = 0xFFFE

# KSDATAFORMAT_SUBTYPE_PCM as stored in a WAVE_FORMAT_EXTENSIBLE subformat GUID
# (little-endian layout of 00000001-0000-0010-8000-00aa00389b71).
PCM_SUBTYPE_GUID = bytes(
    [
        0x01, 0x00, 0x00, 0x00,
        0x00, 0x00,
        0x10, 0x00,
        0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71,
    ]
)

_RIFF_HEADER = struct.Struct("<4sI4s")
_CHUNK_HEADER = struct.Struct("<4sI")
_FMT_CHUNK = struct.Struct("<HHIIHH")  # tag, channels, rate, bytes/sec, block align, bits
_GUID = struct.Struct("<IHH8s")


class WavFormatError(ValueError):
    """Raised when a WAV file is not supported PCM."""


@dataclass(frozen=True)
class WavInfo:
    path: str
    channels: int
    sample_rate: int
    sampwidth: int          # bytes per sample, 1/2/3/4
    frames: int             # number of frames (samples per channel)
    data_offset: int        # file offset of the first data byte
    data_bytes: int         # data chunk size declared in the RIFF header
    format_tag: int
    encoding: str           # "pcm_u8" | "pcm_s16le" | "pcm_s24le" | "pcm_s32le"

    @property
    def block_align(self) -> int:
        return self.channels * self.sampwidth

    @property
    def duration_sec(self) -> float:
        return self.frames / float(self.sample_rate) if self.sample_rate else 0.0

    #: Divisor that maps the centered integer sample domain to [-1, 1].
    def full_scale(self) -> float:
        if self.sampwidth == 1:
            # 8-bit PCM is unsigned; the decoder centers it at -128.
            return 128.0
        return float(1 << (8 * self.sampwidth - 1))

    def normalize(self, value: int) -> float:
        return value / self.full_scale()


def _parse_wav(path: str | os.PathLike[str]) -> WavInfo:
    p = Path(path)
    with open(p, "rb") as f:
        head = f.read(12)
        if len(head) < 12:
            raise WavFormatError(f"{p}: not a WAV file (too short)")
        riff, riff_size, wave = _RIFF_HEADER.unpack(head)
        if riff != b"RIFF" or wave != b"WAVE":
            raise WavFormatError(f"{p}: missing RIFF/WAVE marker")

        fmt_fields: Optional[tuple] = None
        fmt_extra: bytes = b""
        data_offset = -1
        data_size = 0
        file_size = p.stat().st_size

        while True:
            chunk_head = f.read(8)
            if len(chunk_head) < 8:
                break
            cid, csize = _CHUNK_HEADER.unpack(chunk_head)
            body_start = f.tell()
            if cid == b"fmt ":
                if csize < _FMT_CHUNK.size:
                    raise WavFormatError(f"{p}: fmt chunk too small ({csize})")
                fmt_bytes = f.read(_FMT_CHUNK.size)
                fmt_fields = _FMT_CHUNK.unpack(fmt_bytes)
                fmt_extra = f.read(max(0, csize - _FMT_CHUNK.size))
            elif cid == b"data":
                data_offset = body_start
                data_size = csize
                # Keep scanning? data is usually the last big chunk; we have
                # everything we need, but continue scanning is unnecessary.
                # We still must not seek weirdly; just stop parsing here.
                break
            # Skip chunk body plus its padding byte (RIFF chunks are word aligned).
            skip = csize + (csize & 1)
            f.seek(body_start + skip)

    if fmt_fields is None:
        raise WavFormatError(f"{p}: no fmt chunk found")

    tag, channels, rate, _byte_rate, block_align, bits = fmt_fields
    sampwidth = bits // 8

    if tag == WAVE_FORMAT_EXTENSIBLE:
        # WAVEFORMATEXTENSIBLE: cbSize(u16), wValidBitsPerSample(u16),
        # dwChannelMask(u32), SubFormat(GUID 16).
        if len(fmt_extra) >= 24:
            guid_bytes = fmt_extra[8:24]
            if guid_bytes != PCM_SUBTYPE_GUID:
                sub_tag = struct.unpack("<I", guid_bytes[:4])[0]
                if sub_tag == WAVE_FORMAT_IEEE_FLOAT:
                    raise WavFormatError(
                        f"{p}: IEEE float WAV is not supported; export 16/24/32-bit PCM"
                    )
                raise WavFormatError(
                    f"{p}: extensible WAV subformat GUID is not PCM"
                )
        tag = WAVE_FORMAT_PCM  # treat validated extensible PCM as PCM
    elif tag == WAVE_FORMAT_IEEE_FLOAT:
        raise WavFormatError(
            f"{p}: IEEE float WAV is not supported; export 16/24/32-bit PCM"
        )
    elif tag != WAVE_FORMAT_PCM:
        raise WavFormatError(f"{p}: unsupported WAV format tag 0x{tag:04x}")

    if channels < 1 or channels > 64:
        raise WavFormatError(f"{p}: unsupported channel count {channels}")
    if rate <= 0 or rate > 768_000:
        raise WavFormatError(f"{p}: unsupported sample rate {rate}")
    if sampwidth not in (1, 2, 3, 4) or bits != sampwidth * 8:
        raise WavFormatError(f"{p}: unsupported bit depth {bits}")
    if block_align != channels * sampwidth:
        raise WavFormatError(
            f"{p}: block align {block_align} != channels*sampwidth "
            f"({channels * sampwidth})"
        )
    if data_offset < 0:
        raise WavFormatError(f"{p}: no data chunk found")

    # The declared data size may be a placeholder (0xFFFFFFFF) or extend past
    # EOF; bound frame count by what is actually present.
    available = max(0, min(data_size, file_size - data_offset))
    frames = available // block_align
    if frames <= 0:
        raise WavFormatError(f"{p}: data chunk contains no complete frames")

    encoding = {
        1: "pcm_u8",
        2: "pcm_s16le",
        3: "pcm_s24le",
        4: "pcm_s32le",
    }[sampwidth]

    return WavInfo(
        path=str(p.resolve()),
        channels=channels,
        sample_rate=rate,
        sampwidth=sampwidth,
        frames=frames,
        data_offset=data_offset,
        data_bytes=data_size,
        format_tag=tag,
        encoding=encoding,
    )


class WavReader:
    """Sequential / random-access reader backed by one ``os.pread`` fd."""

    def __init__(self, path: str | os.PathLike[str]):
        self.info = _parse_wav(path)
        self._fd = os.open(self.info.path, os.O_RDONLY)
        self._closed = False

    # -- lifecycle ---------------------------------------------------------
    def close(self) -> None:
        if not self._closed:
            os.close(self._fd)
            self._closed = True

    def __enter__(self) -> "WavReader":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def __del__(self) -> None:  # pragma: no cover - best effort
        try:
            self.close()
        except Exception:
            pass

    # -- raw byte access ---------------------------------------------------
    def read_at(self, offset: int, size: int) -> bytes:
        """Read exactly ``size`` bytes at absolute file ``offset`` (short ok)."""
        if size <= 0:
            return b""
        chunks: List[bytes] = []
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

    def read_raw_range(self, start_frame: int, end_frame: int) -> bytes:
        """Return interleaved raw PCM bytes for frames ``[start, end)``."""
        info = self.info
        start_frame = max(0, min(start_frame, info.frames))
        end_frame = max(0, min(end_frame, info.frames))
        if end_frame <= start_frame:
            return b""
        offset = info.data_offset + start_frame * info.block_align
        size = (end_frame - start_frame) * info.block_align
        return self.read_at(offset, size)

    def iter_raw_chunks(self, chunk_frames: int = 16384) -> Iterator[bytes]:
        """Yield raw interleaved PCM chunks of at most ``chunk_frames`` frames."""
        if chunk_frames < 1:
            raise ValueError("chunk_frames must be >= 1")
        info = self.info
        frame = 0
        step_bytes = chunk_frames * info.block_align
        while frame < info.frames:
            count = min(chunk_frames, info.frames - frame)
            data = self.read_at(
                info.data_offset + frame * info.block_align,
                count * info.block_align,
            )
            if not data:
                break
            yield data
            frame += len(data) // info.block_align

    # -- decoding ----------------------------------------------------------
    def decode(self, raw: bytes) -> List[array]:
        """Decode one raw interleaved chunk into per-channel int32 arrays.

        Returned arrays are signed, centered integer samples in the original
        PCM integer domain (8-bit unsigned is centered to ``[-128, 127]``).
        """
        info = self.info
        sw = info.sampwidth
        ch = info.channels
        if not raw:
            return [array("i") for _ in range(ch)]

        if sw == 1:
            unsigned = array("B")
            unsigned.frombytes(raw)
            return [
                array("i", (v - 128 for v in unsigned[c::ch]))
                for c in range(ch)
            ]

        if sw == 2:
            interleaved = array("h")
            interleaved.frombytes(raw)
            if sys.byteorder != "little":
                interleaved.byteswap()
            return [array("i", interleaved[c::ch]) for c in range(ch)]

        if sw == 4:
            interleaved = array("i")
            interleaved.frombytes(raw[: len(raw) - (len(raw) % 4)])
            if sys.byteorder != "little":
                interleaved.byteswap()
            return [interleaved[c::ch] for c in range(ch)]

        # 24-bit signed little-endian -> widen each 3-byte sample to int32 by
        # sign-extending the top byte. Done with a byte expansion so the heavy
        # numeric conversion stays in ``array``/C code.
        n_samples = len(raw) // 3
        expanded = bytearray(n_samples * 4)
        for i in range(n_samples):
            src = i * 3
            dst = i * 4
            b2 = raw[src + 2]
            expanded[dst] = raw[src]
            expanded[dst + 1] = raw[src + 1]
            expanded[dst + 2] = b2
            expanded[dst + 3] = 0xFF if (b2 & 0x80) else 0x00
        interleaved = array("i")
        interleaved.frombytes(bytes(expanded))
        if sys.byteorder != "little":
            interleaved.byteswap()
        return [interleaved[c::ch] for c in range(ch)]

    def iter_decoded(
        self, chunk_frames: int = 16384
    ) -> Iterator[tuple[int, List[array]]]:
        """Yield ``(absolute_start_frame, per_channel_int32_arrays)``."""
        pos = 0
        for raw in self.iter_raw_chunks(chunk_frames):
            arrays = self.decode(raw)
            if arrays and len(arrays[0]):
                yield pos, arrays
                pos += len(arrays[0])


def normalize_sample(value: int, info: WavInfo) -> float:
    """Normalize a centered integer sample to roughly [-1, 1]."""
    return info.normalize(int(value))


def hash_file(path: str | os.PathLike[str], chunk: int = 1 << 20) -> str:
    """SHA-256 of a whole file (streaming, bounded memory)."""
    import hashlib

    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            block = f.read(chunk)
            if not block:
                break
            h.update(block)
    return h.hexdigest()


def write_pcm_wav(
    path: str | os.PathLike[str],
    sample_rate: int,
    channels: int,
    raw_pcm: bytes,
    sampwidth: int = 2,
) -> WavInfo:
    """Write a standard PCM WAV (format tag 1) from interleaved raw bytes.

    Used by the synthetic fixture generator and small helpers. Writes the
    header via :mod:`wave` so the result is accepted by any standard decoder.
    """
    import wave

    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(p), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(sampwidth)
        w.setframerate(sample_rate)
        w.writeframesraw(raw_pcm)
    # wave patches the header on close; re-parse to return authoritative info.
    return _parse_wav(p)
