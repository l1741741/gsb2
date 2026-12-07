"""Four-angle polarization fit, classification, and reflection suppression."""

from __future__ import annotations

import math
from dataclasses import dataclass

from .alignment import AlignedStack
from .arrays import FloatPlane, Mask

ANGLES_DEG = (0.0, 45.0, 90.0, 135.0)

# Pixel classes used by statistics, masks, and the sample table.
# Numeric codes index the per-pixel ``classification`` bytearray; the string
# names are the externally visible labels in CSV output and reports.
CODE_ESTIMATED = 0
CODE_UNCERTAIN = 1
CODE_UNRELIABLE = 2
CLASS_ESTIMATED = "bright_spot"        # reliable fit, angle resolved
CLASS_UNCERTAIN = "angle_uncertain"    # reliable fit, modulation too small
CLASS_UNRELIABLE = "not_estimable"     # clipping or outside valid region
CLASS_NAMES = (CLASS_ESTIMATED, CLASS_UNCERTAIN, CLASS_UNRELIABLE)


@dataclass
class FitResult:
    """Per-pixel fit products and the three-way classification."""

    mean: FloatPlane
    amplitude: FloatPlane
    peak_angle: FloatPlane       # degrees, 0..180; NaN where not resolved
    minimum: FloatPlane          # mean - amplitude, may be negative pre-clip
    classification: bytearray    # 0 estimated, 1 uncertain, 2 unreliable
    reliable: Mask
    overexposed: Mask            # any angle clipped
    outside_valid: Mask          # any angle outside the common valid region
    clip_fraction: float         # fraction of pixels at the codec ceiling
    uncertain_fraction: float
    unreliable_fraction: float
    max_value: int


def is_overexposed(value, max_value):
    """A sample at the codec ceiling carries no trustworthy level."""
    return value >= max_value - 0.5


def fit_stack(stack, angle_threshold=0.05):
    """Fit I(theta) = mean + a*cos(2theta) + b*sin(2theta) per pixel.

    With four samples at 0/45/90/135 degrees the least-squares solution is
    exact:

        mean      = (I0 + I45 + I90 + I135) / 4
        a (cos)   = (I0 - I90) / 2
        b (sin)   = (I45 - I135) / 2
        amplitude = hypot(a, b)
        peak      = atan2(b, a) / 2, wrapped to [0, 180)

    A pixel is *not estimable* when any angle is clipped or lies outside the
    common valid region. Among the rest it is *angle uncertain* when the
    modulation amplitude is below ``angle_threshold`` times the mean.
    """
    width, height = stack.images[0].width, stack.images[0].height
    n = width * height
    max_value = stack.max_value

    mean = FloatPlane(width, height)
    amplitude = FloatPlane(width, height)
    peak_angle = FloatPlane(width, height)
    minimum = FloatPlane(width, height)
    classification = bytearray(n)
    reliable = Mask(width, height)
    overexposed = Mask(width, height)
    outside_valid = Mask(width, height)

    planes = stack.images
    p0, p1, p2, p3 = (p.values for p in planes)

    n_uncertain = 0
    n_unreliable = 0
    n_clipped = 0

    for i in range(n):
        v0, v1, v2, v3 = p0[i], p1[i], p2[i], p3[i]
        clipped = (
            is_overexposed(v0, max_value)
            or is_overexposed(v1, max_value)
            or is_overexposed(v2, max_value)
            or is_overexposed(v3, max_value)
        )
        invalid = not stack.valid.bits[i]
        if clipped:
            n_clipped += 1
            overexposed.bits[i] = 1
        if invalid:
            outside_valid.bits[i] = 1

        m = (v0 + v1 + v2 + v3) * 0.25
        a = (v0 - v2) * 0.5
        b = (v1 - v3) * 0.5
        amp = math.hypot(a, b)

        mean.values[i] = m
        amplitude.values[i] = amp
        minimum.values[i] = m - amp

        if clipped or invalid:
            classification[i] = 2
            n_unreliable += 1
            peak_angle.values[i] = math.nan
            continue

        reliable.bits[i] = 1
        # A zero-mean pixel is necessarily all-zero (nonnegative samples),
        # so it carries no angle information either.
        if amp <= 0.0 or (m > 0.0 and amp / m < angle_threshold):
            classification[i] = CODE_UNCERTAIN
            n_uncertain += 1
            peak_angle.values[i] = math.nan
        else:
            classification[i] = CODE_ESTIMATED
            angle = math.degrees(math.atan2(b, a)) * 0.5
            if angle < 0:
                angle += 180.0
            peak_angle.values[i] = angle

    total = n
    return FitResult(
        mean=mean,
        amplitude=amplitude,
        peak_angle=peak_angle,
        minimum=minimum,
        classification=classification,
        reliable=reliable,
        overexposed=overexposed,
        outside_valid=outside_valid,
        clip_fraction=n_clipped / total,
        uncertain_fraction=n_uncertain / total,
        unreliable_fraction=n_unreliable / total,
        max_value=max_value,
    )


@dataclass
class SuppressionResult:
    """Reflection-suppressed reference image and its clipping bookkeeping."""

    reference: FloatPlane          # pre-clip values, may be negative
    reference_clipped: FloatPlane  # clipped to the codec range
    negative_clip_count: int       # pixels clamped from a negative value
    high_clip_count: int           # pixels clamped above the codec ceiling
    preserved_uniform: Mask        # uniform bright markers left untouched
    reduction: float
    uniform_threshold: float


def suppress_reflection(
    fit,
    reduction=1.0,
    preserve_uniform=True,
    uniform_threshold=0.05,
):
    """Build the weak-reflection reference image.

    The estimated minimum brightness is ``mean - amplitude``. ``reduction``
    interpolates how much of the angle-dependent component is removed:

        reference = mean - reduction * amplitude

    ``reduction=1.0`` (default) uses the estimated minimum; ``0.0`` keeps the
    per-pixel mean unchanged. Uniform bright markers (modulation below
    ``uniform_threshold`` relative to the mean, e.g. white labels) keep their
    mean brightness regardless of ``reduction``.
    """
    if not 0.0 <= reduction <= 1.0:
        raise ValueError("reduction must lie within [0, 1]")
    width, height = fit.mean.width, fit.mean.height
    n = width * height
    max_value = fit.max_value

    reference = FloatPlane(width, height)
    reference_clipped = FloatPlane(width, height)
    preserved = Mask(width, height)

    neg_clip = 0
    high_clip = 0

    for i in range(n):
        m = fit.mean.values[i]
        amp = fit.amplitude.values[i]
        is_uniform = (
            fit.classification[i] == CODE_UNCERTAIN
            and m >= uniform_threshold * max_value
        )
        if preserve_uniform and is_uniform:
            value = m
            preserved.bits[i] = 1
        else:
            value = m - reduction * amp
        reference.values[i] = value
        if value < 0.0:
            reference_clipped.values[i] = 0.0
            neg_clip += 1
        elif value > max_value:
            reference_clipped.values[i] = float(max_value)
            high_clip += 1
        else:
            reference_clipped.values[i] = value

    return SuppressionResult(
        reference=reference,
        reference_clipped=reference_clipped,
        negative_clip_count=neg_clip,
        high_clip_count=high_clip,
        preserved_uniform=preserved,
        reduction=reduction,
        uniform_threshold=uniform_threshold,
    )
