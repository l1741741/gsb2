"""Estimate the leak of one microphone into the other.

For a direction labelled ``A -> B`` the source track is A and the target
track is B.  The calibration segment holds A playing alone, as heard through
both microphones: B still contains the leaked copy of A.  The estimator

1. narrows the segment to the span where the source is actually active,
2. searches delays both ways around zero up to the maximum delay,
3. takes the delay named by phase-transform correlation, which stays unique
   even for sustained or repeated notes, and confirms it with normalized
   correlation,
4. refines the coefficient by least squares and checks that the leak
   explains a real share of the target's residual,
5. converts the result to an integer coefficient and reports everything the
   report needs.

Delay is an integer sample count; positive means the leaked copy in the
target arrives later than in the source.  Anything unreliable leaves the
direction unprocessed.
"""

import math

from . import detect, dsp, fsnum

SIGNAL_EPSILON = 1e-12


class LeakEstimate:
    """One direction's result plus the evidence behind it."""

    def __init__(self, source, target):
        self.source = source
        self.target = target
        self.ok = False
        self.reason = ""
        self.delay = 0
        self.rho = 0.0
        self.gain = 0.0
        self.coef_int = 0
        self.window = None       # absolute sample range actually correlated
        self.lag_range = None    # (lag_min, lag_max) searched
        self.leak_db = None
        self.rate = 48000

    @property
    def gain_db(self):
        return dsp.db(abs(self.gain))

    @property
    def polarity(self):
        return "inverted" if self.gain < 0 else "normal"

    def describe(self, rate):
        if not self.ok:
            return "%s -> %s unreliable: %s" % (
                self.source.name, self.target.name, self.reason)
        milliseconds = 1000.0 * self.delay / rate
        return (
            "%s -> %s: delay %+d samples (%+.2f ms), gain %.1f dB, "
            "polarity %s, rho %.3f, calibration [%d, %d)" % (
                self.source.name, self.target.name, self.delay, milliseconds,
                self.gain_db, self.polarity, self.rho, self.window[0],
                self.window[1]))


def _fit(ref, target, lag, ref_energy=None):
    """Least-squares c for ``target[t] ~= c * ref[t - lag]`` on the overlap."""
    start, stop = dsp.overlap_bounds(len(ref), len(target), lag)
    if stop <= start:
        return None
    rr = ref_energy(start, stop) if ref_energy else \
        sum(value * value for value in ref[start:stop])
    rt = sum(a * b for a, b in zip(ref[start:stop],
                                   target[start + lag:stop + lag]))
    if rr <= SIGNAL_EPSILON:
        return None
    return rt / rr


def _explained(target, ref, lag, coef, ref_energy=None, target_energy=None):
    """Share of the aligned target energy that the fitted copy accounts for."""
    start, stop = dsp.overlap_bounds(len(ref), len(target), lag)
    r_energy = ref_energy(start, stop) if ref_energy else \
        sum(value * value for value in ref[start:stop])
    t_energy = target_energy(start + lag, stop + lag) if target_energy else \
        sum(value * value for value in target[start + lag:stop + lag])
    predicted = coef * coef * r_energy
    if t_energy <= SIGNAL_EPSILON or predicted <= 0.0:
        return 0.0
    return predicted / t_energy


def _refine(ref, target, lags, centre, ref_energy=None, target_energy=None):
    """Best delay on a plateau around the coarse peak, by explained energy."""
    best_lag = centre
    best_score = -1.0
    for lag in lags:
        if abs(lag - centre) > detect.PEAK_SEPARATION:
            continue
        coef = _fit(ref, target, lag, ref_energy)
        if coef is None:
            continue
        score = _explained(target, ref, lag, coef, ref_energy, target_energy)
        if score > best_score:
            best_score = score
            best_lag = lag
    return best_lag


def estimate_direction(source, target, seg_start, seg_stop, rate):
    """Estimate one direction; returns a LeakEstimate that may be unreliable."""
    result = LeakEstimate(source, target)
    result.rate = rate
    try:
        detect.check_window(rate, seg_start, seg_stop, len(source),
                            source.name)
        _estimate(result, source, target, seg_start, seg_stop, rate)
    except detect.Problem as problem:
        result.ok = False
        result.reason = str(problem)
    return result


def _estimate(result, source, target, seg_start, seg_stop, rate):
    if seg_stop > len(target):
        raise detect.Problem(
            "calibration range [%d, %d) runs past the end of %s "
            "(%d samples)" % (seg_start, seg_stop, target.name,
                              len(target)))
    src_seg = [float(v) for v in source.samples[seg_start:seg_stop]]
    tgt_seg = [float(v) for v in target.samples[seg_start:seg_stop]]

    a, b, _src_rms, _tgt_rms = detect.locate_activity(
        src_seg, target_segment=tgt_seg)
    ref_mean = dsp.mean_of(src_seg[a:b])
    obs_mean = dsp.mean_of(tgt_seg[a:b])
    ref = [v - ref_mean for v in src_seg[a:b]]
    obs = [v - obs_mean for v in tgt_seg[a:b]]

    if len(ref) < detect.MIN_SEGMENT_SAMPLES:
        raise detect.Problem(
            "source is active for only %d samples; at least %d are needed"
            % (len(ref), detect.MIN_SEGMENT_SAMPLES))

    max_lag = min(int(round(detect.MAX_DELAY_SECONDS * rate)),
                  len(ref) // 2, len(obs) // 2)
    if max_lag < 1:
        raise detect.Problem("segment too short to search for a delay")
    lags = list(range(-max_lag, max_lag + 1))
    rhos, _ = dsp.normalized_cross_correlation(ref, obs, lags)

    # A sustained phrase gives correlation sidelobes at every period
    # multiple.  GCC-PHAT collapses those to a sharp ridge, so its peak
    # names the physical delay.  Across a period multiple the fit is just as
    # good, so the residual energy alone cannot separate them: the delay must
    # come from the phase curve.  If the phase curve has no clearly leading
    # peak, the delay is genuinely ambiguous and the direction is refused.
    sharp = dsp.gcc_phat(ref, obs, lags)
    sharp_index = max(range(len(sharp)), key=lambda i: abs(sharp[i]))
    if not dsp.sharp_peak(sharp):
        raise detect.Problem(
            "ambiguous delay: phase correlation has no clearly leading peak "
            "(%.3f vs %.3f); the phrase may be too periodic, too short or "
            "too quiet" % dsp.top_two(sharp))
    best_lag, best_rho = detect.confirm_peak(lags, rhos, sharp_index)
    result.lag_range = (-max_lag, max_lag)

    ref_eq = dsp.prefix_of_squares(ref)
    obs_eq = dsp.prefix_of_squares(obs)

    def ref_energy(start, stop):
        return ref_eq[stop] - ref_eq[start]

    def target_energy(start, stop):
        return obs_eq[stop] - obs_eq[start]

    coef = _fit(ref, obs, best_lag, ref_energy)
    if coef is None or abs(coef) <= SIGNAL_EPSILON:
        raise detect.Problem("estimated leak gain is negligible")

    lag = _refine(ref, obs, lags, best_lag, ref_energy, target_energy)
    coef = _fit(ref, obs, lag, ref_energy)
    if coef is None:
        raise detect.Problem("refined delay has no overlap")

    explained = _explained(obs, ref, lag, coef, ref_energy, target_energy)
    if explained <= 0.0:
        raise detect.Problem("leak explains none of the target's energy")
    # Express the leak against what is left after removing it.  A leak that
    # explains 99% of the target's energy is a strong, separable leak; a leak
    # that explains 10% sits under the target's own material and is not.
    residual = max(1.0 - explained, SIGNAL_EPSILON)
    result.leak_db = dsp.db(math.sqrt(explained / residual))
    if result.leak_db < detect.MIN_EXPLAINED_DB:
        raise detect.Problem(
            "leak explains only %.1f dB of the target; below %.1f dB it "
            "cannot be separated from the target's own material"
            % (result.leak_db, detect.MIN_EXPLAINED_DB))

    coefficient = fsnum.coef_to_int(coef)
    if coefficient == 0:
        raise detect.Problem("estimated leak gain rounds to zero")

    result.delay = lag
    result.rho = best_rho
    # Report the gain that is actually applied, not the pre-quantisation
    # real value, so the printed numbers match the output exactly.
    result.gain = fsnum.coef_from_int(coefficient)
    result.coef_int = coefficient
    result.window = (seg_start + a, seg_start + b)
    result.ok = True


def estimate_pair(track_a, track_b, seg_a, seg_b, rate):
    """Both directions.  ``seg_x`` is where track X plays alone."""
    return (
        estimate_direction(track_a, track_b, seg_a[0], seg_a[1], rate),
        estimate_direction(track_b, track_a, seg_b[0], seg_b[1], rate),
    )
