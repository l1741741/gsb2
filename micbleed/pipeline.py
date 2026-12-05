"""Run both directions of one stereo pair.

Both outputs are computed from the two *original* recordings: output A never
feeds output B or vice versa, a direction that cannot be estimated leaves its
target exactly as recorded, and each output keeps its own input's length.
Swapping the file inputs and their labels therefore swaps the two outputs and
nothing else.
"""

from . import cancel, estimate, fsnum, validate, wavio


class PairError(Exception):
    pass


class PairRun:
    """Everything produced by one pair run, including the evidence."""

    def __init__(self, tracks, labels, grid, estimates, outputs, applied,
                 rate, bits, output_paths=None):
        self.tracks = tracks
        self.labels = labels
        self.grid = grid
        self.estimates = estimates
        self.outputs = outputs
        self.applied = applied
        self.rate = rate
        self.bits = bits
        self.output_paths = dict(output_paths or {})

    def applied_for(self, label):
        return [d for d in self.applied if d.target.name == label]

    def describe(self):
        lines = ["sample rate %d Hz, exact grid 2**-%d, output depth %d bits"
                 % (self.rate, self.grid.qbits, self.bits)]
        for est in self.estimates:
            lines.append(est.describe(self.rate))
        for direction in self.applied:
            lines.append(
                "applied %s -> %s: delay %+d samples, gain %.1f dB, "
                "polarity %s"
                % (direction.source.name, direction.target.name,
                   direction.delay,
                   20.0 * _log10(abs(direction.gain))
                   if direction.gain else float("-inf"),
                   "inverted" if direction.gain < 0 else "normal"))
        for track in self.tracks:
            removed = self.applied_for(track.name)
            if removed:
                lines.append("%s: %d samples, %d leak direction(s) removed"
                             % (track.name, len(track), len(removed)))
            else:
                lines.append("%s: %d samples, left as recorded"
                             % (track.name, len(track)))
        return "\n".join(lines)


def _log10(value):
    import math
    return math.log10(value) if value > 0 else float("-inf")


def load_pair(path_a, path_b, label_a, label_b):
    try:
        wav_a = wavio.read_wav(path_a)
        wav_b = wavio.read_wav(path_b)
    except wavio.WavError as error:
        raise PairError(str(error))
    if wav_a.rate != wav_b.rate:
        raise PairError(
            "sample rates differ: %s is %d Hz but %s is %d Hz"
            % (path_a, wav_a.rate, path_b, wav_b.rate))
    track_a = fsnum.Track(wav_a.channel(0), wav_a.bits, wav_a.rate,
                          label_a, path_a)
    track_b = fsnum.Track(wav_b.channel(0), wav_b.bits, wav_b.rate,
                          label_b, path_b)
    return track_a, track_b


def process_pair(path_a, path_b, seg_a, seg_b, out_a, out_b,
                 label_a="A", label_b="B", allow_existing=False):
    """Estimate both directions, cancel both, and write the two outputs."""
    if label_a == label_b:
        raise PairError("the two labels must differ")
    track_a, track_b = load_pair(path_a, path_b, label_a, label_b)
    try:
        seg_a = validate.read_range(seg_a, "a_solo")
        seg_b = validate.read_range(seg_b, "b_solo")
        validate.check_outputs((path_a, path_b),
                               {"--out-a": out_a, "--out-b": out_b},
                               allow_existing)
    except validate.InputError as error:
        raise PairError(str(error))
    run = process_tracks(track_a, track_b, seg_a, seg_b)
    try:
        wavio.write_wav(out_a, [run.outputs[label_a]], run.rate,
                        track_a.bits)
        wavio.write_wav(out_b, [run.outputs[label_b]], run.rate,
                        track_b.bits)
    except (wavio.WavError, OSError) as error:
        raise PairError(str(error))
    run.output_paths = {label_a: out_a, label_b: out_b}
    return run


def process_tracks(track_a, track_b, seg_a, seg_b):
    """Core processing on two in-memory tracks, identical to the file path."""
    if track_a.rate != track_b.rate:
        raise PairError("tracks have different sample rates")
    rate = track_a.rate
    bits = max(track_a.bits, track_b.bits)
    grid = fsnum.common_grid([track_a, track_b])

    # Estimation uses the same exact grid values as cancellation, so a
    # coefficient estimated on a 16-bit source against a 24-bit target lives
    # in one common scale.
    est_a = fsnum.Track(grid.lift(track_a), grid.qbits, rate, track_a.name)
    est_b = fsnum.Track(grid.lift(track_b), grid.qbits, rate, track_b.name)

    estimates = estimate.estimate_pair(est_a, est_b, seg_a, seg_b, rate)

    directions = []
    for est in estimates:
        directions.append(cancel.Direction(
            source=track_a if est.source.name == track_a.name else track_b,
            target=track_b if est.target.name == track_b.name else track_a,
            delay=est.delay, coef_int=est.coef_int, ok=est.ok,
            gain=est.gain, label=est.source.name))

    out_a, applied_a = cancel.cancel_track(
        track_a, [track_b], directions, grid)
    out_b, applied_b = cancel.cancel_track(
        track_b, [track_a], directions, grid)

    outputs = {track_a.name: out_a, track_b.name: out_b}
    return PairRun([track_a, track_b], (track_a.name, track_b.name), grid,
                   estimates, outputs, applied_a + applied_b, rate, bits)
