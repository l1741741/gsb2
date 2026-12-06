"""Magnitude/phase response tables for the low, high and summed branches.

The table is computed analytically from the digital filter coefficients and
the delay phase term, not from an FFT, so it stays accurate at arbitrary
frequencies and does not need a whole-file render.  For the sum the complex
responses of the two branches are added *before* taking the magnitude, which
is what makes a gain trim and a polarity cancellation distinguishable: a gain
trim lowers both branches by the same dB, while a cancellation leaves a deep
notch at the crossover.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from .delay import delay_response
from .filters import Crossover, frequency_response


@dataclass
class ResponsePoint:
    frequency: float
    low_db: float
    high_db: float
    sum_db: float
    low_phase_deg: float
    high_phase_deg: float
    sum_phase_deg: float
    sum_inverted_db: float
    sum_inverted_phase_deg: float


@dataclass
class ResponseTable:
    sample_rate: int
    points: list[ResponsePoint]
    crossover: Crossover


def _db(magnitude: float) -> float:
    if magnitude <= 0.0:
        return float("-inf")
    return 20.0 * math.log10(magnitude)


def _deg(phase: float) -> float:
    return math.degrees(phase)


def _wrap_deg(deg: float) -> float:
    while deg > 180.0:
        deg -= 360.0
    while deg < -180.0:
        deg += 360.0
    return deg


def branch_response(
    crossover: Crossover,
    frequency: float,
    *,
    delay_ms: float = 0.0,
    gain: float = 1.0,
    polarity: int = 1,
    high: bool,
) -> complex:
    sections = crossover.high_sections if high else crossover.low_sections
    h = frequency_response(sections, crossover.sample_rate, frequency)
    h *= delay_response(delay_ms, crossover.sample_rate, frequency)
    h *= gain * polarity
    return h


def analyze(
    crossover: Crossover,
    frequencies: list[float],
    *,
    low_gain: float = 1.0,
    high_gain: float = 1.0,
    low_polarity: int = 1,
    high_polarity: int = 1,
    low_delay_ms: float = 0.0,
    high_delay_ms: float = 0.0,
) -> ResponseTable:
    points: list[ResponsePoint] = []
    for f in frequencies:
        low_h = branch_response(
            crossover, f, delay_ms=low_delay_ms, gain=low_gain, polarity=low_polarity, high=False
        )
        high_h = branch_response(
            crossover, f, delay_ms=high_delay_ms, gain=high_gain, polarity=high_polarity, high=True
        )
        s = low_h + high_h
        inv = low_h - high_h
        points.append(
            ResponsePoint(
                frequency=f,
                low_db=_db(abs(low_h)),
                high_db=_db(abs(high_h)),
                sum_db=_db(abs(s)),
                low_phase_deg=_wrap_deg(_deg(math.atan2(low_h.imag, low_h.real))),
                high_phase_deg=_wrap_deg(_deg(math.atan2(high_h.imag, high_h.real))),
                sum_phase_deg=_wrap_deg(_deg(math.atan2(s.imag, s.real))),
                sum_inverted_db=_db(abs(inv)),
                sum_inverted_phase_deg=_wrap_deg(_deg(math.atan2(inv.imag, inv.real))),
            )
        )
    return ResponseTable(sample_rate=crossover.sample_rate, points=points, crossover=crossover)


def default_analysis_frequencies(crossover_frequency: float, sample_rate: int) -> list[float]:
    """Third-octave-ish grid centred on the crossover, plus the exact crossover."""
    nyquist = sample_rate / 2.0
    top = min(nyquist * 0.95, 20000.0)
    bottom = max(20.0, crossover_frequency / 16.0)
    base = [
        20.0, 25.0, 31.5, 40.0, 50.0, 63.0, 80.0, 100.0, 125.0, 160.0, 200.0,
        250.0, 315.0, 400.0, 500.0, 630.0, 800.0, 1000.0, 1250.0, 1600.0, 2000.0,
        2500.0, 3150.0, 4000.0, 5000.0, 6300.0, 8000.0, 10000.0, 12500.0, 16000.0,
        20000.0,
    ]
    freqs = [f for f in base if bottom <= f <= top]
    for mult in (0.5, 0.7071, 1.0, 1.4142, 2.0):
        f = crossover_frequency * mult
        if f < nyquist * 0.99:
            freqs.append(f)
    # Deduplicate for stable output; the exact crossover is always included.
    seen = set()
    result = []
    for f in sorted(freqs):
        key = round(f, 6)
        if key not in seen and f < nyquist:
            seen.add(key)
            result.append(f)
    return result
