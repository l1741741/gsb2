"""离线单声道校听工具（纯 numpy 实现，scipy 可选）。

模块划分：
- wavio     : 16-bit PCM WAV 读写
- labels    : 采样号音符区间标注与重叠检查
- pitch     : MPM 基频检测、置信度、无声/无可靠音高/可修正三态分类
- correction: 修正曲线（中心偏差、比例、最大位移、起始滑入保护、颤音保留）
- shifter   : 帧级变调（窗口叠加，保持时长，无外部重采样器）
- synth     : 自带的合成测试信号
- cli       : 命令行入口
"""

__all__ = [
    "wavio",
    "labels",
    "pitch",
    "correction",
    "shifter",
    "synth",
]
