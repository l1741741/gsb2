"""Deterministic synthetic stereo pulse WAV generator.

Used by the test suite and ``scripts/validate.py`` to verify spike
preservation, per-channel alignment and tail handling without shipping any
binary fixtures.  WAV bytes are emitted in chunks so generating a several
minutes-long sample stays memory-bounded.
"""

from __future__ import annotations

import math
import os
import wave
from array import array

# Known pulse positions (frames) for the default 44.1 kHz / 2 s scenario.
# Chosen to be deliberately non-aligned with the default base bucket width
# 128 (12345 % 128 == 57, 20000 % 128 == 32).
PULSE_L_POS = 12345
PULSE_R_POS = 20000
BURST_L_POS = 40000
BURST_R_POS = 55000


def _quantize16(v: float) -> int:
    if v >= 1.0:
        return 32767
    if v <= -1.0:
        return -32768
    return int(round(v * 32768.0))


def pulse_scenario(
    frame: int,
    total_frames: int,
    *,
    variant: int = 0,
):
    """Return ``(left_float, right_float)`` for one frame.

    Scenario: low-amplitude different-frequency sine beds on both channels
    plus full-scale 1-sample pulses (opposite signs across channels) and a
    couple of short bursts.  ``variant`` shifts/extends the material so an
    overwritten file is detectably different.
    """
    sr = 44100
    shift = variant * 5000
    l = 0.05 * math.sin(2.0 * math.pi * 220.0 * frame / sr)
    r = 0.05 * math.sin(2.0 * math.pi * 330.0 * frame / sr + 0.7)

    p_l = PULSE_L_POS + shift
    p_r = PULSE_R_POS + shift
    b_l = BURST_L_POS + shift
    b_r = BURST_R_POS + shift

    if frame == p_l and p_l < total_frames:
        l = 1.0  # full-scale positive single-sample spike, left channel
    if frame == p_r and p_r < total_frames:
        r = -1.0  # full-scale negative single-sample spike, right channel

    for k in range(5):  # 5-frame +0.6 burst on left
        if frame == b_l + k and b_l + k < total_frames:
            l = 0.6
    for k in range(3):  # 3-frame -0.8 burst on right
        if frame == b_r + k and b_r + k < total_frames:
            r = -0.8

    if variant >= 1:
        # Extra marker pulse near the end for the source-change flow.
        extra = total_frames - 2000 + variant * 100
        if frame == extra:
            l = -1.0
            r = 1.0
    return l, r


def write_pulse_wav(
    path: str,
    *,
    sample_rate: int = 44100,
    seconds: float = 2.0,
    channels: int = 2,
    variant: int = 0,
    chunk_frames: int = 8192,
) -> str:
    """Write the stereo pulse scenario as 16-bit PCM WAV in chunks."""
    path = os.path.abspath(path)
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    total_frames = int(round(sample_rate * seconds))
    if channels != 2:
        raise ValueError("pulse scenario is stereo-only")

    with wave.open(path, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        written = 0
        while written < total_frames:
            n = min(chunk_frames, total_frames - written)
            block = array("h", [0]) * (n * channels)
            for i in range(n):
                frame = written + i
                l, r = pulse_scenario(frame, total_frames, variant=variant)
                block[2 * i] = _quantize16(l)
                block[2 * i + 1] = _quantize16(r)
            wf.writeframes(block.tobytes())
            written += n
    return path


def write_long_pulse_wav(
    path: str,
    *,
    seconds: float = 120.0,
    sample_rate: int = 48000,
    channels: int = 2,
    chunk_frames: int = 16384,
) -> dict:
    """Write a minutes-long stereo sample with sparse non-aligned pulses.

    One alternating full-scale pulse every 10 seconds, offset by 123 frames
    so pulse positions are not bucket-grid aligned.  Returns pulse metadata
    so validation can assert on exact frame positions.
    """
    path = os.path.abspath(path)
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    total_frames = int(round(sample_rate * seconds))
    pulse_frames: list[tuple[int, int, int]] = []  # (frame, channel, sign)
    period = 10 * sample_rate
    pulse_map: dict[int, tuple[int, int]] = {}
    k = 1
    while k * period + 123 < total_frames - 4096:
        pos = k * period + 123
        channel = (k - 1) % 2
        sign = 1 if k % 2 == 1 else -1
        pulse_frames.append((pos, channel, sign))
        pulse_map[pos] = (channel, sign)
        k += 1

    with wave.open(path, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        written = 0
        while written < total_frames:
            n = min(chunk_frames, total_frames - written)
            block = array("h", [0]) * (n * channels)
            for i in range(n):
                frame = written + i
                l = 0.03 * math.sin(2.0 * math.pi * 196.0 * frame / sample_rate)
                r = 0.03 * math.sin(2.0 * math.pi * 294.0 * frame / sample_rate + 1.1)
                pulse = pulse_map.get(frame)
                if pulse is not None:
                    channel, sign = pulse
                    if channel == 0:
                        l = float(sign)
                    else:
                        r = float(sign)
                block[2 * i] = _quantize16(l)
                block[2 * i + 1] = _quantize16(r)
            wf.writeframes(block.tobytes())
            written += n

    return {
        "path": path,
        "sample_rate": sample_rate,
        "channels": channels,
        "total_frames": total_frames,
        "duration": total_frames / sample_rate,
        "pulses": pulse_frames,
    }
