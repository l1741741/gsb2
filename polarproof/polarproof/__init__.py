"""polarproof: dependency-free four-angle polarization proofing."""

from .alignment import AlignedStack, CommonRegion, align_images, parse_shifts
from .arrays import FloatPlane, Mask
from .fit import (
    ANGLES_DEG,
    CLASS_ESTIMATED,
    CLASS_NAMES,
    CLASS_UNCERTAIN,
    CLASS_UNRELIABLE,
    CODE_ESTIMATED,
    CODE_UNCERTAIN,
    CODE_UNRELIABLE,
    FitResult,
    SuppressionResult,
    fit_stack,
    suppress_reflection,
)
from .pngio import GrayImage, read_png, write_png
from .samples import generate_images, write_sample_set
from .stats import build_summary, write_sample_table, write_summary_csv

__all__ = [
    "ANGLES_DEG",
    "CLASS_ESTIMATED",
    "CLASS_NAMES",
    "CLASS_UNCERTAIN",
    "CLASS_UNRELIABLE",
    "CODE_ESTIMATED",
    "CODE_UNCERTAIN",
    "CODE_UNRELIABLE",
    "AlignedStack",
    "CommonRegion",
    "FitResult",
    "FloatPlane",
    "GrayImage",
    "Mask",
    "SuppressionResult",
    "align_images",
    "build_summary",
    "fit_stack",
    "generate_images",
    "parse_shifts",
    "read_png",
    "suppress_reflection",
    "write_png",
    "write_sample_set",
    "write_sample_table",
    "write_summary_csv",
]
