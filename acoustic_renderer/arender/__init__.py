"""arender: 离线声学补偿试听渲染器（纯标准库）。

公开入口：
- load_config / RenderConfig / RouteSpec: 路由配置
- render: 按配置渲染立体声 WAV
- make_samples: 生成脉冲样例
- ARenderError 及其子类: 所有可定位的错误
"""

from .config import RouteSpec, RenderConfig, load_config
from .engine import RenderResult, render, ClippingError
from .errors import (
    ARenderError,
    ConfigError,
    WavFormatError,
    TruncatedWavError,
)
from .samples import make_samples

__all__ = [
    "RouteSpec",
    "RenderConfig",
    "load_config",
    "render",
    "RenderResult",
    "ClippingError",
    "ARenderError",
    "ConfigError",
    "WavFormatError",
    "TruncatedWavError",
    "make_samples",
]

__version__ = "1.0.0"
