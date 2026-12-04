"""Integer PCM WAV reading and writing with block-wise streaming.

Only ``wave`` from the standard library is used.  Samples are converted to
floating point in the range [-1.0, 1.0) where a full-scale negative sample
maps to exactly -1.0 and the largest positive sample maps to just below 1.0.
"""

from __future__ import annotations

import array
import os
import wave
from dataclasses import dataclass
from typing import BinaryIO, Iterator

SUPPORTED_SAMPLE_RATES = (44100, 48000)
SUPPORTED_WIDTHS = (2, 3)
SUPPORTED_CHANNELS = range(1, 9)

DEFAULT_BLOCK_FRAMES = 8192


class WavFormatError(ValueError):
    """Raised when the input is not a supported PCM WAV file."""


@dataclass(frozen=True)
class WavInfo:
    path: str
    sample_rate: int
    channels: int
    sample_width: int
    total_frames: int

    @property
    def bits(self) -> int:
        return self.sample_width * 8

    @property
    def duration_seconds(self) -> float:
        return self.total_frames / float(self.sample_rate)


def _opened_file(path: str) -> tuple[wave.Wave_read, BinaryIO]:
    # ``wave.open`` accepts a path, but keeping the raw file lets us report
    # I/O errors with the offending path.
    try:
        raw = open(path, "rb")
    except OSError as exc:
        raise WavFormatError("cannot open %r: %s" % (path, exc)) from exc
    try:
        reader = wave.open(raw, "rb")
    except Exception as exc:  # wave.Error, EOFError, ...
        raw.close()
        raise WavFormatError("cannot parse WAV header in %r: %s" % (path, exc)) from exc
    return reader, raw


def probe(path: str) -> WavInfo:
    """Validate the header and return format metadata without reading audio."""
    reader, raw = _opened_file(path)
    try:
        channels = reader.getnchannels()
        sample_rate = reader.getframerate()
        sample_width = reader.getsampwidth()
        frames = reader.getnframes()
        comptype = reader.getcomptype()
    finally:
        reader.close()
        raw.close()

    if comptype != "NONE":
        raise WavFormatError(
            "%r is compressed (%s); only uncompressed PCM is supported"
            % (path, comptype)
        )
    if channels not in SUPPORTED_CHANNELS:
        raise WavFormatError(
            "%r has %d channels; 1..8 are supported" % (path, channels)
        )
    if sample_rate not in SUPPORTED_SAMPLE_RATES:
        raise WavFormatError(
            "%r is %d Hz; only %s Hz are supported"
            % (path, sample_rate, " and ".join(map(str, SUPPORTED_SAMPLE_RATES)))
        )
    if sample_width not in SUPPORTED_WIDTHS:
        raise WavFormatError(
            "%r is %d-bit; only 16-bit or 24-bit integer PCM is supported"
            % (path, sample_width * 8)
        )
    return WavInfo(
        path=path,
        sample_rate=sample_rate,
        channels=channels,
        sample_width=sample_width,
        total_frames=frames,
    )


def _decode_int16(data: bytes) -> array.array:
    samples = array.array("h")
    samples.frombytes(data)
    return samples


def _decode_int24(data: bytes) -> array.array:
    # ``array`` has no 24-bit type; assemble signed 32-bit values and scale.
    values = array.array("i")
    count = len(data) // 3
    if count == 0:
        return values
    out = [0] * count
    for i in range(count):
        base = i * 3
        v = data[base] | (data[base + 1] << 8) | (data[base + 2] << 16)
        if v & 0x800000:
            v -= 0x1000000
        out[i] = v
    values.fromlist(out)
    return values


def decode_block(data: bytes, sample_width: int, channels: int) -> list[list[float]]:
    """Convert interleaved PCM bytes into per-channel float lists."""
    frames = len(data) // (sample_width * channels)
    if sample_width == 2:
        ints = _decode_int16(data)
        scale = 1.0 / 32768.0
    else:
        ints = _decode_int24(data)
        scale = 1.0 / 8388608.0

    channels_out: list[list[float]] = [[0.0] * frames for _ in range(channels)]
    idx = 0
    for frame in range(frames):
        for ch in range(channels):
            channels_out[ch][frame] = ints[idx] * scale
            idx += 1
    return channels_out


def encode_block(
    channels_data: list[list[float]], sample_width: int, channels: int
) -> bytes:
    """Quantise float samples and return interleaved little-endian PCM bytes."""
    frames = len(channels_data[0]) if channels else 0
    if sample_width == 2:
        lo, hi, scale = -32768, 32767, 32768.0
    else:
        lo, hi, scale = -8388608, 8388607, 8388608.0

    out = bytearray(frames * channels * sample_width)
    pos = 0
    if sample_width == 2:
        for frame in range(frames):
            for ch in range(channels):
                v = channels_data[ch][frame] * scale
                if v >= 0.0:
                    q = int(v + 0.5)
                else:
                    q = int(v - 0.5)
                if q < lo:
                    q = lo
                elif q > hi:
                    q = hi
                out[pos] = q & 0xFF
                out[pos + 1] = (q >> 8) & 0xFF
                pos += 2
    else:
        for frame in range(frames):
            for ch in range(channels):
                v = channels_data[ch][frame] * scale
                if v >= 0.0:
                    q = int(v + 0.5)
                else:
                    q = int(v - 0.5)
                if q < lo:
                    q = lo
                elif q > hi:
                    q = hi
                q &= 0xFFFFFF
                out[pos] = q & 0xFF
                out[pos + 1] = (q >> 8) & 0xFF
                out[pos + 2] = (q >> 16) & 0xFF
                pos += 3
    return bytes(out)


def iter_blocks(
    path: str, frames_per_block: int = DEFAULT_BLOCK_FRAMES
) -> Iterator[tuple[int, list[list[float]]]]:
    """Yield ``(start_frame, per_channel_float_lists)`` blocks in order."""
    if frames_per_block < 1:
        raise ValueError("frames_per_block must be >= 1")
    reader, raw = _opened_file(path)
    try:
        info_channels = reader.getnchannels()
        info_width = reader.getsampwidth()
        total = reader.getnframes()
        start = 0
        while start < total:
            data = reader.readframes(frames_per_block)
            if not data:
                break
            frame_count = len(data) // (info_width * info_channels)
            if frame_count == 0:
                break
            yield start, decode_block(data, info_width, info_channels)
            start += frame_count
            if frame_count < frames_per_block:
                break
    finally:
        reader.close()
        raw.close()


class WavWriter:
    """Streaming writer that preserves the source's sample rate and depth."""

    def __init__(self, path: str, info: WavInfo) -> None:
        self.path = path
        self.info = info
        self._writer = wave.open(path, "wb")
        self._writer.setnchannels(info.channels)
        self._writer.setsampwidth(info.sample_width)
        self._writer.setframerate(info.sample_rate)
        self._frames_written = 0

    def write(self, channels_data: list[list[float]]) -> None:
        frames = len(channels_data[0]) if channels_data else 0
        if frames == 0:
            return
        data = encode_block(channels_data, self.info.sample_width, self.info.channels)
        self._writer.writeframes(data)
        self._frames_written += frames

    def close(self) -> None:
        self._writer.close()

    def abort(self) -> None:
        try:
            self._writer.close()
        finally:
            try:
                os.unlink(self.path)
            except OSError:
                pass

    def __enter__(self) -> "WavWriter":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if exc_type is not None:
            self.abort()
        else:
            self.close()

    @property
    def frames_written(self) -> int:
        return self._frames_written


def write_wav(
    path: str,
    channels_data: list[list[float]],
    sample_rate: int,
    sample_width: int,
) -> None:
    """Convenience writer for small, complete arrays (used by the generator)."""
    channels = len(channels_data)
    writer = wave.open(path, "wb")
    try:
        writer.setnchannels(channels)
        writer.setsampwidth(sample_width)
        writer.setframerate(sample_rate)
        writer.writeframes(encode_block(channels_data, sample_width, channels))
    finally:
        writer.close()
