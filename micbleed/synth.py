"""Synthetic test material with a fully known clean reference.

The generator produces two microphone files plus the clean references they
were made from:

* each calibration phrase is played by one player and leaks into both
  microphones, with a signed integer delay, real gain and either polarity
  per direction;
* a simultaneous section follows, where the two players play different
  phrases at the same time, with the same leaks;
* every track keeps its own length, and the two files deliberately differ in
  length.

The clean references are written as extra WAV files so the result can be
measured against them sample by sample.
"""

import math
import random

from . import fsnum, wavio

CALIBRATION_SECONDS = 0.5
SIMULTANEOUS_SECONDS = 0.5
# Margin before each phrase, and silence between the phrases.
LEAD_IN = 0.15
GAP = 0.25



def _band_limited_noise(rng, length):
    """Two-pole low-passed noise, peak-normalized to 1."""
    raw = [rng.gauss(0.0, 1.0) for _ in range(length)]
    out = []
    p1 = 0.0
    p2 = 0.0
    for value in raw:
        p1 = 0.62 * p1 + 0.38 * value
        p2 = 0.50 * p2 + 0.50 * p1
        out.append(p2)
    peak = max((abs(value) for value in out), default=0.0)
    if peak <= 0.0:
        return out
    return [value / peak for value in out]


def _phrase(rng, length, rate):
    """A phrase: a few tones with a noise breath under them, peak near 1."""
    out = [0.0] * length
    for harmonic in range(1, 4):
        frequency = rng.uniform(140.0, 900.0) * harmonic
        amplitude = 1.0 / harmonic
        phase = rng.uniform(0.0, 2.0 * math.pi)
        for index in range(length):
            out[index] += amplitude * math.sin(
                2.0 * math.pi * frequency * index / rate + phase)
    breath = _band_limited_noise(rng, length)
    for index in range(length):
        out[index] += 0.35 * breath[index]
    # Fade in/out so the phrase starts and ends smoothly.
    fade = int(rate * 0.01)
    for index in range(fade):
        factor = index / float(fade)
        out[index] *= factor
        out[length - 1 - index] *= factor
    peak = max((abs(value) for value in out), default=0.0)
    if peak > 0.0:
        out = [value / peak for value in out]
    return out


def _place(buffer, start, samples, gain):
    for index, value in enumerate(samples):
        position = start + index
        if 0 <= position < len(buffer):
            buffer[position] += gain * value


def _quantize(values, bits):
    full = float(1 << (bits - 1))
    low = -(1 << (bits - 1))
    high = (1 << (bits - 1)) - 1
    out = []
    for value in values:
        scaled = int(math.floor(value * full + 0.5)) if value >= 0 else \
            -int(math.floor(-value * full + 0.5))
        if scaled < low:
            scaled = low
        elif scaled > high:
            scaled = high
        out.append(scaled)
    return out


class Spec:
    """What the generator produced and where every region starts."""

    def __init__(self):
        self.rate = 48000
        self.bits = 16
        self.lengths = (0, 0)
        self.cal_a = (0, 0)
        self.cal_b = (0, 0)
        self.sim = (0, 0)
        self.truth = {}
        self.paths = {}
        # A phrase is "present" at a sample where its magnitude exceeds the
        # microphone noise by a wide margin; this is what the position check
        # uses to compare recordings with processed files.
        self.onset_threshold = 200

    def describe(self):
        lines = ["rate %d Hz, %d bits" % (self.rate, self.bits)]
        lines.append("track A length %d samples, track B length %d samples"
                     % self.lengths)
        lines.append("A calibration [%d, %d), B calibration [%d, %d)"
                     % (self.cal_a + self.cal_b))
        lines.append("simultaneous [%d, %d)" % self.sim)
        for (source, target), (delay, gain) in sorted(self.truth.items()):
            lines.append(
                "%s -> %s: delay %+d, gain %+.4f (%+.1f dB), polarity %s"
                % (source, target, delay, gain, _db(gain),
                   "inverted" if gain < 0 else "normal"))
        return "\n".join(lines)


def _db(gain):
    if gain == 0:
        return float("-inf")
    return 20.0 * math.log10(abs(gain))


def generate(directory, seed=20261205, rate=48000, bits=16,
             leaks=None, lengths=None, silent_calibration=None):
    """Write the reference material and return a Spec.

    ``leaks`` maps (source, target) -> (delay, gain).  ``silent_calibration``
    is a set of track names whose calibration phrase should be silent.
    """
    rng = random.Random(seed)
    if leaks is None:
        leaks = {
            ("A", "B"): (7, 0.05),
            ("B", "A"): (-5, -0.04),
        }
    if silent_calibration is None:
        silent_calibration = set()
    if lengths is None:
        lengths = {"A": int(rate * 2.6), "B": int(rate * 2.4)}

    cal_len = int(round(CALIBRATION_SECONDS * rate))
    sim_len = int(round(SIMULTANEOUS_SECONDS * rate))
    lead = int(round(LEAD_IN * rate))
    gap = int(round(GAP * rate))

    cal_a_start = lead
    cal_b_start = lead + cal_len + gap
    sim_start = cal_b_start + cal_len + gap

    # Both files hold the same timeline, but they are given different lengths
    # so the "keep each track's own length" rule can be exercised.  The
    # shorter file ends inside the simultaneous section.
    a_len = max(lengths["A"], cal_b_start)
    b_len = max(lengths["B"], cal_b_start)

    phrase_a = _phrase(rng, cal_len, rate)
    phrase_b = _phrase(rng, cal_len, rate)
    sim_phrase_a = _phrase(rng, sim_len, rate)
    sim_phrase_b = _phrase(rng, sim_len, rate)

    clean_a = [0.0] * a_len
    clean_b = [0.0] * b_len
    if "A" not in silent_calibration:
        _place(clean_a, cal_a_start, phrase_a, 0.22)
    if "B" not in silent_calibration:
        _place(clean_b, cal_b_start, phrase_b, 0.20)
    _place(clean_a, sim_start, sim_phrase_a, 0.20)
    _place(clean_b, sim_start, sim_phrase_b, 0.18)

    noisy_a = list(clean_a)
    noisy_b = list(clean_b)
    for (source, target), (delay, gain) in leaks.items():
        clean = clean_a if source == "A" else clean_b
        buffer = noisy_a if target == "A" else noisy_b
        _add_leak(buffer, clean, delay, gain)

    # Low-level microphone noise, different for each track.
    for buffer in (noisy_a, noisy_b):
        for index in range(len(buffer)):
            buffer[index] += rng.gauss(0.0, 0.0004)

    spec = Spec()
    spec.rate = rate
    spec.bits = bits
    spec.lengths = (a_len, b_len)
    spec.cal_a = (cal_a_start, cal_a_start + cal_len)
    spec.cal_b = (cal_b_start, cal_b_start + cal_len)
    spec.sim = (sim_start, sim_start + sim_len)
    spec.truth = dict(leaks)
    spec.silent = set(silent_calibration)

    a_units = _quantize(noisy_a, bits)
    b_units = _quantize(noisy_b, bits)
    a_clean = fsnum.Track(_quantize(clean_a, bits), bits, rate, "A_clean")
    b_clean = fsnum.Track(_quantize(clean_b, bits), bits, rate, "B_clean")

    _write(directory, "A_mic.wav", a_units, rate, bits)
    _write(directory, "B_mic.wav", b_units, rate, bits)
    _write(directory, "A_clean.wav", a_clean.samples, rate, bits)
    _write(directory, "B_clean.wav", b_clean.samples, rate, bits)
    spec.paths = {
        "A": _join(directory, "A_mic.wav"),
        "B": _join(directory, "B_mic.wav"),
        "A_clean": _join(directory, "A_clean.wav"),
        "B_clean": _join(directory, "B_clean.wav"),
        "A_out": _join(directory, "A_processed.wav"),
        "B_out": _join(directory, "B_processed.wav"),
    }
    spec.clean = {"A": a_clean, "B": b_clean}
    return spec


def _add_leak(buffer, clean, delay, gain):
    """buffer[n] += gain * clean[n - delay] inside both arrays' extents."""
    n_clean = len(clean)
    n_buffer = len(buffer)
    start = max(0, -delay)
    stop = min(n_clean, n_buffer - delay)
    if stop <= start:
        return
    for index in range(start, stop):
        buffer[index + delay] += gain * clean[index]


def _join(directory, name):
    import os
    return os.path.join(directory, name)


def _write(directory, name, samples, rate, bits):
    import os
    os.makedirs(directory, exist_ok=True)
    path = _join(directory, name)
    wavio.write_wav(path, [samples], rate, bits)
