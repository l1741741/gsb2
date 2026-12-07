"""Rational-time timeline, hard cuts (shots) and shutter sampling plans.

Every time value in this module is a :class:`fractions.Fraction`, so frame
rates such as ``24000/1001`` and shutter lengths such as ``1/12`` stay exact
until they are converted to floating point for pixel accumulation.

Time convention
--------------
* Input frame ``i`` (sorted numbered PNG, 0-based index) occupies the
  half-open interval ``[i / fps_in, (i + 1) / fps_in)`` seconds.
* Output frame ``k`` is sampled at ``t_k = k / fps_out`` (unless an explicit
  frame count / times are supplied).
* With ``--anchor center`` (default) its exposure window is
  ``[t_k - shutter/2, t_k + shutter/2)``; with ``start`` it is
  ``[t_k, t_k + shutter)``.
* A hard cut list splits ``[0, duration)`` into shots.  The sample time
  determines the shot using half-open semantics: a sample exactly on a cut
  belongs to the shot *starting* at that cut.
* The exposure window is clipped to the sample's shot before intersections
  are computed, and contribution weights are renormalized over the clipped
  coverage.
"""

from __future__ import annotations

import bisect
import math
from dataclasses import dataclass
from fractions import Fraction
from typing import Iterable, Sequence


def parse_rate(value: object) -> Fraction:
    """Parse a frame rate such as ``24``, ``24000/1001`` or ``23.976``."""
    if isinstance(value, Fraction):
        rate = value
    else:
        text = str(value).strip()
        if not text:
            raise ValueError("frame rate must not be empty")
        if "/" in text:
            num, den = text.split("/", 1)
            rate = Fraction(int(num.strip()), int(den.strip()))
        else:
            # Fraction accepts exact decimal strings ("23.976" -> 2997/125).
            rate = Fraction(text)
    if rate <= 0:
        raise ValueError(f"frame rate must be positive, got {value!r}")
    return rate


def parse_seconds(value: object) -> Fraction:
    """Parse a time/duration in seconds; ``1/12`` and ``0.5`` are exact."""
    if isinstance(value, Fraction):
        return value
    text = str(value).strip()
    if text.endswith(("s", "S")):
        text = text[:-1].strip()
    if not text:
        raise ValueError("time value must not be empty")
    return Fraction(text)


def fraction_to_float(value: Fraction) -> float:
    return float(value)


@dataclass(frozen=True)
class FrameSpan:
    """Half-open time segment owned by one input frame."""

    index: int
    start: Fraction
    end: Fraction

    @property
    def duration(self) -> Fraction:
        return self.end - self.start


class Timeline:
    """The input frame sequence laid on a rational time axis."""

    def __init__(self, frame_count: int, fps_in: object):
        if not isinstance(frame_count, int) or frame_count < 1:
            raise ValueError("frame_count must be a positive integer")
        self.frame_count = frame_count
        self.fps_in = parse_rate(fps_in)
        self.frame_dt: Fraction = Fraction(1, 1) / self.fps_in
        self.frames: tuple[FrameSpan, ...] = tuple(
            FrameSpan(i, i * self.frame_dt, (i + 1) * self.frame_dt)
            for i in range(frame_count)
        )
        self.duration: Fraction = frame_count * self.frame_dt

    def frame_at_time(self, t: Fraction) -> FrameSpan:
        """Return the input frame owning half-open instant ``t``."""
        idx = int(t * self.fps_in)  # t >= 0 -> floor
        if idx < 0 or idx >= self.frame_count:
            raise IndexError(
                f"sample time {t}s is outside the sequence "
                f"[0, {self.duration})"
            )
        return self.frames[idx]


@dataclass(frozen=True)
class Shot:
    """A contiguous shot between two hard-cut boundaries."""

    id: int
    start: Fraction
    end: Fraction


class ShotTable:
    """Hard-cut boundaries and the shots they define."""

    def __init__(self, cuts: Iterable[object] = (), duration: Fraction | None = None):
        if duration is None:
            raise ValueError("duration is required")
        self.duration: Fraction = duration
        bounds: set[Fraction] = {Fraction(0), duration}
        for cut in cuts:
            ct = cut if isinstance(cut, Fraction) else parse_seconds(cut)
            if ct < 0 or ct > duration:
                raise ValueError(
                    f"hard cut at {ct}s is outside the sequence duration "
                    f"{duration}s"
                )
            bounds.add(ct)
        self.bounds: tuple[Fraction, ...] = tuple(sorted(bounds))
        self.cuts: tuple[Fraction, ...] = self.bounds[1:-1]
        self.shots: tuple[Shot, ...] = tuple(
            Shot(i, start, end)
            for i, (start, end) in enumerate(zip(self.bounds, self.bounds[1:]))
        )
        self._starts = [shot.start for shot in self.shots]

    def shot_at(self, t: Fraction) -> Shot:
        """Shot containing half-open instant ``t`` (a cut belongs to the new shot)."""
        if t < 0 or t >= self.duration:
            raise IndexError(
                f"sample time {t}s is outside the sequence [0, {self.duration})"
            )
        idx = bisect.bisect_right(self._starts, t) - 1
        return self.shots[idx]


@dataclass(frozen=True)
class Contribution:
    """One input frame's share of an output frame's exposure."""

    frame_index: int
    src_start: Fraction
    src_end: Fraction
    #: Actually used sub-interval of the source frame (intersection, or the
    #: whole frame for a zero-shutter point sample).
    use_start: Fraction
    use_end: Fraction
    use_seconds: Fraction
    #: Normalized temporal weight; contributions of one plan sum to exactly 1.
    weight: Fraction

    @property
    def weight_float(self) -> float:
        return float(self.weight)


@dataclass(frozen=True)
class SamplePlan:
    """Complete timing/weight plan for one output frame."""

    out_index: int
    sample_time: Fraction
    shutter: Fraction
    anchor: str
    window_start: Fraction
    window_end: Fraction
    shot: Shot
    #: Exposure window after clipping to the sample's shot.
    clipped_start: Fraction
    clipped_end: Fraction
    #: True for shutter length 0: the owning original frame is used whole.
    point_sample: bool
    contributions: tuple[Contribution, ...]

    @property
    def covered_seconds(self) -> Fraction:
        """Actual time covered by the (possibly clipped) exposure window."""
        return self.clipped_end - self.clipped_start

    def weight_sum(self) -> Fraction:
        return sum((c.weight for c in self.contributions), Fraction(0))


def output_sample_times(
    fps_out: object,
    frame_count: int | None = None,
    duration: Fraction | None = None,
) -> list[Fraction]:
    """Output sample instants ``k / fps_out``.

    With explicit ``frame_count`` that many samples are returned.  Otherwise
    the count is ``ceil(duration * fps_out)`` so every sample lies in
    ``[0, duration)`` while the timeline is covered as completely as the
    output grid allows.
    """
    fps = parse_rate(fps_out)
    if frame_count is not None:
        if not isinstance(frame_count, int) or frame_count < 1:
            raise ValueError("frame_count must be a positive integer")
        return [Fraction(k) / fps for k in range(frame_count)]
    if duration is None:
        raise ValueError("either frame_count or duration is required")
    count = math.ceil(duration * fps)  # exact for Fraction
    return [Fraction(k) / fps for k in range(count)]


def plan_sample(
    out_index: int,
    sample_time: Fraction | object,
    shutter: Fraction | object,
    anchor: str,
    timeline: Timeline,
    shots: ShotTable,
) -> SamplePlan:
    """Build the exact intersection/weight plan for one output frame."""
    t = sample_time if isinstance(sample_time, Fraction) else parse_seconds(sample_time)
    length = shutter if isinstance(shutter, Fraction) else parse_seconds(shutter)
    if length < 0:
        raise ValueError("shutter length must be non-negative")
    if anchor not in ("center", "start"):
        raise ValueError(f"anchor must be 'center' or 'start', got {anchor!r}")

    shot = shots.shot_at(t)

    if length == 0:
        # Requirement 2: zero shutter -> the original frame owning the sample.
        frame = timeline.frame_at_time(t)
        contribution = Contribution(
            frame_index=frame.index,
            src_start=frame.start,
            src_end=frame.end,
            use_start=frame.start,
            use_end=frame.end,
            use_seconds=frame.duration,
            weight=Fraction(1, 1),
        )
        return SamplePlan(
            out_index=out_index,
            sample_time=t,
            shutter=Fraction(0),
            anchor=anchor,
            window_start=t,
            window_end=t,
            shot=shot,
            clipped_start=t,
            clipped_end=t,
            point_sample=True,
            contributions=(contribution,),
        )

    if anchor == "center":
        window_start = t - length / 2
        window_end = t + length / 2
    else:  # start
        window_start = t
        window_end = t + length

    # Requirement 3: only material of the sample's shot may be used.
    clipped_start = max(window_start, shot.start)
    clipped_end = min(window_end, shot.end)
    if clipped_end <= clipped_start:
        raise RuntimeError(
            f"output frame {out_index}: empty exposure after shot clipping "
            f"(window [{window_start}, {window_end}), shot "
            f"[{shot.start}, {shot.end}))"
        )

    covered = clipped_end - clipped_start
    contributions: list[Contribution] = []
    for frame in timeline.frames:
        if frame.end <= clipped_start or frame.start >= clipped_end:
            continue
        use_start = max(frame.start, clipped_start)
        use_end = min(frame.end, clipped_end)
        used = use_end - use_start
        if used > 0:
            contributions.append(
                Contribution(
                    frame_index=frame.index,
                    src_start=frame.start,
                    src_end=frame.end,
                    use_start=use_start,
                    use_end=use_end,
                    use_seconds=used,
                    weight=used / covered,  # normalized after clipping
                )
            )

    if not contributions:  # pragma: no cover - guarded by the interval check
        raise RuntimeError(f"output frame {out_index}: no intersecting input frames")

    return SamplePlan(
        out_index=out_index,
        sample_time=t,
        shutter=length,
        anchor=anchor,
        window_start=window_start,
        window_end=window_end,
        shot=shot,
        clipped_start=clipped_start,
        clipped_end=clipped_end,
        point_sample=False,
        contributions=tuple(contributions),
    )
