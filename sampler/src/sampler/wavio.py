"""Minimal dependency-free PCM WAV input/output.

Reads 8/16/24/32-bit integer PCM WAV files (mono or stereo) into normalized
float sample arrays. Writes 16-bit PCM WAV. Only the stdlib ``wave`` module is
used, so the renderer works without numpy.
"""

from __future__ import annotations

import math
import wave
from array import array


class WavError(Exception):
    """Raised when a WAV file cannot be read as supported integer PCM."""


def _decode_pcm(raw: bytes, width: int, channels: int) -> list[list[float]]:
    """Decode raw little-endian integer PCM into per-channel float lists."""
    frame_count = len(raw) // (width * channels)
    out = [[0.0] * frame_count for _ in range(channels)]

    if width == 1:
        # 8-bit PCM is unsigned, centered at 128.
        for i in range(frame_count):
            base = i * channels
            for ch in range(channels):
                out[ch][i] = (raw[base + ch] - 128) / 128.0
        return out

    sign_max = float(1 << (8 * width - 1))

    for i in range(frame_count):
        base = i * channels * width
        for ch in range(channels):
            off = base + ch * width
            value = int.from_bytes(raw[off:off + width], "little", signed=True)
            out[ch][i] = value / sign_max
    return out


def read_wav(path: str) -> dict:
    """Read a PCM WAV file.

    Returns a dict with ``sample_rate``, ``channels`` and ``data`` (a list of
    per-channel float lists, values in the -1..1 range).
    """
    try:
        with wave.open(path, "rb") as wf:
            channels = wf.getnchannels()
            width = wf.getsampwidth()
            sample_rate = wf.getframerate()
            frames = wf.getnframes()
            raw = wf.readframes(frames)
    except (wave.Error, EOFError, OSError) as exc:
        raise WavError(f"cannot read WAV {path!r}: {exc}") from exc

    if width not in (1, 2, 3, 4):
        raise WavError(
            f"unsupported sample width {width * 8} bit in {path!r}; "
            "expected 8/16/24/32-bit integer PCM"
        )
    if channels not in (1, 2):
        raise WavError(f"unsupported channel count {channels} in {path!r}")

    return {
        "sample_rate": sample_rate,
        "channels": channels,
        "data": _decode_pcm(raw, width, channels),
    }


def write_wav(path: str, sample_rate: int, channels_data: list[list[float]]) -> None:
    """Write normalized float channels as a 16-bit PCM WAV file."""
    channels = len(channels_data)
    frames = len(channels_data[0])
    if any(len(ch_data) != frames for ch_data in channels_data):
        raise WavError("all output channels must have the same length")

    pcm = array("h", [0]) * (frames * channels)
    idx = 0
    for i in range(frames):
        for ch in range(channels):
            sample = channels_data[ch][i]
            if sample >= 1.0:
                value = 32767
            elif sample <= -1.0:
                value = -32768
            else:
                value = int(math.floor(sample * 32768.0))
            pcm[idx] = value
            idx += 1

    with wave.open(path, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm.tobytes())
