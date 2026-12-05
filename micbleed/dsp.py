"""Complex FFT, normalized cross-correlation and phase correlation.

Pure standard library.  These routines only *estimate* the leak delay and
gain; the actual cancellation uses exact integer arithmetic elsewhere.
"""

import math

TWO_PI = 2.0 * math.pi


def next_pow2(value):
    if value < 1:
        return 1
    return 1 << (value - 1).bit_length()


def fft(values, invert=False):
    """In-place iterative radix-2 FFT of a list of complex numbers."""
    n = len(values)
    if n & (n - 1):
        raise ValueError("FFT length must be a power of two")
    if n == 1:
        return values
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            values[i], values[j] = values[j], values[i]
    length = 2
    sign = 1.0 if invert else -1.0
    while length <= n:
        angle = sign * TWO_PI / length
        half = length >> 1
        step = complex(math.cos(angle), math.sin(angle))
        for start in range(0, n, length):
            w = 1.0 + 0.0j
            stop = start + half
            for i in range(start, stop):
                u = values[i]
                v = values[i + half] * w
                values[i] = u + v
                values[i + half] = u - v
                w *= step
        length <<= 1
    if invert:
        scale = 1.0 / n
        for i in range(n):
            values[i] *= scale
    return values


def mean_of(values):
    if not values:
        return 0.0
    return sum(values) / len(values)


def prefix_of_squares(values):
    out = [0.0]
    running = 0.0
    for value in values:
        running += value * value
        out.append(running)
    return out


def overlap_bounds(ref_len, target_len, lag):
    """Indices of ``ref`` whose copy at ``ref[i] -> target[i + lag]`` exists."""
    start = max(0, -lag)
    stop = min(ref_len, target_len - lag)
    if stop <= start:
        return 0, 0
    return start, stop


def normalized_cross_correlation(ref, target, lags):
    """Normalized cross-correlation at the requested lags.

    Convention: ``target[t] ~= c * ref[t - lag]``.  A positive lag means the
    copy in ``target`` arrives later than in ``ref``.  Each signal has its
    own mean removed first; every lag is normalized by the overlapping
    energies, so a short overlap cannot fake a strong peak.

    Returns ``(rhos, numerators)``.
    """
    ref_mean = mean_of(ref)
    target_mean = mean_of(target)
    ref = [value - ref_mean for value in ref]
    target = [value - target_mean for value in target]
    n = next_pow2(len(ref) + len(target) + 1)
    fa = [complex(value, 0.0) for value in ref]
    fa.extend([0j] * (n - len(ref)))
    fb = [complex(value, 0.0) for value in target]
    fb.extend([0j] * (n - len(target)))
    fft(fa)
    fft(fb)
    product = [fa[i].conjugate() * fb[i] for i in range(n)]
    fft(product, invert=True)
    corr = [value.real for value in product]

    ref_sq = prefix_of_squares(ref)
    target_sq = prefix_of_squares(target)
    rhos = []
    numerators = []
    for lag in lags:
        numerator = corr[lag % n]
        start, stop = overlap_bounds(len(ref), len(target), lag)
        if stop <= start:
            rhos.append(0.0)
            numerators.append(0.0)
            continue
        ref_energy = ref_sq[stop] - ref_sq[start]
        target_energy = target_sq[stop + lag] - target_sq[start + lag]
        denominator = math.sqrt(ref_energy * target_energy)
        rhos.append(numerator / denominator if denominator > 0 else 0.0)
        numerators.append(numerator)
    return rhos, numerators


def hann(values):
    """Hann-tapered copy; the taper keeps the FFT from seeing a hard edge."""
    n = len(values)
    if n <= 1:
        return list(values)
    out = []
    for i, value in enumerate(values):
        window = 0.5 - 0.5 * math.cos(TWO_PI * i / (n - 1))
        out.append(value * window)
    return out


def gcc_phat(ref, target, lags):
    """GCC-PHAT correlation at the requested lags.

    Phase-transform cross-correlation maps a pure delayed copy to one sharp
    ridge at its delay, independent of the program material's periodicity
    or colour.  This finds the right delay on sustained notes and repeated
    phrases, where plain correlation has equally tall sidelobes at every
    period multiple.
    """
    ref_mean = mean_of(ref)
    target_mean = mean_of(target)
    ref = hann([value - ref_mean for value in ref])
    target = hann([value - target_mean for value in target])
    n = next_pow2(len(ref) + len(target) + 1)
    fa = [complex(value, 0.0) for value in ref]
    fa.extend([0j] * (n - len(ref)))
    fb = [complex(value, 0.0) for value in target]
    fb.extend([0j] * (n - len(target)))
    fft(fa)
    fft(fb)
    product = [fa[i].conjugate() * fb[i] for i in range(n)]
    floor = max(1e-12, max(abs(value) for value in product) * 1e-6)
    product = [value / max(abs(value), floor) for value in product]
    fft(product, invert=True)
    corr = [value.real for value in product]
    return [corr[lag % n] for lag in lags]


def sharp_peak(sharp, ridge=2):
    """True when the phase-correlation peak dominates away from its ridge.

    The main peak may be a few samples wide (whitening only sharpens so
    much on heavily low-passed material), so samples within ``ridge`` of it
    share the same arrival and cannot count as rivals.  A rival outside that
    ridge is what makes a delay genuinely ambiguous: a repeated note offers
    a nearly equal copy one period later.
    """
    if not sharp:
        return False
    top_index = max(range(len(sharp)), key=lambda i: abs(sharp[i]))
    peak = abs(sharp[top_index])
    if peak <= 0.0:
        return False
    rival = top_two_outside(sharp, top_index, ridge)
    return (peak - rival) / peak >= 0.5


def top_two_outside(values, index, ridge=2):
    """Largest magnitude outside ``index +- ridge``."""
    best = 0.0
    for position, value in enumerate(values):
        if abs(position - index) <= ridge:
            continue
        magnitude = abs(value)
        if magnitude > best:
            best = magnitude
    return best


def top_two(values):
    """Two largest absolute values in ``values``, as floats."""
    best = 0.0
    second = 0.0
    for value in values:
        magnitude = abs(value)
        if magnitude >= best:
            second = best
            best = magnitude
        elif magnitude > second:
            second = magnitude
    return best, second



def db(value):
    if value <= 0.0:
        return float("-inf")
    return 20.0 * math.log10(value)
