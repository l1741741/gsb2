"""Bayer 去马赛克前坏点离线修补工具包。"""

from .bayer import PATTERNS, PHASE_CHARS, color_at, same_color_offsets
from .io_utils import (
    read_defect_csv,
    read_png16,
    write_png16,
    write_report_csv,
    write_unprocessed_csv,
)
from .preview import build_preview, save_preview
from .repair import (
    DEFAULT_EDGE_THRESHOLD_FRAC,
    DEFAULT_MAX_RING,
    DEFAULT_MIN_REFERENCES,
    RepairRecord,
    RepairResult,
    repair_defects,
)
from .samplegen import generate_sample

__all__ = [
    "DEFAULT_EDGE_THRESHOLD_FRAC",
    "DEFAULT_MAX_RING",
    "DEFAULT_MIN_REFERENCES",
    "PATTERNS",
    "PHASE_CHARS",
    "RepairRecord",
    "RepairResult",
    "build_preview",
    "color_at",
    "generate_sample",
    "read_defect_csv",
    "read_png16",
    "repair_defects",
    "same_color_offsets",
    "save_preview",
    "write_png16",
    "write_report_csv",
    "write_unprocessed_csv",
]
