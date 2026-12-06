"""Render a crossover: split one signal into low/high branches, apply gain,
polarity and delay, and emit the two branches plus their sum on one timeline.

The output timeline is the source length plus the requested filter tail plus
the longest branch delay, so no delayed sample is cut off.  Both branches and
the sum share that timeline, and a preview is a plain slice of a full render,
so starting mid-file always matches the same position of a from-the-start
render.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Sequence

from .delay import HALF, apply_delay
from .filters import (
    Crossover,
    apply_sections,
    build_crossover,
    crossover_bandwidth_ok,
    default_high_polarity,
)


@dataclass
class RenderSettings:
    sample_rate: int
    frequency: float
    order_db_per_oct: int
    tail_ms: float = 50.0
    low_gain: float = 1.0
    high_gain: float = 1.0
    low_polarity: int = 1
    high_polarity: int | None = None
    low_delay_ms: float = 0.0
    high_delay_ms: float = 0.0

    def __post_init__(self) -> None:
        if self.tail_ms < 0.0:
            raise ValueError("filter tail must be non-negative")
        if self.low_delay_ms < 0.0 or self.high_delay_ms < 0.0:
            raise ValueError("delays must be non-negative")
        if self.low_gain < 0.0 or self.high_gain < 0.0:
            raise ValueError("gains must be non-negative")
        ok, reason = crossover_bandwidth_ok(self.sample_rate, self.frequency)
        if not ok:
            raise ValueError(reason)
        if self.order_db_per_oct not in (12, 24):
            raise ValueError("order must be 12 or 24 dB/oct")
        if self.low_polarity not in (1, -1):
            raise ValueError("polarity must be +1 or -1")
        if self.high_polarity is None:
            self.high_polarity = default_high_polarity(self.order_db_per_oct)
        if self.high_polarity not in (1, -1):
            raise ValueError("polarity must be +1 or -1")


@dataclass
class Branch:
    name: str
    samples: list[float]
    gain: float
    polarity: int
    delay_ms: float


@dataclass
class RenderResult:
    sample_rate: int
    low: Branch
    high: Branch
    summed: list[float]
    crossover: Crossover
    settings: RenderSettings

    @property
    def frame_count(self) -> int:
        return len(self.summed)

    @property
    def duration(self) -> float:
        return self.frame_count / self.sample_rate


def _tail_samples(tail_ms: float, sample_rate: int) -> int:
    return int(round(tail_ms * sample_rate / 1000.0))


def render(
    samples: Sequence[float],
    settings: RenderSettings,
) -> RenderResult:
    fs = settings.sample_rate
    tail = _tail_samples(settings.tail_ms, fs)
    max_delay = max(settings.low_delay_ms, settings.high_delay_ms)
    delay_frames = int(math.ceil(max_delay * fs / 1000.0))
    output_frames = len(samples) + tail + delay_frames
    # A fractional delay needs up to HALF samples from the future relative to
    # the delayed point, so pad the processing buffer and trim the export.
    internal_frames = output_frames + HALF
    padded = list(samples) + [0.0] * max(0, internal_frames - len(samples))
    crossover = build_crossover(
        settings.sample_rate,
        settings.frequency,
        settings.order_db_per_oct,
    )
    low = apply_sections(padded, crossover.low_sections)
    high = apply_sections(padded, crossover.high_sections)
    low = apply_delay(low, settings.low_delay_ms, fs)[:output_frames]
    high = apply_delay(high, settings.high_delay_ms, fs)[:output_frames]
    low = [v * settings.low_gain * settings.low_polarity for v in low]
    high = [v * settings.high_gain * settings.high_polarity for v in high]
    summed = [a + b for a, b in zip(low, high)]
    return RenderResult(
        sample_rate=fs,
        low=Branch("low", low, settings.low_gain, settings.low_polarity, settings.low_delay_ms),
        high=Branch("high", high, settings.high_gain, settings.high_polarity, settings.high_delay_ms),
        summed=summed,
        crossover=crossover,
        settings=settings,
    )


@dataclass
class PreviewResult:
    start_frame: int
    end_frame: int
    low: list[float]
    high: list[float]
    summed: list[float]
    sample_rate: int

    @property
    def frame_count(self) -> int:
        return len(self.summed)


def render_preview(
    result: RenderResult,
    start_time: float,
    duration: float,
) -> PreviewResult:
    """Slice a rendered result without re-rendering.

    Starting a preview mid-file is exactly equal to taking the same window out
    of a render from the start: the caller passes the finished render in, and
    this only cuts frames.  Positions are given in seconds relative to the
    original file.
    """
    if start_time < 0.0:
        raise ValueError("preview start must be non-negative")
    if duration <= 0.0:
        raise ValueError("preview duration must be positive")
    fs = result.sample_rate
    start = int(round(start_time * fs))
    end = int(round((start_time + duration) * fs))
    end = min(end, result.frame_count)
    if start >= result.frame_count:
        raise ValueError("preview start lies beyond the rendered timeline")
    return PreviewResult(
        start_frame=start,
        end_frame=end,
        low=result.low.samples[start:end],
        high=result.high.samples[start:end],
        summed=result.summed[start:end],
        sample_rate=fs,
    )


def peak(samples: Sequence[float]) -> tuple[float, int]:
    """Return (largest |sample|, its frame index)."""
    best = 0.0
    index = 0
    for i, v in enumerate(samples):
        a = abs(v)
        if a > best:
            best = a
            index = i
    return best, index


def scaled_branches(result: RenderResult, group_attenuation: float) -> RenderResult:
    """Apply one explicit attenuation to *both* branches and the sum.

    Relative level between branches is preserved because the same factor hits
    every sample.  Used only when integer output would clip.
    """
    if not (0.0 < group_attenuation <= 1.0):
        raise ValueError("group attenuation must be in (0, 1]")
    low = [v * group_attenuation for v in result.low.samples]
    high = [v * group_attenuation for v in result.high.samples]
    summed = [v * group_attenuation for v in result.summed]
    return RenderResult(
        sample_rate=result.sample_rate,
        low=Branch("low", low, result.low.gain * group_attenuation, result.low.polarity, result.low.delay_ms),
        high=Branch("high", high, result.high.gain * group_attenuation, result.high.polarity, result.high.delay_ms),
        summed=summed,
        crossover=result.crossover,
        settings=result.settings,
    )
