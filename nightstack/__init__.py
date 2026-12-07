"""nightstack: reference-aligned stacking of linear grayscale night frames."""

from .engine import (  # noqa: F401
    Frame,
    StackError,
    StackResult,
    StackSettings,
    compute_stack,
    explain_point,
)

__all__ = [
    "Frame",
    "StackError",
    "StackResult",
    "StackSettings",
    "compute_stack",
    "explain_point",
]
