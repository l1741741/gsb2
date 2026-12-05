"""Cancellation of leaked copies, computed from the original samples.

All arithmetic is integer on the shared exact grid.  A leak term reads only
from the original source array and only where that array exists: a source
shorter than the target simply has no contribution past its own end, and a
delay that would place the source copy before the file start is not applied,
so nothing wraps around from the file tail.  The output length is always the
target's own length.

The total is rounded to the target's native bit depth once, half away from
zero, and only then saturated.  Both rules are odd symmetric, so exchanging
the two inputs and their labels exchanges the two outputs and nothing else.
"""

from .fsnum import COEF_BITS, div_round_sym


class Direction:
    """One direction to cancel: source into target, with its own labels."""

    __slots__ = ("source", "target", "delay", "coef_int", "gain", "ok",
                 "label")

    def __init__(self, source, target, delay, coef_int, ok, gain=0.0,
                 label=""):
        self.source = source
        self.target = target
        self.delay = delay
        self.coef_int = coef_int
        self.gain = gain
        self.ok = ok
        self.label = label


def predict_into(total, source_units, coef_int, delay):
    """Subtract the leak prediction from ``total`` in place.

    The leak at index ``n`` is the source's own value at ``n - delay`` scaled
    by ``coef_int``; where that index falls outside the source array the
    contribution is exactly zero.  ``total`` and ``source_units`` live on the
    same exact grid, so no data is reinterpreted or resampled.
    """
    src_len = len(source_units)
    target_len = len(total)
    if coef_int == 0 or src_len == 0:
        return total
    start = max(0, -delay)
    stop = min(src_len, target_len - delay)
    if stop <= start:
        return total
    shift = COEF_BITS
    coefficient = coef_int
    for i in range(start, stop):
        total[i + delay] -= (coefficient * source_units[i]) >> shift
    return total


def round_target(total, target_bits, grid):
    """Round exact grid integers to native samples and saturate."""
    shift = grid.qbits - target_bits
    low = -(1 << (target_bits - 1))
    high = (1 << (target_bits - 1)) - 1
    out = []
    append = out.append
    for value in total:
        native = div_round_sym(value, 1 << shift) if shift else value
        if native < low:
            native = low
        elif native > high:
            native = high
        append(native)
    return out


def cancel_track(target_track, source_tracks, directions, grid):
    """Return the target's samples with every reliable leak removed.

    ``directions`` are fully labelled Direction objects.  A direction applies
    only if it is reliable, its target is this track, and its source is
    present among ``source_tracks``.  Directions aimed at the other track
    leave this track untouched, which is what keeps each track's own length
    and the two directions independent.
    """
    total = grid.lift(target_track)
    applied = []
    for direction in directions:
        if not direction.ok or direction.target is not target_track:
            continue
        source = None
        for candidate in source_tracks:
            if candidate.name == direction.source.name:
                source = candidate
                break
        if source is None or source is target_track:
            continue
        predict_into(total, grid.lift(source), direction.coef_int,
                     direction.delay)
        applied.append(direction)
    return round_target(total, target_track.bits, grid), applied
