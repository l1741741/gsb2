"""视频色彩核图工具（Video Color Forensics）。

只依赖本机 ffmpeg/ffprobe 与 numpy：
- ffmpeg 负责把指定帧解码为原始 yuv420p 字节；
- 本包负责在同一份解码画面上做全部矩阵/范围解释的 YUV->RGB 转换。
"""

__version__ = "1.0.0"
