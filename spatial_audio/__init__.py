"""离线空间音频混合工具（纯标准库实现）。

把四路带方位信息的单声道 WAV 按头部实时朝向混成立体声 WAV。
角度约定：正前为 0 度，向右为正，角度允许超过一圈。
"""

from .config import HeadingPoint, SceneConfig, SourceSpec, load_scene
from .render import render_scene
from .wavio import read_mono_wav, write_stereo_wav

__all__ = [
    "HeadingPoint",
    "SceneConfig",
    "SourceSpec",
    "load_scene",
    "render_scene",
    "read_mono_wav",
    "write_stereo_wav",
]
