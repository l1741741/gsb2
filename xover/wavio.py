"""Minimal, dependency-free WAV reading and writing.

Supports RIFF/WAVE PCM with 16-bit or 24-bit samples, mono input.  Writers
emit either 16-bit or 24-bit PCM; all values are normalised to float in
[-1.0, 1.0) on read so DSP code never has to think in integer units.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass
from pathlib import Path


class WavError(Exception):
    """Raised for malformed or unsupported WAV files."""


@dataclass
class WavData:
    sample_rate: int
    samples: list[float]
    bits_per_sample: int
    path: Path

    @property
    def frame_count(self) -> int:
        return len(self.samples)

    @property
    def duration(self) -> float:
        return self.frame_count / self.sample_rate


def _read_chunks(data: bytes):
    if len(data) < 12 or data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise WavError("not a RIFF/WAVE file")
    pos = 12
    fmt = None
    payload = None
    while pos + 8 <= len(data) and (fmt is None or payload is None):
        cid = data[pos:pos + 4]
        size = struct.unpack_from("<I", data, pos + 4)[0]
        body = data[pos + 8:pos + 8 + size]
        if len(body) < size:
            raise WavError("truncated WAV chunk")
        if cid == b"fmt " and fmt is None:
            fmt = body
        elif cid == b"data" and payload is None:
            payload = body
        pos += 8 + size + (size & 1)
    if fmt is None:
        raise WavError("missing fmt chunk")
    if payload is None:
        raise WavError("missing data chunk")
    if len(fmt) < 16:
        raise WavError("fmt chunk too short")
    audio_format, channels, rate, _byte_rate, _block_align, bits = struct.unpack_from("<HHIIHH", fmt, 0)
    if audio_format == 0xFFFE:
        # WAVE_FORMAT_EXTENSIBLE: the real format tag is the first two bytes of
        # the subformat GUID at offset 24, valid bits are at offset 18.
        if len(fmt) < 40:
            raise WavError("truncated WAVE_FORMAT_EXTENSIBLE header")
        subformat = struct.unpack_from("<H", fmt, 24)[0]
        valid_bits = struct.unpack_from("<H", fmt, 18)[0]
        if subformat != 1:
            raise WavError(f"unsupported subformat {subformat}; only PCM is supported")
        if valid_bits and valid_bits != bits:
            raise WavError(
                f"{valid_bits} valid bits in a {bits}-bit container is not supported; "
                "use a plain 16- or 24-bit PCM WAV"
            )
        audio_format = subformat
    return audio_format, payload, bits, channels, rate


def read_wav(path: str | Path) -> WavData:
    raw = Path(path).read_bytes()
    audio_format, payload, bits, channels, rate = _read_chunks(raw)
    if audio_format != 1:
        raise WavError(f"unsupported WAV format tag {audio_format}; only PCM (1) is supported")
    if channels != 1:
        raise WavError(f"expected mono WAV, found {channels} channels")
    if bits not in (16, 24):
        raise WavError(f"unsupported bit depth {bits}; use 16 or 24 bit PCM")
    if rate not in (44100, 48000):
        raise WavError(f"unsupported sample rate {rate} Hz; use 44100 or 48000 Hz")
    width = bits // 8
    frames = len(payload) // width
    samples: list[float] = []
    if bits == 16:
        samples = [v / 32768.0 for v in struct.unpack_from(f"<{frames}h", payload, 0)]
    else:
        for i in range(frames):
            off = i * 3
            v = int.from_bytes(payload[off:off + 3], "little", signed=False)
            if v & 0x800000:
                v -= 1 << 24
            samples.append(v / 8388608.0)
    return WavData(sample_rate=rate, samples=samples, bits_per_sample=bits, path=Path(path))


def _pack_mono(samples: list[float], bits: int) -> bytes:
    ints = [int(v) for v in samples]
    if bits == 16:
        return struct.pack(f"<{len(ints)}h", *ints)
    out = bytearray()
    for v in ints:
        out += v.to_bytes(3, "little", signed=True)
    return bytes(out)


def write_wav(path: str | Path, samples: list[float], sample_rate: int, bits: int = 16) -> None:
    """Write mono PCM.  *samples* must already be integer-valued floats."""
    if bits not in (16, 24):
        raise WavError("writer supports 16 or 24 bit PCM only")
    if sample_rate not in (44100, 48000):
        raise WavError("writer supports 44100 or 48000 Hz only")
    width = bits // 8
    payload = _pack_mono(samples, bits)
    fmt = struct.pack("<HHIIHH", 1, 1, sample_rate, sample_rate * width, width, bits)
    chunks = b"fmt " + struct.pack("<I", len(fmt)) + fmt
    chunks += b"data" + struct.pack("<I", len(payload)) + payload
    if len(payload) & 1:
        chunks += b"\x00"
    header = b"RIFF" + struct.pack("<I", 4 + len(chunks)) + b"WAVE"
    Path(path).write_bytes(header + chunks)


def quantize(samples: list[float], bits: int) -> list[float]:
    """Round normalised floats to the integer grid used by *bits*; clamp to range."""
    if bits == 16:
        lo, hi = -32768, 32767
        scale = 32768.0
    else:
        lo, hi = -8388608, 8388607
        scale = 8388608.0
    out = []
    for value in samples:
        iv = int(round(value * scale))
        if iv < lo:
            iv = lo
        elif iv > hi:
            iv = hi
        out.append(float(iv))
    return out
