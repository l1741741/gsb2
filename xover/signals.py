"""Generated test signals: a unit impulse and a short log sweep."""

from __future__ import annotations

import math

from .wavio import quantize


def make_impulse(sample_rate: int, duration_ms: float = 200.0, amplitude: float = 0.9) -> tuple[list[float], int]:
    """Return (normalised samples, impulse frame index)."""
    n = int(round(duration_ms * sample_rate / 1000.0))
    if n <= 0:
        raise ValueError("impulse duration must be positive")
    samples = [0.0] * n
    index = n // 4
    samples[index] = amplitude
    return samples, index


def make_sweep(
    sample_rate: int,
    duration_ms: float = 500.0,
    start_hz: float = 150.0,
    end_hz: float = 10000.0,
    amplitude: float = 0.5,
) -> list[float]:
    """Logarithmic sweep with short cosine fade-in/out to avoid clicks."""
    if not (0.0 < start_hz < end_hz):
        raise ValueError("sweep must rise from a positive start below the end")
    if end_hz >= sample_rate / 2.0:
        raise ValueError("sweep end must stay below Nyquist")
    n = int(round(duration_ms * sample_rate / 1000.0))
    if n <= 0:
        raise ValueError("sweep duration must be positive")
    ratio = end_hz / start_hz
    log_ratio = math.log(ratio)
    raw = []
    for i in range(n):
        t = i / n
        phase = 2.0 * math.pi * start_hz * (duration_ms / 1000.0) * (math.exp(t * log_ratio) - 1.0) / log_ratio
        raw.append(math.sin(phase))
    fade = max(1, int(0.005 * sample_rate))
    for i in range(min(fade, n)):
        w = 0.5 - 0.5 * math.cos(math.pi * i / fade)
        raw[i] *= w
        raw[n - 1 - i] *= w
    peak = max(abs(v) for v in raw) or 1.0
    return [v / peak * amplitude for v in raw]


def integer_signal_for_bits(samples: list[float], bits: int) -> list[float]:
    """Convert generated normalised floats into integer-valued output units."""
    return quantize(samples, bits)
