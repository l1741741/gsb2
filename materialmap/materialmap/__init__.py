"""materialmap — repair scaled material marker maps against a color table."""

from .palette import PENDING_ID, Palette, load_palette
from .pipeline import (
    AUTO_DISTANCE,
    AUTO_NEIGHBOR,
    EXACT,
    MANUAL,
    PENDING,
    TRANSPARENT,
    RepairConfig,
    RepairResult,
    apply_manual_assignments,
    repair,
)

__all__ = [
    "PENDING_ID",
    "Palette",
    "load_palette",
    "RepairConfig",
    "RepairResult",
    "repair",
    "apply_manual_assignments",
    "EXACT",
    "TRANSPARENT",
    "AUTO_DISTANCE",
    "AUTO_NEIGHBOR",
    "PENDING",
    "MANUAL",
]
