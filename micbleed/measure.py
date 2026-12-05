"""Measurement of bleed and main-signal quality against a clean reference.

Inputs are the two recorded microphones, the two clean references (one per
player, without bleed) and the two processed outputs.  Each output is
compared with its own clean reference over named spans: the whole file, the
two calibration spans and the simultaneous span.

Three quantities are reported for each span:

* residual bleed -- the deviation of the processed output from the clean
  reference, relative to the bleed that was recorded in the same span
  (negative dB means the bleed was reduced);
* main error -- the same deviation relative to the level of the player's own
  clean signal;
* microphone noise -- the steady deviation present in the recording, so the
  reader can judge how close the main error already sits to the floor that
  no processing can remove.
"""

import math

from . import wavio

# Recorded bleed must exceed the recording's noise floor by this factor
# before a reduction figure is reported; weaker deviations are noise.
BLEED_ABOVE_NOISE = 2.0


class MeasurementError(Exception):
    pass


class SpanMeasure:
    def __init__(self, name, start, stop):
        self.name = name
        self.start = start
        self.stop = stop
        self.clean_db = None
        self.bleed_db = None
        self.main_db = None
        self.noise_before_db = None
        self.noise_after_db = None


class TrackMeasure:
    def __init__(self, name):
        self.name = name
        self.spans = []


def _rms(values):
    if not values:
        return 0.0
    total = 0.0
    for value in values:
        total += value * value
    return math.sqrt(total / len(values))


def _db(value, reference):
    if value <= 0.0:
        return float("-inf")
    if reference <= 0.0:
        return float("inf")
    return 20.0 * math.log10(value / reference)


def _percentile(values, fraction):
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, int(fraction * len(ordered)))
    return ordered[index]


def read_mono(path):
    wav = wavio.read_wav(path)
    return wav.channel(0)


def onset_position(values, start, stop, threshold):
    """First sample index in [start, stop) whose magnitude exceeds threshold.

    Used to check that a processed file occupies exactly the same sample
    positions as its recording: the phrase must start at the same index.
    """
    for index in range(start, stop):
        if abs(float(values[index])) > threshold:
            return index
    return None


def noise_level(mic, clean, start, stop):
    """Steady deviation between recording and reference inside the span.

    Microphone noise is present at every moment and does not depend on who
    is playing, so a low percentile of the sample-by-sample deviation stands
    in for it.  A phrase leaking in moves the RMS but not the percentile.
    For Gaussian noise the median absolute value is about 0.6745 sigma.
    """
    deviations = [abs(float(mic[i]) - float(clean[i]))
                  for i in range(start, stop)]
    return _percentile(deviations, 0.5) / 0.6745


def recording_noise_floor(mic, clean, full_scale, quiet=1e-3):
    """Microphone noise measured where the clean reference is quiet.

    The noise floor is a property of the recording, not of a span: measuring
    it where the reference is at silence avoids counting bleed as noise.
    """
    quiet_limit = full_scale * quiet
    deviations = [abs(float(mic[i]) - float(clean[i]))
                  for i in range(min(len(mic), len(clean)))
                  if abs(float(clean[i])) < quiet_limit]
    if deviations:
        return _percentile(deviations, 0.5) / 0.6745
    return noise_level(mic, clean, 0, min(len(mic), len(clean)))


def analyse(name, output, clean, mic, spans, full_scale=32768.0):
    """Compare one processed output with its clean reference.

    ``full_scale`` converts native sample integers to full-scale units so the
    dBFS figures are independent of the file's bit depth.
    """
    for what, data in (("output", output), ("recording", mic)):
        if len(data) != len(clean):
            raise MeasurementError(
                "%s %s has %d samples but its clean reference has %d"
                % (name, what, len(data), len(clean)))
    result = TrackMeasure(name)
    floor = recording_noise_floor(mic, clean, full_scale)
    for span_name, start, stop in spans:
        start = max(0, start)
        stop = min(stop, len(output))
        if stop <= start:
            continue
        clean_span = [float(value) for value in clean[start:stop]]
        out_span = [float(value) for value in output[start:stop]]
        mic_span = [float(value) for value in mic[start:stop]]
        clean_rms = _rms(clean_span)
        bleed_before = _rms([a - b for a, b in zip(mic_span, clean_span)])
        bleed_after = _rms([a - b for a, b in zip(out_span, clean_span)])
        noise_before = noise_level(mic, clean, start, stop)
        noise_after = _percentile(
            [abs(a - b) for a, b in zip(out_span, clean_span)], 0.5) / 0.6745

        item = SpanMeasure(span_name, start, stop)
        item.clean_db = _db(clean_rms, full_scale)
        item.main_db = _db(bleed_after, clean_rms) if clean_rms else None
        # A bleed reduction is only meaningful where the recorded deviation
        # is clearly above the microphone's own noise floor.  Otherwise the
        # span holds no bleed to remove and the ratio would describe noise
        # against noise only.
        if bleed_before > floor * BLEED_ABOVE_NOISE:
            item.bleed_db = _db(bleed_after, bleed_before)
        item.noise_before_db = _db(noise_before, full_scale)
        item.noise_after_db = _db(noise_after, full_scale)
        result.spans.append(item)
    return result


def measure_run(mic_a, mic_b, clean_a, clean_b, out_a, out_b, spans,
                label_a="A", label_b="B", full_scale=32768.0):
    results = []
    for label, mic, clean, output in (
            (label_a, mic_a, clean_a, out_a),
            (label_b, mic_b, clean_b, out_b)):
        results.append(analyse(label, output, clean, mic, spans,
                               full_scale))
    return results


def alignment_lag(recording, processed, start, stop, max_lag=64):
    """Delay that best aligns ``processed`` onto ``recording`` in a span.

    0 means the processed file occupies the same sample positions as the
    recording.  Correlation with the recording itself dominates here, so the
    value is stable even though the leak was removed.
    """
    from . import dsp
    start = max(0, start)
    stop = min(stop, len(recording), len(processed))
    if stop - start < 64:
        return None
    a = [float(v) for v in recording[start:stop]]
    b = [float(v) for v in processed[start:stop]]
    lags = list(range(-max_lag, max_lag + 1))
    rhos, _ = dsp.normalized_cross_correlation(a, b, lags)
    best = max(range(len(rhos)), key=lambda i: abs(rhos[i]))
    return lags[best], rhos[best]


def check_positions(clean, recorded, processed, spans, threshold):
    """Report phrase onsets and alignment for each span of one track."""
    lines = []
    for name, start, stop in spans:
        clean_onset = onset_position(clean, start, stop, threshold)
        if clean_onset is None:
            continue  # this player is silent in this span
        if stop > min(len(recorded), len(processed)):
            stop = min(len(recorded), len(processed))
        rec_onset = onset_position(recorded, start, stop, threshold)
        out_onset = onset_position(processed, start, stop, threshold)
        lag = alignment_lag(recorded, processed, start, stop)
        lines.append(
            "  %s [%d, %d): first sound at %d (+%d from range start);"
            " processed file aligns at %s"
            % (name, start, stop, clean_onset, clean_onset - start,
               "%+d samples" % lag[0] if lag else "not measured"))
    return lines


def format_measure(measure, show_noise=True):
    lines = ["%s versus its clean reference" % measure.name]
    for span in measure.spans:
        parts = ["%s [%d, %d)" % (span.name, span.start, span.stop)]
        if span.clean_db is None:
            parts.append("player silent")
        else:
            parts.append("main %.1f dBFS" % span.clean_db)
        if span.bleed_db is not None:
            parts.append("residual bleed %+.1f dB re recorded"
                         % span.bleed_db)
        if span.main_db is not None:
            parts.append("deviation %.1f dB re main" % span.main_db)
        if show_noise and span.noise_before_db is not None:
            parts.append("mic noise %.1f -> %.1f dBFS"
                         % (span.noise_before_db, span.noise_after_db))
        lines.append("  " + ", ".join(parts))
    return "\n".join(lines)
