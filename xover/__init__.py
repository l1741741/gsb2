"""Crossover preview tool for two-way loudspeaker tuning.

Splits a mono PCM WAV into a low and a high branch with a Linkwitz-Riley
crossover, applies per-branch gain, polarity and fractional-sample delay, and
exports both branches plus their sum on one shared timeline.  See the README
for the command-line workflow.
"""

from .delay import apply_delay, delay_response, split_delay
from .filters import (
    Crossover,
    apply_sections,
    build_crossover,
    crossover_bandwidth_ok,
    default_high_polarity,
    frequency_response,
)
from .render import (
    Branch,
    PreviewResult,
    RenderResult,
    RenderSettings,
    peak,
    render,
    render_preview,
    scaled_branches,
)
from .response import ResponsePoint, ResponseTable, analyze, default_analysis_frequencies
from .signals import make_impulse, make_sweep
from .wavio import WavData, WavError, quantize, read_wav, write_wav

__all__ = [
    "Branch",
    "Crossover",
    "PreviewResult",
    "RenderResult",
    "RenderSettings",
    "ResponsePoint",
    "ResponseTable",
    "WavData",
    "WavError",
    "analyze",
    "apply_delay",
    "apply_sections",
    "build_crossover",
    "crossover_bandwidth_ok",
    "default_analysis_frequencies",
    "default_high_polarity",
    "delay_response",
    "frequency_response",
    "make_impulse",
    "make_sweep",
    "peak",
    "quantize",
    "read_wav",
    "render",
    "render_preview",
    "scaled_branches",
    "split_delay",
    "write_wav",
]
