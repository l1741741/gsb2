"""Linkwitz-Riley crossover filters.

A Linkwitz-Riley filter of order 2N is built by cascading two identical
Butterworth filters of order N.  We implement:

* 12 dB/octave (LR2) = two cascaded first-order Butterworth sections
* 24 dB/octave (LR4) = two cascaded second-order Butterworth biquads

Each section is derived from the analogue prototype with the bilinear
transform, pre-warped at the crossover frequency.  The low and high branches
share the same filter structure, so neither introduces a different processing
latency.

At the crossover an LR2 pair is 180 degrees out of phase and needs the high
branch inverted to sum flat; an LR4 pair is already in phase and needs no
inversion.  Those are the defaults; either polarity can be overridden.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

# A section is (b0, b1, b2, a1, a2) with a0 normalised to 1.  First-order
# sections use b2 = a2 = 0.
Section = tuple[float, float, float, float, float]


@dataclass(frozen=True)
class Crossover:
    sample_rate: int
    frequency: float
    order_db_per_oct: int  # 12 or 24
    low_sections: tuple[Section, ...]
    high_sections: tuple[Section, ...]


def _first_order(fc: float, fs: float, high: bool) -> Section:
    k = math.tan(math.pi * fc / fs)
    denom = 1.0 + k
    a1 = (k - 1.0) / denom
    if high:
        return (1.0 / denom, -1.0 / denom, 0.0, a1, 0.0)
    return (k / denom, k / denom, 0.0, a1, 0.0)


def _biquad(fc: float, fs: float, q: float, high: bool) -> Section:
    w0 = 2.0 * math.pi * fc / fs
    cos_w0 = math.cos(w0)
    sin_w0 = math.sin(w0)
    alpha = sin_w0 / (2.0 * q)
    a0 = 1.0 + alpha
    a1 = -2.0 * cos_w0 / a0
    a2 = (1.0 - alpha) / a0
    if high:
        b0 = (1.0 + cos_w0) / 2.0 / a0
        b1 = -(1.0 + cos_w0) / a0
        return (b0, b1, b0, a1, a2)
    b0 = (1.0 - cos_w0) / 2.0 / a0
    b1 = (1.0 - cos_w0) / a0
    return (b0, b1, b0, a1, a2)


def butterworth_sections(fc: float, fs: float, order: int, high: bool = False) -> tuple[Section, ...]:
    if order == 1:
        return (_first_order(fc, fs, high),)
    if order == 2:
        return (_biquad(fc, fs, 1.0 / math.sqrt(2.0), high),)
    raise ValueError("only first- and second-order Butterworth prototypes are implemented")


def crossover_bandwidth_ok(sample_rate: int, frequency: float) -> tuple[bool, str]:
    """Return whether *frequency* is usable at *sample_rate*, plus a reason."""
    if sample_rate not in (44100, 48000):
        return False, f"sample rate {sample_rate} Hz is not supported (use 44100 or 48000)"
    if not math.isfinite(frequency):
        return False, "crossover frequency must be a finite number"
    nyquist = sample_rate / 2.0
    if frequency <= 0.0:
        return False, "crossover frequency must be positive"
    if frequency >= nyquist:
        return False, (
            f"crossover frequency {frequency:g} Hz must lie strictly below Nyquist "
            f"({nyquist:g} Hz for {sample_rate} Hz)"
        )
    # Bilinear-transform designs become ill-conditioned very close to Nyquist.
    if frequency > 0.95 * nyquist:
        return False, (
            f"crossover frequency {frequency:g} Hz is too close to Nyquist "
            f"({nyquist:g} Hz); keep it below {0.95 * nyquist:g} Hz"
        )
    return True, ""


def default_high_polarity(order_db_per_oct: int) -> int:
    """Default high-branch polarity for a phase-correct Linkwitz-Riley sum."""
    if order_db_per_oct == 12:
        return -1
    if order_db_per_oct == 24:
        return 1
    raise ValueError("order must be 12 or 24 dB/oct")


def build_crossover(sample_rate: int, frequency: float, order_db_per_oct: int) -> Crossover:
    ok, reason = crossover_bandwidth_ok(sample_rate, frequency)
    if not ok:
        raise ValueError(reason)
    if order_db_per_oct == 12:
        prototype_order = 1
    elif order_db_per_oct == 24:
        prototype_order = 2
    else:
        raise ValueError("order must be 12 or 24 dB/oct")
    low_proto = butterworth_sections(frequency, sample_rate, prototype_order, high=False)
    high_proto = butterworth_sections(frequency, sample_rate, prototype_order, high=True)
    return Crossover(
        sample_rate=sample_rate,
        frequency=frequency,
        order_db_per_oct=order_db_per_oct,
        low_sections=low_proto + low_proto,
        high_sections=high_proto + high_proto,
    )


def apply_sections(samples: list[float], sections: tuple[Section, ...]) -> list[float]:
    """Run a cascade of biquad/first-order sections over *samples*."""
    y = samples
    for b0, b1, b2, a1, a2 in sections:
        x = y
        y = [0.0] * len(x)
        z1 = 0.0
        z2 = 0.0
        for i, xi in enumerate(x):
            yi = b0 * xi + z1
            z1 = b1 * xi - a1 * yi + z2
            z2 = b2 * xi - a2 * yi
            y[i] = yi
    return y


def frequency_response(
    sections: tuple[Section, ...], sample_rate: int, frequency: float
) -> complex:
    """Evaluate the digital cascade at *frequency* (Hz)."""
    angle = -2.0 * math.pi * frequency / sample_rate
    z = complex(math.cos(angle), math.sin(angle))
    z2 = z * z
    h = complex(1.0, 0.0)
    for b0, b1, b2, a1, a2 in sections:
        num = b0 + b1 * z + b2 * z2
        den = 1.0 + a1 * z + a2 * z2
        h *= num / den
    return h
