"""Reliability rules for leak estimation.

The rules are deliberately conservative.  When a calibration segment is too
short, too quiet, or shows several near-equal delay candidates, the direction
is reported as unreliable and left unprocessed; the other direction is still
handled normally.  Silence is never taken as a zero-gain estimate.
"""

import math

# Segment rules.
MIN_SEGMENT_SAMPLES = 4096
MIN_SEGMENT_SECONDS = 0.10

# A calibration phrase must be at least this loud (RMS, full scale) to carry
# usable signal.  -70 dBFS is far below any real phrase but above 16-bit
# quantisation noise.
SILENT_RMS = 3e-4
# And the target's own activity in the same span must not be louder than
# the source by more than this factor; otherwise the phrase is drowned.
MAX_TARGET_OVER_SOURCE = 8.0

# Active-region trimming, relative to the phrase's peak envelope.
ACTIVITY_PEAK_FRACTION = 0.05

# Correlation rules.  MIN_PEAK_RHO is how much of the target's aligned
# energy a copy must account for.  The phase-correlation peak must also
# stand this far above every other candidate (see dsp.sharp_peak), which is
# the test that rejects repeated-note ambiguities.
MIN_PEAK_RHO = 0.5
PEAK_SEPARATION = 4
MIN_EXPLAINED_DB = 3.0

# Search range for the delay, in seconds; long enough for any plausible
# microphone spacing, short enough to keep correlation cheap.
MAX_DELAY_SECONDS = 0.30


class Problem(Exception):
    """Reported as the reason a direction is unreliable."""


def check_window(rate, start, stop, total, label):
    if total <= 0:
        raise Problem("%s is empty" % label)
    if not (0 <= start < stop <= total):
        raise Problem(
            "calibration range [%d, %d) does not fit inside %s (%d samples)"
            % (start, stop, label, total))
    length = stop - start
    if length < MIN_SEGMENT_SAMPLES:
        raise Problem(
            "calibration range [%d, %d) holds %d samples; at least %d are "
            "needed" % (start, stop, length, MIN_SEGMENT_SAMPLES))
    if length < MIN_SEGMENT_SECONDS * rate:
        raise Problem(
            "calibration range [%d, %d) lasts %.1f ms; at least %.0f ms are "
            "needed" % (start, stop, 1000.0 * length / rate,
                        1000.0 * MIN_SEGMENT_SECONDS))
    return length


def locate_activity(segment, target_segment):
    """Span of ``segment`` where the source is active, in segment coords.

    ``segment`` is the source's samples, ``target_segment`` the target's over
    the same range.  Returns (start, stop, source_rms, target_rms) for the
    span, or raises Problem.  The target's activity is part of the decision
    so that a phrase played under loud material on the other mic is not
    mistaken for a clean calibration.
    """
    if not segment:
        raise Problem("source calibration segment is empty")
    peak = max((abs(value) for value in segment), default=0.0)
    source_rms = dsp_rms(segment)
    if peak <= SILENT_RMS or source_rms <= SILENT_RMS:
        raise Problem(
            "source is effectively silent here (RMS %.1f dBFS); below "
            "%.1f dBFS no leak can be measured"
            % (dsp_db(source_rms), dsp_db(SILENT_RMS)))
    target_rms = dsp_rms(target_segment)
    if target_rms > MAX_TARGET_OVER_SOURCE * source_rms:
        raise Problem(
            "target's own material is louder than the source here "
            "(%.1f dBFS vs %.1f dBFS); the phrase is drowned"
            % (dsp_db(target_rms), dsp_db(source_rms)))

    threshold = peak * ACTIVITY_PEAK_FRACTION
    first = None
    last = None
    for index, value in enumerate(segment):
        if abs(value) > threshold:
            if first is None:
                first = index
            last = index
    stop = last + 1
    if stop - first < MIN_SEGMENT_SAMPLES:
        raise Problem(
            "source is active for only %d samples; at least %d are needed"
            % (stop - first, MIN_SEGMENT_SAMPLES))
    return first, stop, source_rms, target_rms


def confirm_peak(lags, rhos, sharp_index):
    """Confirm the delay proposed by the phase curve.

    ``rhos`` measures how well an aligned copy explains the target, while
    the phase curve (which chose ``sharp_index``) measures how uniquely that
    delay is defined.  A delay needs both: a smeared phase curve means
    several delays fit equally well (checked separately), and a low
    correlation means the fitted copy is not really in the target.
    """
    rho = abs(rhos[sharp_index])
    if rho < MIN_PEAK_RHO:
        raise Problem(
            "no clear leaked copy at the best delay %+d samples "
            "(correlation %.2f is below %.2f); the target may be dominated "
            "by its own player or by noise"
            % (lags[sharp_index], rho, MIN_PEAK_RHO))
    return lags[sharp_index], rho


def dsp_rms(values):
    if not values:
        return 0.0
    total = 0.0
    for value in values:
        total += value * value
    return math.sqrt(total / len(values))


def dsp_db(value):
    if value <= 0.0:
        return float("-inf")
    return 20.0 * math.log10(value)

