"""Reference-aligned stacking for short-exposure linear grayscale frames.

Coordinate convention
--------------------
The reference frame defines the output grid.  A frame carries an integer
shift ``(dx, dy)`` meaning: the sky feature that lands on reference pixel
``(x, y)`` lands on frame pixel ``(x + dx, y + dy)``.  To build output pixel
``(x, y)`` we therefore read frame pixel ``(x + dx, y + dy)``.  A frame
pixel ``(fx, fy)`` belongs to reference pixel ``(fx - dx, fy - dy)``.

The same mapping is used for pixel values and for masks.  A bad pixel is
excluded at its frame coordinate before the shift, so it can never land on a
different output pixel and manufacture a new bright spot in the reference
stack.  Its frame and reference positions are both reported.

Shifts are normalized against the reference frame's own declared shift, so
callers may quote absolute shifts in a common sky frame; the reference frame
always contributes at its own pixel coordinates.

Exposure handling
-----------------
Every usable sample is divided by its frame's exposure relative to the
reference frame's exposure, so samples are compared in reference-frame
linear units.  No pedestal subtraction or nonlinear stretch is applied;
inputs are assumed to be linear counts.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field, replace
from typing import Dict, List, Optional, Sequence, Tuple

# Per-frame rejection-mask codes.
MASK_USED = 0
MASK_TRANSIENT = 1
MASK_BAD = 2
MASK_OUTSIDE = 3

# Per-output-pixel status codes.
STATUS_OK = 0
STATUS_INSUFFICIENT = 1
STATUS_NO_DATA = 2

MODE_MEAN = "mean"
MODE_ROBUST = "robust"
KNOWN_MODES = (MODE_MEAN, MODE_ROBUST)

# Needed by estimate_noise for the median of |differences| of N(0,sigma^2)
# pairs: median|N(0,1)| = 0.6745.
_MEDIAN_ABS_NORMAL = 0.6744897501960817


class StackError(ValueError):
    """Raised for an input or configuration that cannot be stacked."""


@dataclass
class Frame:
    frame_id: str
    path: str
    width: int
    height: int
    bit_depth: int
    pixels: List[int]
    dx: int = 0
    dy: int = 0
    exposure: float = 1.0
    bad_mask: Optional[object] = None  # GrayImage; nonzero pixels are unusable

    def in_bounds(self, x: int, y: int) -> bool:
        return 0 <= x < self.width and 0 <= y < self.height

    def raw(self, x: int, y: int) -> int:
        return self.pixels[y * self.width + x]

    def is_bad(self, x: int, y: int) -> bool:
        if self.bad_mask is None:
            return False
        assert self.bad_mask.width == self.width
        assert self.bad_mask.height == self.height
        return self.bad_mask.pixels[y * self.width + x] != 0

    def mask_value(self, x: int, y: int) -> int:
        if self.bad_mask is None:
            return 0
        return self.bad_mask.pixels[y * self.width + x]


@dataclass
class StackSettings:
    reference: int = 0
    min_valid: int = 3
    clip_k: float = 4.0
    sigma_floor: float = 6.0
    outlier_min_samples: int = 3
    out_bit_depth: Optional[int] = None

    def validate(self, frame_count: int) -> None:
        if frame_count < 1:
            raise StackError("at least one frame is required")
        if not 0 <= self.reference < frame_count:
            raise StackError(
                "reference index %d is outside 0..%d"
                % (self.reference, frame_count - 1)
            )
        if self.min_valid < 1:
            raise StackError("min_valid must be at least 1")
        if self.outlier_min_samples < 1:
            raise StackError("outlier_min_samples must be at least 1")
        if self.clip_k < 0:
            raise StackError("clip_k must be non-negative")
        if self.sigma_floor < 0:
            raise StackError("sigma_floor must be non-negative")
        if self.out_bit_depth is not None and self.out_bit_depth not in (8, 16):
            raise StackError("out_bit_depth must be 8 or 16")


@dataclass
class StackResult:
    width: int
    height: int
    out_bit_depth: int
    scale: float
    stacks: Dict[str, List[int]] = field(default_factory=dict)
    counts: Dict[str, List[int]] = field(default_factory=dict)
    statuses: Dict[str, List[int]] = field(default_factory=dict)
    coverage: List[int] = field(default_factory=list)
    bad_count: List[int] = field(default_factory=list)
    transient_count: Dict[str, List[int]] = field(default_factory=dict)
    frame_masks: Dict[str, List[bytearray]] = field(default_factory=dict)
    aligned_masks: Dict[str, List[bytearray]] = field(default_factory=dict)
    frame_stats: List[dict] = field(default_factory=list)
    totals: Dict[str, object] = field(default_factory=dict)
    modes: Tuple[str, ...] = ()


def _median(values: Sequence[float]) -> float:
    ordered = sorted(values)
    n = len(ordered)
    if n == 0:
        raise StackError("median of an empty sample")
    mid = n // 2
    if n % 2:
        return ordered[mid]
    return 0.5 * (ordered[mid - 1] + ordered[mid])


def _mad(values: Sequence[float], center: float) -> float:
    return _median([abs(value - center) for value in values])


# The textbook 1.4826 factor turns a MAD into a standard deviation only for
# large samples.  With 3..16 residuals the MAD is biased low, which would make
# an uncorrected threshold reject ordinary noise.  These factors are the
# reciprocal of the expected 1.4826*MAD for n Gaussian residuals (Monte Carlo,
# 400k draws per n); they tend to 1.0 as n grows.
_MAD_SMALL_SAMPLE = {
    2: 1.197,
    3: 1.485,
    4: 1.362,
    5: 1.217,
    6: 1.189,
    7: 1.141,
    8: 1.128,
    9: 1.102,
    10: 1.095,
    11: 1.081,
    12: 1.077,
    13: 1.066,
    14: 1.064,
    15: 1.055,
    16: 1.055,
}


def _robust_scale(values: Sequence[float], center: float) -> float:
    n = len(values)
    mad = _mad(values, center)
    correction = _MAD_SMALL_SAMPLE.get(n, 1.0)
    return 1.4826 * mad * correction


def estimate_noise(frames: Sequence[Frame], reference: int) -> float:
    """Estimate per-pixel noise in reference-normalized sample units.

    Uses the median absolute difference between horizontally adjacent usable
    pixels.  A smooth sky, stars and thin trails occupy a small fraction of
    pixel pairs, so the median ignores them while still measuring pixel
    noise.  Returns 0.0 when no usable pair exists.
    """
    if not frames:
        raise StackError("estimate_noise needs at least one frame")
    ref_exposure = frames[reference].exposure
    estimates: List[float] = []
    for frame in frames:
        pairs: List[float] = []
        for y in range(frame.height):
            row = y * frame.width
            for x in range(frame.width - 1):
                if frame.is_bad(x, y) or frame.is_bad(x + 1, y):
                    continue
                left = frame.pixels[row + x]
                right = frame.pixels[row + x + 1]
                pairs.append(float(abs(right - left)))
        if not pairs:
            continue
        median = _median(pairs)
        sigma = median / (_MEDIAN_ABS_NORMAL * math.sqrt(2.0))
        estimates.append(sigma / (frame.exposure / ref_exposure))
    if not estimates:
        return 0.0
    return _median(estimates)


def classify_samples(
    values: Sequence[float],
    clip_k: float,
    sigma_floor: float,
    min_samples: int,
    noise_sigma: float = 0.0,
) -> Tuple[List[bool], float, Optional[float]]:
    """Return (keep mask, median center, rejection threshold).

    The center is the median, not the mean.  A faint source present in every
    frame lifts the median exactly as much as it lifts the individual frames,
    so it is kept; a bright event in a minority of frames does not move the
    median and is rejected.  The local robust scale is the median absolute
    deviation with a small-sample correction.  With only a handful of samples
    the local scale is itself noisy, so the threshold never falls below
    ``clip_k`` times the frame noise estimate ``noise_sigma``, nor below the
    absolute ``sigma_floor``.  That keeps ordinary noise from being rejected
    at nearly every pixel while still removing a transient far above noise.
    With fewer samples than ``min_samples`` no rejection is attempted.
    """
    n = len(values)
    if n == 0:
        raise StackError("classify_samples needs at least one value")
    center = _median(values)
    if n < min_samples:
        return [True] * n, center, None
    scale = _robust_scale(values, center)
    threshold = max(clip_k * scale, clip_k * noise_sigma, sigma_floor)
    keep = [abs(value - center) <= threshold for value in values]
    return keep, center, threshold


def _scale_value(value: float, scale: float, limit: int) -> Tuple[int, bool]:
    scaled = value * scale
    if scaled <= 0:
        return 0, False
    if scaled > limit:
        return limit, True
    return int(scaled + 0.5), False


def _base_mask(frame: Frame, width: int, height: int) -> bytearray:
    """Mark bad pixels and frame pixels outside the output for one frame.

    A bad pixel keeps MASK_BAD even if its reference position falls outside
    the output; that is what makes the defect traceable in both grids.
    """
    mask = bytearray(width * height)
    for fy in range(height):
        row = fy * width
        oy = fy - frame.dy
        row_outside = oy < 0 or oy >= height
        for fx in range(width):
            idx = row + fx
            if frame.bad_mask is not None and frame.bad_mask.pixels[idx] != 0:
                mask[idx] = MASK_BAD
            else:
                ox = fx - frame.dx
                if row_outside or ox < 0 or ox >= width:
                    mask[idx] = MASK_OUTSIDE
    return mask


def _count_outside(mask: Sequence[int]) -> int:
    return sum(1 for value in mask if value == MASK_OUTSIDE)


def relative_to_reference(frames: Sequence[Frame], reference: int) -> List[Frame]:
    """Return frames whose shifts are relative to the reference frame.

    The reference frame's own declared shift is subtracted, because the
    reference frame's pixel grid *is* the output grid.  This lets callers quote
    either shifts relative to the reference (where the reference is 0,0) or
    absolute shifts in a common sky frame without changing the result.
    """
    ref = frames[reference]
    return [
        replace(frame, dx=frame.dx - ref.dx, dy=frame.dy - ref.dy)
        for frame in frames
    ]


def compute_stack(
    frames: Sequence[Frame],
    settings: StackSettings,
    modes: Sequence[str] = KNOWN_MODES,
    compare: bool = True,
) -> StackResult:
    """Stack frames into the reference grid.

    ``min_valid`` is applied separately per mode: for ``mean`` it compares
    against the number of usable samples, for ``robust`` against the number of
    samples that survive outlier rejection.  Pixels below it keep their count
    and status but contribute zero brightness.
    """
    settings.validate(len(frames))
    frames = relative_to_reference(frames, settings.reference)
    modes = tuple(modes)
    if not modes:
        raise StackError("at least one combine mode is required")
    for mode in modes:
        if mode not in KNOWN_MODES:
            raise StackError("unknown combine mode %r" % (mode,))
    if compare and not (MODE_MEAN in modes and MODE_ROBUST in modes):
        compare = False
    reference = frames[settings.reference]
    width, height = reference.width, reference.height
    bit_depth = reference.bit_depth
    for frame in frames:
        if frame.width != width or frame.height != height:
            raise StackError(
                "frame %s is %dx%d, reference is %dx%d"
                % (frame.frame_id, frame.width, frame.height, width, height)
            )
        if frame.bit_depth != bit_depth:
            raise StackError(
                "frame %s is %d-bit, reference is %d-bit; linear samples of "
                "different bit depth cannot share exposure ratios"
                % (frame.frame_id, frame.bit_depth, bit_depth)
            )
        if frame.exposure <= 0:
            raise StackError("frame %s has non-positive exposure" % frame.frame_id)
    ref_exposure = reference.exposure
    effective = [frame.exposure / ref_exposure for frame in frames]
    noise_sigma = estimate_noise(frames, settings.reference)

    out_bit_depth = settings.out_bit_depth or bit_depth
    out_limit = (1 << out_bit_depth) - 1
    source_limit = (1 << bit_depth) - 1
    scale = out_limit / float(source_limit)

    total = width * height
    result = StackResult(
        width=width,
        height=height,
        out_bit_depth=out_bit_depth,
        scale=scale,
        modes=modes,
    )
    for mode in modes:
        result.stacks[mode] = [0] * total
        result.counts[mode] = [0] * total
        result.statuses[mode] = [0] * total
        result.transient_count[mode] = [0] * total
    result.coverage = [0] * total
    result.bad_count = [0] * total

    base_masks = [_base_mask(frame, width, height) for frame in frames]
    for mode in modes:
        result.frame_masks[mode] = [bytearray(mask) for mask in base_masks]
        result.aligned_masks[mode] = [
            bytearray([MASK_OUTSIDE]) * total for _frame in frames
        ]

    clipped = {mode: 0 for mode in modes}
    differing = 0
    max_abs_diff = 0
    max_diff_at: Optional[Tuple[int, int]] = None
    biggest_drops: List[Tuple[int, int, int, int]] = []

    for oy in range(height):
        out_row = oy * width
        for ox in range(width):
            idx = out_row + ox
            samples: List[float] = []
            sample_ids: List[int] = []
            bad_here = 0
            for fi, frame in enumerate(frames):
                fx = ox + frame.dx
                fy = oy + frame.dy
                if not frame.in_bounds(fx, fy):
                    continue
                if frame.is_bad(fx, fy):
                    bad_here += 1
                    for mode in modes:
                        result.aligned_masks[mode][fi][idx] = MASK_BAD
                    continue
                raw = frame.raw(fx, fy)
                samples.append(raw / effective[fi])
                sample_ids.append(fi)
            usable = len(samples)
            result.coverage[idx] = usable
            result.bad_count[idx] = bad_here

            if usable == 0:
                for mode in modes:
                    result.statuses[mode][idx] = STATUS_NO_DATA
                continue

            robust_keep: List[bool]
            if MODE_ROBUST in modes:
                robust_keep, _center, _threshold = classify_samples(
                    samples,
                    settings.clip_k,
                    settings.sigma_floor,
                    settings.outlier_min_samples,
                    noise_sigma,
                )
            else:
                robust_keep = [True] * usable

            for mode in modes:
                if mode == MODE_MEAN:
                    keep = [True] * usable
                    values = samples
                else:
                    keep = robust_keep
                    values = [
                        value
                        for value, kept in zip(samples, keep)
                        if kept
                    ]
                count = len(values)
                result.counts[mode][idx] = count
                if count >= settings.min_valid:
                    combined, was_clipped = _scale_value(
                        sum(values) / count, scale, out_limit
                    )
                    result.stacks[mode][idx] = combined
                    result.statuses[mode][idx] = STATUS_OK
                    if was_clipped:
                        clipped[mode] += 1
                else:
                    result.statuses[mode][idx] = STATUS_INSUFFICIENT

                rejected = 0
                for kept, fi in zip(keep, sample_ids):
                    frame = frames[fi]
                    frame_idx = (oy + frame.dy) * width + (ox + frame.dx)
                    if kept:
                        result.frame_masks[mode][fi][frame_idx] = MASK_USED
                        result.aligned_masks[mode][fi][idx] = MASK_USED
                    else:
                        rejected += 1
                        result.frame_masks[mode][fi][frame_idx] = MASK_TRANSIENT
                        result.aligned_masks[mode][fi][idx] = MASK_TRANSIENT
                result.transient_count[mode][idx] = rejected

            if compare:
                mean_value = result.stacks[MODE_MEAN][idx]
                robust_value = result.stacks[MODE_ROBUST][idx]
                if (
                    result.statuses[MODE_MEAN][idx] == STATUS_OK
                    and result.statuses[MODE_ROBUST][idx] == STATUS_OK
                ):
                    diff = abs(mean_value - robust_value)
                    if diff:
                        differing += 1
                        if diff > max_abs_diff:
                            max_abs_diff = diff
                            max_diff_at = (ox, oy)
                    if mean_value > robust_value:
                        biggest_drops.append(
                            (mean_value - robust_value, ox, oy, robust_value)
                        )

    if compare:
        biggest_drops.sort(key=lambda item: item[0], reverse=True)

    stats = []
    for fi, frame in enumerate(frames):
        entry = {
            "id": frame.frame_id,
            "path": frame.path,
            "shift": [frame.dx, frame.dy],
            "exposure": frame.exposure,
            "normalized_exposure": effective[fi],
            "bad_pixels": (
                0
                if frame.bad_mask is None
                else sum(1 for value in frame.bad_mask.pixels if value != 0)
            ),
            "outside_output_pixels": _count_outside(base_masks[fi]),
            "modes": {},
        }
        for mode in modes:
            mask = result.frame_masks[mode][fi]
            entry["modes"][mode] = {
                "used_pixels": sum(1 for value in mask if value == MASK_USED),
                "transient_rejected_pixels": sum(
                    1 for value in mask if value == MASK_TRANSIENT
                ),
            }
        stats.append(entry)

    coverage_hist: Dict[int, int] = {}
    for value in result.coverage:
        coverage_hist[value] = coverage_hist.get(value, 0) + 1

    totals: Dict[str, object] = {
        "output_pixels": total,
        "frames": len(frames),
        "min_valid": settings.min_valid,
        "clip_k": settings.clip_k,
        "sigma_floor": settings.sigma_floor,
        "outlier_min_samples": settings.outlier_min_samples,
        "coverage_histogram": {
            str(k): v for k, v in sorted(coverage_hist.items())
        },
        "bad_excluded_samples": sum(result.bad_count),
        "clipped_pixels": {mode: clipped[mode] for mode in modes},
    }
    for mode in modes:
        counts = result.counts[mode]
        statuses = result.statuses[mode]
        totals["valid_histogram_" + mode] = _histogram(counts)
        totals["insufficient_pixels_" + mode] = sum(
            1 for value in statuses if value == STATUS_INSUFFICIENT
        )
        totals["no_data_pixels_" + mode] = sum(
            1 for value in statuses if value == STATUS_NO_DATA
        )
        totals["used_samples_" + mode] = sum(counts)
        totals["transient_rejected_samples_" + mode] = sum(
            result.transient_count[mode]
        )
    if compare:
        totals["mean_vs_robust"] = {
            "differing_pixels": differing,
            "max_abs_difference": max_abs_diff,
            "max_difference_at": list(max_diff_at) if max_diff_at else None,
            "largest_mean_above_robust": [
                {"x": x, "y": y, "mean_minus_robust": diff, "robust": robust}
                for diff, x, y, robust in biggest_drops[:5]
            ],
        }

    result.totals = totals
    result.frame_stats = stats
    return result


def _histogram(values: Sequence[int]) -> Dict[str, int]:
    hist: Dict[int, int] = {}
    for value in values:
        hist[value] = hist.get(value, 0) + 1
    return {str(k): v for k, v in sorted(hist.items())}


def explain_point(
    frames: Sequence[Frame], settings: StackSettings, x: int, y: int
) -> dict:
    """Describe every frame's contribution to one reference coordinate.

    Each row reports the frame coordinate that was read, its raw value and
    normalized value, and whether it was used, rejected as a transient, or
    skipped because the pixel is a known bad pixel or falls outside the frame.
    """
    settings.validate(len(frames))
    frames = relative_to_reference(frames, settings.reference)
    reference = frames[settings.reference]
    ref_exposure = reference.exposure
    effective = [frame.exposure / ref_exposure for frame in frames]
    noise_sigma = estimate_noise(frames, settings.reference)
    out_bit_depth = settings.out_bit_depth or reference.bit_depth
    out_limit = (1 << out_bit_depth) - 1
    source_limit = (1 << reference.bit_depth) - 1
    scale = out_limit / float(source_limit)

    rows = []
    values: List[float] = []
    value_ids: List[int] = []
    for fi, frame in enumerate(frames):
        fx = x + frame.dx
        fy = y + frame.dy
        row = {
            "frame": frame.frame_id,
            "frame_x": fx,
            "frame_y": fy,
            "in_frame": frame.in_bounds(fx, fy),
        }
        if not row["in_frame"]:
            row.update(
                {
                    "raw": None,
                    "normalized": None,
                    "used": False,
                    "reason": "outside_frame",
                }
            )
        else:
            raw = frame.raw(fx, fy)
            normalized = raw / effective[fi]
            row.update({"raw": raw, "normalized": normalized})
            if frame.is_bad(fx, fy):
                row.update(
                    {
                        "used": False,
                        "reason": "bad_mask",
                        "mask_value": frame.mask_value(fx, fy),
                    }
                )
            else:
                row.update({"used": True, "reason": "used"})
                values.append(normalized)
                value_ids.append(fi)
        rows.append(row)

    summary = {"x": x, "y": y, "frames": rows, "modes": {}}
    if not values:
        for mode in (MODE_MEAN, MODE_ROBUST):
            summary["modes"][mode] = {
                "count": 0,
                "used_frames": [],
                "rejected_frames": [],
                "value": 0,
                "clipped": False,
                "status": "no_data",
            }
        return summary

    keep, center, threshold = classify_samples(
        values,
        settings.clip_k,
        settings.sigma_floor,
        settings.outlier_min_samples,
        noise_sigma,
    )
    kept_ids = [fi for fi, kept in zip(value_ids, keep) if kept]
    rejected_ids = [fi for fi, kept in zip(value_ids, keep) if not kept]
    kept_values = [value for value, kept in zip(values, keep) if kept]

    def mode_entry(vals, used_ids, rejected):
        count = len(vals)
        if count >= settings.min_valid:
            value, was_clipped = _scale_value(sum(vals) / count, scale, out_limit)
            status = "ok"
        else:
            value, was_clipped, status = 0, False, "insufficient"
        return {
            "count": count,
            "used_frames": [frames[fi].frame_id for fi in used_ids],
            "rejected_frames": [frames[fi].frame_id for fi in rejected],
            "value": value,
            "clipped": was_clipped,
            "status": status,
        }

    summary["modes"][MODE_MEAN] = mode_entry(values, value_ids, [])
    robust_entry = mode_entry(kept_values, kept_ids, rejected_ids)
    robust_entry["median"] = center
    robust_entry["rejection_threshold"] = threshold
    summary["modes"][MODE_ROBUST] = robust_entry
    return summary
