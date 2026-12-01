"""chaptertool 自有异常类型。"""

from __future__ import annotations


class ChapterToolError(Exception):
    """工具运行期错误（输入缺失、ffprobe/ffmpeg 失败等）。"""

    def __init__(self, message: str, *, details: dict | None = None):
        super().__init__(message)
        self.message = message
        self.details = details or {}


class VerificationError(ChapterToolError):
    """成片副本读回核对失败。携带核对报告，供上层落盘与清理。"""

    def __init__(self, message: str, *, report: dict | None = None):
        super().__init__(message)
        self.report = report or {"ok": False, "errors": [message]}
