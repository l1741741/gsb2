"""Offline rational-time shutter preview and per-frame PNG export.

Public entry points::

    from shutter_export.cli import main
    from shutter_export.timebase import Timeline, ShotTable, plan_sample
    from shutter_export.sequences import discover_pngs, load_rgba_sequence
    from shutter_export.compose import render_plan, composite_over_background
"""

__version__ = "1.0.0"

from .compose import (
    composite_over_background,
    linear_to_srgb,
    parse_background,
    render_plan,
    srgb_to_linear,
)
from .sequences import discover_pngs, load_rgba_sequence, save_rgb_png, save_rgba_png
from .timebase import (
    SamplePlan,
    ShotTable,
    Timeline,
    output_sample_times,
    parse_rate,
    parse_seconds,
    plan_sample,
)

__all__ = [
    "__version__",
    "composite_over_background",
    "discover_pngs",
    "linear_to_srgb",
    "load_rgba_sequence",
    "parse_background",
    "parse_rate",
    "parse_seconds",
    "plan_sample",
    "output_sample_times",
    "render_plan",
    "save_rgb_png",
    "save_rgba_png",
    "SamplePlan",
    "ShotTable",
    "Timeline",
    "srgb_to_linear",
]
