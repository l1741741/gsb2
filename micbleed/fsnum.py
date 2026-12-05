"""Exact integer sample arithmetic, shared grid, and final rounding.

Every mono track is kept as native integer PCM plus its container bit depth.
Lifting onto the shared grid is a left shift, so samples stay exact and two
files that hold the same value always yield the same integer, whichever file
was read first.  Leak coefficients are integers in units of 2**-COEF_BITS.
Prediction, subtraction and the sum are Python integer operations (arbitrary
precision), so no intermediate overflow is possible.  Rounding happens once,
at the end, half away from zero; that rule is odd symmetric, and saturation
is also odd symmetric, so swapping the two inputs and their labels swaps the
two outputs exactly.
"""

COEF_BITS = 24


class GridError(Exception):
    pass


class Track:
    """One mono channel: native integer samples and its bit depth."""

    __slots__ = ("samples", "bits", "rate", "name", "path")

    def __init__(self, samples, bits, rate, name="track", path=""):
        self.samples = samples
        self.bits = bits
        self.rate = rate
        self.name = name
        self.path = path

    def __len__(self):
        return len(self.samples)

    def __repr__(self):
        return "Track(%s, %d bits, %d samples, %d Hz)" % (
            self.name, self.bits, len(self.samples), self.rate)


class Grid:
    """Common exact grid whose step is 2**-qbits of full scale."""

    __slots__ = ("qbits",)

    def __init__(self, qbits):
        self.qbits = qbits

    def lift(self, track):
        shift = self.qbits - track.bits
        if shift < 0:
            raise GridError("track %r is wider than the shared grid"
                            % track.name)
        if shift == 0:
            return list(track.samples)
        return [value << shift for value in track.samples]

    def __repr__(self):
        return "Grid(qbits=%d)" % self.qbits


def common_grid(tracks):
    return Grid(max(track.bits for track in tracks))


def div_round_sym(numerator, denominator):
    """Exact integer division, rounded half away from zero."""
    if denominator <= 0:
        raise ValueError("denominator must be positive")
    half = denominator // 2
    if numerator >= 0:
        return (numerator + half) // denominator
    return -((-numerator + half) // denominator)


def _round_half_away(value):
    if value >= 0:
        return int(value + 0.5)
    return -int(-value + 0.5)


def coef_to_int(coef):
    return _round_half_away(coef * (1 << COEF_BITS))


def coef_from_int(coef_int):
    return coef_int / float(1 << COEF_BITS)


def shift_round(value, shift):
    """Round ``value / 2**shift`` half away from zero (shift >= 0)."""
    if shift == 0:
        return value
    half = 1 << (shift - 1)
    if value >= 0:
        return (value + half) >> shift
    return -((-value + half) >> shift)
