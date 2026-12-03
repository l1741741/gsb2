"""arender 的异常类型。

所有面向用户的错误都继承 ARenderError，消息中尽量带足定位信息
（文件路径、路由名称、声道、采样率等），便于直接排查。
"""


class ARenderError(Exception):
    """渲染器所有预期错误的基类。"""


class ConfigError(ARenderError):
    """配置文件本身或路由声明有问题。"""

    def __init__(self, message, route=None):
        self.route = route
        prefix = f"路由 {route}: " if route else ""
        super().__init__(prefix + message)


class WavFormatError(ARenderError):
    """WAV 容器/格式不符合要求（声道数、位深、压缩格式等）。"""


class TruncatedWavError(ARenderError):
    """WAV 数据区比文件头声称的帧數短，或最后一帧不完整。"""

    def __init__(self, path, declared, actual, detail=""):
        self.path = path
        self.declared_frames = declared
        self.actual_frames = actual
        suffix = f"，{detail}" if detail else ""
        super().__init__(
            f"文件 {path} 数据残缺: 文件头声明 {declared} 帧，"
            f"实际只能读出 {actual} 帧{suffix}"
        )


class ClippingError(ARenderError):
    """渲染结果超过 int16 满刻度，且配置要求报错而非自动衰减。"""

    def __init__(self, message, stats=None):
        super().__init__(message)
        self.stats = stats
