"""cuepack 的异常类型。"""

from __future__ import annotations


class CuePackError(Exception):
    """工具自身的可预期错误（配置、表格、外部工具缺失等）。"""

    code = "cuepack-error"


class ConfigError(CuePackError):
    code = "config-error"


class TableError(CuePackError):
    """提示区间表本身有问题（表头缺失、时间无法解析、id 重复等）。"""

    code = "table-error"


class ToolMissingError(CuePackError):
    """找不到 ffmpeg / ffprobe。"""

    code = "tool-missing"


class ItemBuildError(CuePackError):
    """单条任务构建失败；批处理会捕获并隔离，不影响其它条目。"""

    code = "item-build-error"

    def __init__(self, item_id: str, message: str, code: str = "item-build-error"):
        super().__init__(f"[{item_id}] {message}")
        self.item_id = item_id
        self.code = code
