"""fieldcheck — 离线隔行场序取样检查工具（Python 标准库 + 本机 ffmpeg）。

工作流：
  make-sample  生成已知上下场顺序的运动方块/静止条带小样
  sample       按时间区间取样，生成两种场序候选的逐场预览与逐步对照页
  analyze      对区间做运动分析，给出推荐 / 静止 / 画面切换 / 无法判定
  report       同一文件多个区间的汇总报告，定位意见不一致的区间
  export       人工选定场序，导出保持源段时长的逐行检查片
  demo         一键走通上述完整流程并自检已知场序
"""

__version__ = "1.0.0"
TOOL_NAME = "fieldcheck"
