"""Inter-sample (true peak) estimation kernels.

The estimator reconstructs the waveform at ``oversample`` uniformly spaced
positions between every pair of stored samples using a windowed-sinc kernel
(Kaiser window).  A frame's true-peak estimate is the largest absolute value
seen at any of those positions, including the stored sample itself.

Only the Python standard library is used; kernels are plain tuples so that the
inner loop can use ``sum(map(operator.mul, ...))``.
"""

from __future__ import annotations

import math
import operator
from functools import lru_cache

DEFAULT_HALF_WIDTH = 16
DEFAULT_BETA = 8.5
MIN_OVERSAMPLE = 4
MAX_OVERSAMPLE = 16


def _kaiser_i0(x: float) -> float:
    """Modified Bessel function of the first kind, order zero."""
    total = 1.0
    term = 1.0
    k = 1
    while True:
        term *= (x / (2.0 * k)) ** 2
        total += term
        if term < 1e-15 * total:
            return total
        k += 1


@lru_cache(maxsize=32)
def design_polyphase(
    oversample: int,
    half_width: int = DEFAULT_HALF_WIDTH,
    beta: float = DEFAULT_BETA,
) -> tuple[tuple[float, ...], ...]:
    """Return kernels for the ``oversample - 1`` intermediate positions.

    Kernel ``p`` reconstructs a value at ``n + p / oversample`` from the
    samples ``x[n - half_width + 1 .. n + half_width]``.  Its coefficients are
    ordered for those ``2 * half_width`` samples.
    """
    if isinstance(oversample, bool) or not isinstance(oversample, int):
        raise ValueError("oversample must be an integer (got %r)" % (oversample,))
    if oversample < MIN_OVERSAMPLE:
        raise ValueError(
            "oversample must be an integer >= %d (got %r)"
            % (MIN_OVERSAMPLE, oversample)
        )
    if oversample > MAX_OVERSAMPLE:
        raise ValueError(
            "oversample must be <= %d (got %r)" % (MAX_OVERSAMPLE, oversample)
        )
    if not isinstance(half_width, int) or half_width < 4:
        raise ValueError("half_width must be an integer >= 4")

    denom_i0 = _kaiser_i0(beta)
    phases: list[tuple[float, ...]] = []
    for p in range(1, oversample):
        tau = p / float(oversample)
        coeffs: list[float] = []
        for k in range(-half_width + 1, half_width + 1):
            d = k - tau
            if d == 0.0:
                sinc = 1.0
            else:
                sinc = math.sin(math.pi * d) / (math.pi * d)
            u = d / float(half_width)
            if u >= 1.0 or u <= -1.0:
                window = 0.0
            else:
                window = _kaiser_i0(beta * math.sqrt(1.0 - u * u)) / denom_i0
            coeffs.append(sinc * window)

        normaliser = sum(coeffs)
        if normaliser == 0.0:  # pragma: no cover - defensive
            raise ValueError("degenerate interpolation kernel")
        phases.append(tuple(c / normaliser for c in coeffs))
    return tuple(phases)


def frame_peak(window, phases, center_index: int) -> float:
    """Largest |value| at the base sample or any intermediate position.

    ``window`` must contain ``2 * half_width`` consecutive samples.
    """
    peak = abs(window[center_index])
    mul = operator.mul
    for coeffs in phases:
        value = abs(sum(map(mul, coeffs, window)))
        if value > peak:
            peak = value
    return peak


def linear_to_db(value: float, floor_db: float = -200.0) -> float:
    """Convert a linear full-scale amplitude to dB (dBFS / dBTP)."""
    if value <= 0.0:
        return floor_db
    return 20.0 * math.log10(value)


def db_to_linear(db: float) -> float:
    return 10.0 ** (db / 20.0)
