"""chaptertool —— 离线演出存档章节转换工具。

把导播按节目时钟记录的章节表，结合剪辑交来的、按成片顺序排列的剪段表，
映射到本地成片视频的真实画面帧时间上，导出 ffmpeg 可读章节与逐段对照表，
并可选生成只改容器元数据的成片副本、读回核对。

仅依赖 Python 标准库与本机 ffmpeg/ffprobe。
"""

__version__ = "1.0.0"

from .cli import main  # noqa: E402,F401

__all__ = ["main", "__version__"]
