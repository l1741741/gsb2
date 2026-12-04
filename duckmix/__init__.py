"""duckmix — 本地对白/底声 ducking 混音工具（纯 Python 标准库）。

模块划分:
- wavio:   PCM WAV 读取 / 16-bit PCM 写出
- detect:  对白电平分块 RMS + 迟滞/进入确认/短停顿保持状态机
- planner: 免压低区间合并 + 连续增益段规划（回升途中可无跳变重新压低）
- pipeline: 偏移放置、两路输出（仅底声 / 混音）、削波统计、报告与图表数据
- review:  自包含 Canvas 2D 试听核对页面
- cli:     命令行入口
"""

__version__ = "0.1.0"
