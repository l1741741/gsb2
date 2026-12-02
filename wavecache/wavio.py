"""Chunked, seekable reader for PCM WAV files (Python stdlib only).

The whole WAV is never loaded: audio is decoded one chunk of frames at a
time, so peak memory is O(chunk_frames * channels).  Random-range reads are
supported for exact edge buckets and deep-zoom (sample-level) queries.

Supported containers/codecs:
  * RIFF/WAVE with PCM integer 8/16/24/32-bit
  * WAVE_FORMAT_EXTENSIBLE wrapping PCM (subformat tag 0x0001)
  * IEEE float 32-bit (bonus, same normalized [-1, 1] convention)
"""

from __future__ import annotations

import hashlib
import os
import struct
import sys
from array import array
from dataclasses import dataclass

RIFF_MAGIC = b"RIFF"
WAVE_MAGIC = b"WAVE"
FMT_CHUNK = b"fmt "
DATA_CHUNK = b"data"

FORMAT_PCM = 0x0001
FORMAT_FLOAT = 0x0003
FORMAT_EXTENSIBLE = 0xFFFE


class WavError(ValueError):
    """The file is not a supported PCM WAV, or its data is truncated."""


@dataclass(frozen=True)
class WavInfo:
    """Static description of a WAV file and where its audio payload lives."""

    path: str
    sample_rate: int
    channels: int
    bits_per_sample: int
    sampwidth: int  # bytes per sample (per channel)
    encoding: str  # "pcm" | "float"
    data_offset: int  # absolute file offset of the first data byte
    data_bytes: int  # data-chunk payload length
    block_align: int  # bytes per frame (all channels interleaved)
    total_frames: int

    @property
    def duration(self) -> float:
        return self.total_frames / self.sample_rate


def read_wav_info(path: str) -> WavInfo:
    """Parse the RIFF chunks without reading the audio payload."""
    path = os.path.abspath(path)
    with open(path, "rb") as fh:
        header = fh.read(12)
        if (
            len(header) < 12
            or header[0:4] != RIFF_MAGIC
            or header[8:12] != WAVE_MAGIC
        ):
            raise WavError(f"not a RIFF/WAVE file: {path}")

        file_size = os.fstat(fh.fileno()).st_size
        pos = 12
        fmt_payload: bytes | None = None
        data_loc: tuple[int, int] | None = None

        while pos + 8 <= file_size:
            fh.seek(pos)
            chunk_header = fh.read(8)
            if len(chunk_header) < 8:
                break
            chunk_id, chunk_size = struct.unpack("<4sI", chunk_header)
            payload_start = pos + 8
            if chunk_id == FMT_CHUNK:
                # fmt is 16 (PCM), 18 (WAVEFORMATEX) or 40 (EXTENSIBLE).
                fmt_payload = fh.read(min(chunk_size, 64))
            elif chunk_id == DATA_CHUNK and data_loc is None:
                data_loc = (payload_start, chunk_size)
            # RIFF chunks are padded to an even byte boundary.
            pos = payload_start + chunk_size + (chunk_size & 1)

    if fmt_payload is None:
        raise WavError(f"missing 'fmt ' chunk: {path}")
    if data_loc is None:
        raise WavError(f"missing 'data' chunk: {path}")
    if len(fmt_payload) < 16:
        raise WavError(f"truncated 'fmt ' chunk: {path}")

    tag = struct.unpack_from("<H", fmt_payload, 0)[0]
    channels = struct.unpack_from("<H", fmt_payload, 2)[0]
    sample_rate = struct.unpack_from("<I", fmt_payload, 4)[0]
    block_align = struct.unpack_from("<H", fmt_payload, 12)[0]
    bits = struct.unpack_from("<H", fmt_payload, 14)[0]

    if tag == FORMAT_EXTENSIBLE:
        if len(fmt_payload) < 40:
            raise WavError(f"truncated WAVE_FORMAT_EXTENSIBLE fmt: {path}")
        # The SubFormat GUID's first two bytes carry the real format tag
        # (little-endian Data1 field).
        tag = struct.unpack_from("<H", fmt_payload, 24)[0]
        valid_bits = struct.unpack_from("<H", fmt_payload, 18)[0]
        if bits == 0 and valid_bits:
            bits = valid_bits

    if channels < 1:
        raise WavError(f"invalid channel count {channels}: {path}")
    if sample_rate <= 0:
        raise WavError(f"invalid sample rate {sample_rate}: {path}")

    if tag == FORMAT_PCM:
        if bits not in (8, 16, 24, 32):
            raise WavError(f"unsupported PCM bit depth {bits}: {path}")
        encoding = "pcm"
        sampwidth = bits // 8
    elif tag == FORMAT_FLOAT and bits == 32:
        encoding = "float"
        sampwidth = 4
    else:
        raise WavError(
            f"unsupported WAV format tag=0x{tag:04x} bits={bits}: {path}"
        )

    computed_align = channels * sampwidth
    if block_align == 0:
        block_align = computed_align

    data_offset, data_bytes = data_loc
    total_frames = data_bytes // block_align
    if total_frames <= 0:
        raise WavError(f"data chunk contains no whole frames: {path}")

    return WavInfo(
        path=path,
        sample_rate=sample_rate,
        channels=channels,
        bits_per_sample=bits,
        sampwidth=sampwidth,
        encoding=encoding,
        data_offset=data_offset,
        data_bytes=data_bytes,
        block_align=block_align,
        total_frames=total_frames,
    )


def decode_samples(buf: bytes, info: WavInfo) -> array:
    """Decode interleaved WAV bytes into normalized float32 samples.

    The returned ``array('f')`` is interleaved:
    ``[L0, R0, L1, R1, ...]`` for stereo.  Every value is in [-1, 1] with
    the same normalization the cache uses, so reference comparisons are
    exact up to float32 storage rounding.
    """
    if info.encoding == "float":
        samples = array("f")
        samples.frombytes(buf)
        if sys.byteorder != "little":
            samples.byteswap()
        return samples

    if info.sampwidth == 1:
        # 8-bit PCM is unsigned, center 128.
        raw = array("B")
        raw.frombytes(buf)
        return array("f", ((v - 128) * (1.0 / 128.0) for v in raw))

    if info.sampwidth == 2:
        raw = array("h")
        raw.frombytes(buf)
        if sys.byteorder != "little":
            raw.byteswap()
        return array("f", (v / 32768.0 for v in raw))

    if info.sampwidth == 4:
        raw = array("i")
        if raw.itemsize != 4:  # pragma: no cover - exotic platform
            raise WavError("32-bit PCM is not supported on this platform")
        raw.frombytes(buf)
        if sys.byteorder != "little":
            raw.byteswap()
        return array("f", (v / 2147483648.0 for v in raw))

    if info.sampwidth == 3:
        # 24-bit packed little-endian, sign-extended manually.
        frame_count = len(buf) // 3
        out = array("f")
        append = out.append
        for i in range(frame_count):
            o = i * 3
            value = buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16)
            if value & 0x800000:
                value -= 1 << 24
            append(value / 8388608.0)
        return out

    raise WavError(f"unsupported sample width {info.sampwidth}")  # pragma: no cover


def minmax_per_channel(samples: array, channels: int) -> tuple[list[float], list[float]]:
    """Exact per-channel min/max over interleaved normalized samples."""
    lo = [float("inf")] * channels
    hi = [float("-inf")] * channels
    frame_count = len(samples) // channels
    for frame in range(frame_count):
        base = frame * channels
        for c in range(channels):
            v = samples[base + c]
            if v < lo[c]:
                lo[c] = v
            if v > hi[c]:
                hi[c] = v
    return lo, hi


def hash_file_sha256(path: str, block_size: int = 1 << 20) -> str:
    """Streaming SHA-256 of a file (bounded memory)."""
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            block = fh.read(block_size)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


class WavReader:
    """Open a WAV and read either contiguous chunks or exact frame ranges."""

    def __init__(self, path: str):
        self.info = read_wav_info(path)
        self._fh = open(self.info.path, "rb")

    def close(self) -> None:
        if not self._fh.closed:
            self._fh.close()

    def __enter__(self) -> "WavReader":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def read_frames(self, start: int, count: int) -> array:
        """Read exactly ``count`` frames starting at frame ``start``."""
        info = self.info
        if start < 0 or count < 0 or start + count > info.total_frames:
            raise IndexError(
                f"frame range [{start}, {start + count}) outside "
                f"[0, {info.total_frames}) for {info.path}"
            )
        if count == 0:
            return array("f")
        self._fh.seek(info.data_offset + start * info.block_align)
        raw = self._fh.read(count * info.block_align)
        expected = count * info.block_align
        if len(raw) < expected:
            raise WavError(
                f"short read: wanted {expected} bytes, got {len(raw)} "
                f"(source WAV is truncated?)"
            )
        return decode_samples(raw, info)

    def iter_chunks(
        self,
        chunk_frames: int = 65536,
        start: int = 0,
        end: int | None = None,
    ):
        """Yield ``(frame_offset, interleaved_float_array)`` chunks.

        Each chunk contains at most ``chunk_frames`` frames; memory stays
        proportional to the chunk size, never to the whole file.
        """
        if chunk_frames < 1:
            raise ValueError("chunk_frames must be >= 1")
        total = self.info.total_frames
        if end is None:
            end = total
        if not (0 <= start <= end <= total):
            raise IndexError(f"chunk range [{start}, {end}) outside [0, {total})")
        pos = start
        while pos < end:
            count = min(chunk_frames, end - pos)
            yield pos, self.read_frames(pos, count)
            pos += count
