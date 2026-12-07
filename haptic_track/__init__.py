"""haptic_track — 触觉座椅振动控制轨生成工具（纯标准库）。

用 PCM WAV + 毫秒标记表生成：
  * control.csv   固定更新率的归一化控制值（每点可回映源采样号）
  * timeline.csv  触发 / 峰值 / 回落 / 禁止区 / 停顿等事件的采样号时间表
  * preview.wav   与原音频等长、可用音响同步试听的模拟音轨
  * report.json / report.md  来源、禁止区压制与停顿周期报告
"""

__version__ = "1.0.0"
