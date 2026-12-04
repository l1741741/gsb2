"""活动回放合片工具 (replaymerge).

纯标准库 Python + 本机 ffmpeg/ffprobe, 把编码器分段 MP4 按外部采集清单
排成一条带重叠去重、空档补齐、帧/样点同原点对齐的回放成片。
"""

__version__ = "1.0.0"
