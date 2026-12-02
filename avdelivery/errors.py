"""Exception types shared by the package."""

from __future__ import annotations

from typing import Any


class AvDeliveryError(Exception):
    """Base class for expected, user-facing failures."""

    code = "error"

    def __init__(self, message: str, *, code: str | None = None,
                 details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.message = message
        if code is not None:
            self.code = code
        self.details = details or {}

    def as_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "message": self.message,
            "details": self.details,
        }


class ManifestError(AvDeliveryError):
    code = "manifest_invalid"


class ProbeError(AvDeliveryError):
    code = "probe_failed"


class PlanError(AvDeliveryError):
    """The manifest cannot be resolved without a human decision."""

    code = "plan_invalid"


class RenderError(AvDeliveryError):
    code = "render_failed"


class VerificationError(AvDeliveryError):
    code = "verification_failed"


class SelftestError(AvDeliveryError):
    code = "selftest_failed"
