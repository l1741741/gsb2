"""工具内统一的错误类型。

所有面向用户的错误都带一个稳定的 ``code``, 便于脚本/测试断言,
并尽量携带结构化 ``issues``(候选轨、片段、输出轨等)。
"""

from __future__ import annotations

from typing import Any


class DeliveryError(Exception):
    """所有可预期交付错误的基类。"""

    code = "delivery_error"

    def __init__(self, message: str, *, issues: list[dict[str, Any]] | None = None):
        super().__init__(message)
        self.message = message
        self.issues: list[dict[str, Any]] = issues or []

    def __str__(self) -> str:  # pragma: no cover - 调试用
        return f"[{self.code}] {self.message}"


class ManifestError(DeliveryError):
    """清单缺失、JSON 非法或 schema 校验失败。"""

    code = "manifest_invalid"


class ProbeError(DeliveryError):
    """ffprobe/ffmpeg 探测或执行失败。"""

    code = "ffmpeg_failed"


class SelectionBlocked(DeliveryError):
    """选轨阶段存在必须由用户明确裁决的问题(歧义/无标签/缺轨停止/语言冲突)。"""

    code = "selection_blocked"


class BuildError(DeliveryError):
    """渲染/拼接/混流阶段失败。"""

    code = "build_failed"


class VerifyFailed(DeliveryError):
    """交付物读回验证未通过。"""

    code = "verify_failed"


def issue(code: str, message: str, **extra: Any) -> dict[str, Any]:
    """构造一条结构化问题记录。"""
    rec: dict[str, Any] = {"code": code, "message": message}
    rec.update(extra)
    return rec
