"""离线多音轨教学视频批量交付工具。

仅依赖 Python 标准库与本机 ffmpeg/ffprobe。
模块划分:
  manifest     清单 schema、校验、语言/用途归一化
  ffmpeg_tools ffprobe 探测与 ffmpeg 调用封装
  select       逐段音轨归并与歧义/缺轨裁决
  tones        自生成标识音的合成与检测(切点/顺序/错轨验证)
  build        时间线槽位、逐段归一化、无漂移拼接、最终混流
  verify       交付文件读回验证(流/语言/默认轨/时长)
  report       逐段来源表、标记 JSON、Markdown 报告
  fixtures     用标识音生成自检样例母版
  selftest     端到端场景矩阵(不同顺序/切点/歧义/缺轨)
  cli          命令行入口
"""

__version__ = "1.0.0"
SCHEMA_NAME = "audio-delivery-manifest/1"
