"""lumastab —— 本地灯具闪变稳亮工具（纯标准库 + 本机 ffmpeg）。

管线：
  ffprobe 探流 -> ffmpeg rawvideo(rgb24) 解码 -> 取样框统计 ->
  稳健增益估计 -> 基线/修正因子求解 -> LUT 逐帧修正 -> ffmpeg 编码 ->
  曲线 SVG / 调整量 CSV / 同帧对比片 / 亮部裁切蒙版
"""

__version__ = "1.0.0"
