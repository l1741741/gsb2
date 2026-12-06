"""Non-negative delay with fractional-sample resolution.

Whole samples are a plain shift; the fractional remainder is a symmetric
windowed-sinc FIR of ``2*HALF+1`` taps.  The kernel is centred on the
fractional offset (it is non-causal by up to ``HALF`` input samples, which is
fine for offline rendering), so the branch onset is exactly the requested
delay rather than delay-plus-half-a-kernel.  The response table evaluates the
same taps, so the reported phase reflects what is actually rendered.
"""

from __future__ import annotations

import math

HALF = 16  # taps on each side of the sinc


def _sinc(x: float) -> float:
    if abs(x) < 1e-12:
        return 1.0
    return math.sin(math.pi * x) / (math.pi * x)


def _blackman(index: int, count: int) -> float:
    if count <= 1:
        return 1.0
    x = 2.0 * math.pi * index / (count - 1)
    return 0.42 - 0.5 * math.cos(x) + 0.08 * math.cos(2.0 * x)


def delay_in_samples(delay_ms: float, sample_rate: int) -> float:
    if delay_ms < 0.0:
        raise ValueError("delay must be non-negative")
    return delay_ms * sample_rate / 1000.0


def split_delay(delay_ms: float, sample_rate: int) -> tuple[int, float]:
    """Split a delay into (whole samples, fractional remainder in [0, 1))."""
    total = delay_in_samples(delay_ms, sample_rate)
    whole = int(math.floor(total + 1e-9))
    frac = total - whole
    if frac >= 1.0 - 1e-9:
        whole += 1
        frac = 0.0
    return whole, frac


def fractional_kernel(frac: float, half: int = HALF) -> list[float]:
    """Taps for offsets n = -half..half, approximating an impulse at *frac*.

    At frac = 0 this is an identity kernel; DC gain is normalised exactly.
    """
    if not (0.0 <= frac < 1.0):
        raise ValueError("fractional part must be in [0, 1)")
    count = 2 * half + 1
    taps = [_sinc(n - frac) * _blackman(n + half, count) for n in range(-half, half + 1)]
    total = sum(taps)
    if abs(total) < 1e-12:
        raise ValueError("degenerate delay kernel")
    return [t / total for t in taps]


def apply_delay(samples: list[float], delay_ms: float, sample_rate: int) -> list[float]:
    """Return *samples* delayed by *delay_ms*, keeping the same array length."""
    whole, frac = split_delay(delay_ms, sample_rate)
    n_samples = len(samples)
    if frac == 0.0:
        if whole == 0:
            return list(samples)
        out = [0.0] * n_samples
        out[whole:] = samples[:n_samples - whole]
        return out
    taps = fractional_kernel(frac)
    half = len(taps) // 2
    out = [0.0] * n_samples
    # Each tap contributes a shifted, scaled copy of the input.  Slicing keeps
    # this in C-level zip loops instead of a per-output-sample Python loop.
    for k, tap in enumerate(taps):
        offset = whole + (k - half)
        if offset >= 0:
            if offset >= n_samples:
                continue
            a, b = offset, n_samples
            src = samples
        else:
            a, b = 0, n_samples + offset
            if b <= 0:
                continue
            src = samples[-offset:]
        out[a:b] = [o + tap * s for o, s in zip(out[a:b], src)]
    return out


def delay_response(delay_ms: float, sample_rate: int, frequency: float) -> complex:
    """Complex response of the actual delay implementation at *frequency*."""
    whole, frac = split_delay(delay_ms, sample_rate)
    omega = 2.0 * math.pi * frequency / sample_rate
    if frac == 0.0:
        phase = -omega * whole
        return complex(math.cos(phase), math.sin(phase))
    taps = fractional_kernel(frac)
    half = len(taps) // 2
    total = complex(0.0, 0.0)
    for k, tap in enumerate(taps):
        n = k - half
        phase = -omega * (whole + n)
        total += tap * complex(math.cos(phase), math.sin(phase))
    return total
