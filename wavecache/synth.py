"""Deterministic synthetic PCM fixtures for verification and demos.

All fixtures are 16-bit signed stereo at 48 kHz unless noted. The pulse
positions and amplitudes are returned in the :class:`Fixture` so tests can
assert exact time alignment and spike preservation without re-deriving the
signal.
"""

from __future__ import annotations

import math
import wave
from array import array
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional


@dataclass(frozen=True)
class Pulse:
    frame: int
    amplitude: int       # signed 16-bit integer domain
    width: int = 1       # consecutive frames at the same amplitude


@dataclass
class Fixture:
    path: Path
    rate: int
    channels: int
    frames: int
    pulses: Dict[int, List[Pulse]] = field(default_factory=dict)
    note: str = ""


def _write_stereo_int16_chunked(
    path: str | Path,
    rate: int,
    frames: int,
    channels: int,
    build_chunk,
    chunk_frames: int = 65536,
) -> None:
    """Write an int16 PCM WAV in chunks; ``build_chunk(start, n) -> array('h')``."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        pos = 0
        while pos < frames:
            n = min(chunk_frames, frames - pos)
            chunk = build_chunk(pos, n)
            if len(chunk) != n * channels:
                raise RuntimeError(
                    f"chunk builder returned {len(chunk)} shorts, expected {n*channels}"
                )
            w.writeframesraw(chunk.tobytes())
            pos += n


def pulse_fixture(path: str | Path) -> Fixture:
    """Awkward-length stereo fixture with isolated 1-sample spikes.

    Frame count 143217 is not a multiple of the default base bucket 128
    (remainder 113), so the final partial tail bucket is exercised. Pulses
    differ per channel to prove time alignment is preserved independently.
    """
    rate = 48000
    channels = 2
    frames = 143217

    pulses: Dict[int, List[Pulse]] = {
        0: [
            Pulse(1000, 30000),     # strong positive spike, early
            Pulse(50000, -24000),   # strong negative spike, middle
            Pulse(140000, 18000),   # late spike (bucket 1093)
        ],
        1: [
            Pulse(2500, -26000),    # different position -> channel alignment
            Pulse(70000, 22000),
            Pulse(143100, 15000),   # just before the final partial bucket
        ],
    }

    tone_bursts = [
        # channel, start frame, length frames, frequency Hz, amplitude
        (0, 20000, 9600, 1000.0, 4000),    # 0.2 s 1 kHz burst
        (1, 90000, 14400, 600.0, 3000),     # 0.3 s 600 Hz burst
    ]

    def build_chunk(start: int, n: int) -> array:
        buf = array("h", [0]) * (n * channels)
        end = start + n
        for c, ps in pulses.items():
            for p in ps:
                for w in range(p.width):
                    f = p.frame + w
                    if start <= f < end:
                        buf[(f - start) * channels + c] = p.amplitude
        for c, t0, length, freq, amp in tone_bursts:
            t1 = t0 + length
            lo = max(start, t0)
            hi = min(end, t1)
            for f in range(lo, hi):
                j = f - t0
                v = int(amp * math.sin(2.0 * math.pi * freq * j / rate))
                buf[(f - start) * channels + c] = v
        return buf

    _write_stereo_int16_chunked(path, rate, frames, channels, build_chunk)
    return Fixture(
        path=Path(path), rate=rate, channels=channels, frames=frames,
        pulses=pulses, note="awkward 143217 frames; per-channel 1-sample pulses",
    )


def long_pulse_fixture(
    path: str | Path, seconds: int = 240, rate: int = 48000
) -> Fixture:
    """Several-minute stereo file with sparse spikes for memory checks."""
    channels = 2
    frames = seconds * rate
    pulses: Dict[int, List[Pulse]] = {0: [], 1: []}

    # One pulse every ~7 seconds, alternating channels and signs, including
    # pulses close to the tail so the last partial group is checked at scale.
    spacing = rate * 7
    f = rate * 3
    k = 0
    while f < frames - rate:
        c = k % 2
        amp = 32000 if k % 2 == 0 else -30000
        pulses[c].append(Pulse(f, amp))
        f += spacing
        k += 1
    # Explicit tail pulses inside the last second.
    pulses[0].append(Pulse(frames - 37, 29000))
    pulses[1].append(Pulse(frames - 1000, -28000))

    pulse_index: Dict[int, List[tuple[int, int]]] = {
        c: [(p.frame, p.amplitude) for p in ps] for c, ps in pulses.items()
    }

    def build_chunk(start: int, n: int) -> array:
        buf = array("h", [0]) * (n * channels)
        end = start + n
        for c, items in pulse_index.items():
            for pf, amp in items:
                if start <= pf < end:
                    buf[(pf - start) * channels + c] = amp
        return buf

    _write_stereo_int16_chunked(path, rate, frames, channels, build_chunk)
    return Fixture(
        path=Path(path), rate=rate, channels=channels, frames=frames,
        pulses=pulses, note=f"{seconds}s sparse-pulse stereo sample",
    )


def demo_fixture(path: str | Path, seconds: int = 60, rate: int = 48000) -> Fixture:
    """Musical-ish stereo demo: tones, sweeps and occasional spikes."""
    channels = 2
    frames = seconds * rate
    pulses: Dict[int, List[Pulse]] = {
        0: [Pulse(rate * 2, 26000), Pulse(rate * 37 + 1234, 22000)],
        1: [Pulse(rate * 5, -24000), Pulse(rate * 53 + 5678, 20000)],
    }

    def build_chunk(start: int, n: int) -> array:
        buf = array("h", [0]) * (n * channels)
        end = start + n
        for f in range(start, end):
            t = f / rate
            # Left: 220 Hz root with slow amplitude envelope + 880 Hz blips.
            env = 0.25 + 0.2 * math.sin(2 * math.pi * 0.1 * t)
            l = int(9000 * env * math.sin(2 * math.pi * 220 * t))
            l += int(2500 * math.sin(2 * math.pi * 1320 * t) *
                     (0.5 + 0.5 * math.sin(2 * math.pi * 0.5 * t)))
            # Right: 330 Hz with a gentle sweep.
            freq = 330 + 120 * math.sin(2 * math.pi * 0.05 * t)
            r = int(8000 * env * math.sin(2 * math.pi * freq * t))
            idx = (f - start) * channels
            buf[idx] = max(-32768, min(32767, l))
            buf[idx + 1] = max(-32768, min(32767, r))
        for c, ps in pulses.items():
            for p in ps:
                if start <= p.frame < end:
                    buf[(p.frame - start) * channels + c] = p.amplitude
        return buf

    _write_stereo_int16_chunked(path, rate, frames, channels, build_chunk)
    return Fixture(path=Path(path), rate=rate, channels=channels, frames=frames,
                   pulses=pulses, note=f"{seconds}s demo stereo with tones")
