"""Offline aspect-ratio inspection tool (pure stdlib + local ffmpeg)."""

from __future__ import annotations

from .analyze import AnalysisConfig, WindowReport, analyze_window
from .ffmpeg_probe import VideoInfo, probe
from .inspector import Difference, InspectionResult, Inspector, WindowSpec

__all__ = [
    "AnalysisConfig",
    "WindowReport",
    "analyze_window",
    "VideoInfo",
    "probe",
    "Difference",
    "InspectionResult",
    "Inspector",
    "WindowSpec",
]

__version__ = "1.0.0"
