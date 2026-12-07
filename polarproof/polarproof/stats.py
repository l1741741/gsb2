"""Aggregate statistics and per-point sample tables."""

from __future__ import annotations

import csv
import math
from dataclasses import dataclass, field

from .fit import CLASS_NAMES


@dataclass
class ClassStats:
    count: int = 0
    fraction: float = 0.0
    mean_min: float = 0.0
    mean_max: float = 0.0
    mean_mean: float = 0.0
    amplitude_mean: float = 0.0
    peak_angle_mean: float = 0.0  # circular mean, NaN when nothing resolvable


@dataclass
class Summary:
    total_pixels: int
    region_x0: int
    region_y0: int
    region_width: int
    region_height: int
    classes: dict = field(default_factory=dict)
    clip_fraction: float = 0.0
    negative_clip_count: int = 0
    high_clip_count: int = 0
    preserved_uniform_count: int = 0

    def as_flat_dict(self):
        row = {
            "total_pixels": self.total_pixels,
            "region_x0": self.region_x0,
            "region_y0": self.region_y0,
            "region_width": self.region_width,
            "region_height": self.region_height,
            "clip_fraction": f"{self.clip_fraction:.6f}",
            "negative_clip_count": self.negative_clip_count,
            "high_clip_count": self.high_clip_count,
            "preserved_uniform_count": self.preserved_uniform_count,
        }
        for name in CLASS_NAMES:
            stats = self.classes[name]
            prefix = name
            row[f"{prefix}_count"] = stats.count
            row[f"{prefix}_fraction"] = f"{stats.fraction:.6f}"
            row[f"{prefix}_mean_min"] = f"{stats.mean_min:.4f}"
            row[f"{prefix}_mean_max"] = f"{stats.mean_max:.4f}"
            row[f"{prefix}_mean_mean"] = f"{stats.mean_mean:.4f}"
            row[f"{prefix}_amplitude_mean"] = f"{stats.amplitude_mean:.4f}"
            angle = stats.peak_angle_mean
            row[f"{prefix}_peak_angle_mean"] = (
                "" if math.isnan(angle) else f"{angle:.3f}"
            )
        return row


def build_summary(fit, suppression, region):
    """Compute per-class statistics over the common region."""
    n = len(fit.classification)
    accum = {name: _Accumulator() for name in CLASS_NAMES}
    for i, code in enumerate(fit.classification):
        name = CLASS_NAMES[code]
        acc = accum[name]
        acc.add(
            fit.mean.values[i],
            fit.amplitude.values[i],
            fit.peak_angle.values[i],
        )

    classes = {}
    for name in CLASS_NAMES:
        classes[name] = accum[name].finalize(n)

    return Summary(
        total_pixels=n,
        region_x0=region.x0,
        region_y0=region.y0,
        region_width=region.width,
        region_height=region.height,
        classes=classes,
        clip_fraction=fit.clip_fraction,
        negative_clip_count=suppression.negative_clip_count,
        high_clip_count=suppression.high_clip_count,
        preserved_uniform_count=suppression.preserved_uniform.count(),
    )


class _Accumulator:
    def __init__(self):
        self.count = 0
        self.mean_sum = 0.0
        self.mean_min = math.inf
        self.mean_max = -math.inf
        self.amp_sum = 0.0
        self.angle_sin = 0.0
        self.angle_cos = 0.0
        self.angle_count = 0

    def add(self, mean_value, amplitude, peak_angle):
        self.count += 1
        self.mean_sum += mean_value
        self.mean_min = min(self.mean_min, mean_value)
        self.mean_max = max(self.mean_max, mean_value)
        self.amp_sum += amplitude
        if not math.isnan(peak_angle):
            rad = math.radians(peak_angle)
            # Circular mean over the 180-degree periodic axis (4*theta period).
            self.angle_sin += math.sin(2.0 * rad)
            self.angle_cos += math.cos(2.0 * rad)
            self.angle_count += 1

    def finalize(self, total):
        if self.count == 0:
            return ClassStats(
                count=0,
                fraction=0.0,
                mean_min=0.0,
                mean_max=0.0,
                mean_mean=0.0,
                amplitude_mean=0.0,
                peak_angle_mean=math.nan,
            )
        if self.angle_count:
            circular = math.degrees(
                math.atan2(self.angle_sin, self.angle_cos) / 2.0
            )
            if circular < 0:
                circular += 180.0
        else:
            circular = math.nan
        return ClassStats(
            count=self.count,
            fraction=self.count / total,
            mean_min=self.mean_min,
            mean_max=self.mean_max,
            mean_mean=self.mean_sum / self.count,
            amplitude_mean=self.amp_sum / self.count,
            peak_angle_mean=circular,
        )


def write_sample_table(path, points, stack, fit, suppression, region):
    """Write a CSV sampling named points, one row per point.

    Coordinates in ``points`` are common-region coordinates; the CSV also
    records their position in image 0. Rows carry the three-way class so
    bright spots, angle-uncertain pixels, and non-estimable pixels can be
    checked separately.
    """
    fieldnames = [
        "name",
        "region_x",
        "region_y",
        "image0_x",
        "image0_y",
        "class",
        "i_0",
        "i_45",
        "i_90",
        "i_135",
        "mean",
        "amplitude",
        "peak_angle_deg",
        "estimated_minimum",
        "reference",
        "reference_clipped",
        "preserved_uniform",
    ]
    with open(path, "w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        width = region.width
        for name, x, y in points:
            if not (0 <= x < width and 0 <= y < region.height):
                raise ValueError(
                    f"sample point {name!r} ({x}, {y}) is outside the "
                    f"{region.width}x{region.height} common region"
                )
            i = y * width + x
            code = fit.classification[i]
            peak = fit.peak_angle.values[i]
            writer.writerow(
                {
                    "name": name,
                    "region_x": x,
                    "region_y": y,
                    "image0_x": region.x0 + x,
                    "image0_y": region.y0 + y,
                    "class": CLASS_NAMES[code],
                    "i_0": f"{stack.images[0].values[i]:.4f}",
                    "i_45": f"{stack.images[1].values[i]:.4f}",
                    "i_90": f"{stack.images[2].values[i]:.4f}",
                    "i_135": f"{stack.images[3].values[i]:.4f}",
                    "mean": f"{fit.mean.values[i]:.4f}",
                    "amplitude": f"{fit.amplitude.values[i]:.4f}",
                    "peak_angle_deg": (
                        "" if math.isnan(peak) else f"{peak:.3f}"
                    ),
                    "estimated_minimum": f"{fit.minimum.values[i]:.4f}",
                    "reference": f"{suppression.reference.values[i]:.4f}",
                    "reference_clipped": (
                        f"{suppression.reference_clipped.values[i]:.4f}"
                    ),
                    "preserved_uniform": (
                        1 if suppression.preserved_uniform.bits[i] else 0
                    ),
                }
            )


def write_summary_csv(path, summary):
    data = summary.as_flat_dict()
    with open(path, "w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(data.keys()))
        writer.writeheader()
        writer.writerow(data)
