"""snaremark —— 离线近距离军鼓标点与分段交接工具。

模块划分:
  wavfile    44.1/48 kHz、16-bit、单声道 PCM WAV 的读写与校验
  synthesize 三种节奏小样 + 正/负参考的确定性合成生成器
  features   STFT、频带包络、频谱通量与样本级起音曲线
  matcher    参考音色补丁与扫描匹配
  detect     候选生成、双线索打分、阈值判定、最小间隔 NMS、复核标签
  segments   按打点导出短 WAV、边界收缩与重叠标注
  report     CSV / JSON 清单 / 自包含 Canvas HTML 对照报告
  query      任意查询窗 -> 全片时间定位与音频边界对齐校验
  evaluate   对照真值计算召回/误报
  cli        命令行入口 (python -m snaremark ...)
"""

__version__ = "1.0.0"
