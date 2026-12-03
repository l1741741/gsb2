"""animframe —— 本地 GIF/APNG 按播放结果展平切帧工具（纯标准库）。

公开入口：

* :func:`load_source` 读取 GIF / APNG / 普通 PNG，得到原始帧描述；
* :func:`render_all` / :func:`render_at` 用同一套状态机把帧展平为完整画布 RGBA；
* :func:`build_schedule` 做累计时长定位、毫秒截取、播放次数展开与连续同画面合并；
* :func:`export_frames` 原子写出 PNG 序列与 timeline.json / timeline.csv / timeline_sources.csv。

命令行用法见仓库根目录 ``extract_frames.py --help`` 与 ``README.md``。
"""

__version__ = "1.0.0"

from .errors import AnimError
from .model import Blend, Disposal, RawFrame, Source
from .loader import load_source, load_source_file
from .flatten import render_all, render_at, Compositor
from .schedule import build_schedule, ms_exact, ms_text, OutputRow, Slot
from .exporter import export_frames

__all__ = [
    "AnimError",
    "Blend",
    "Disposal",
    "RawFrame",
    "Source",
    "load_source",
    "load_source_file",
    "render_all",
    "render_at",
    "Compositor",
    "build_schedule",
    "ms_exact",
    "ms_text",
    "OutputRow",
    "Slot",
    "export_frames",
    "__version__",
]
