"""chordlab — 离线独奏键盘 WAV 和弦初标工具（纯标准库）。

模块划分：
- notes: 音名 / MIDI / 调音参考（A4=440，可加整体调音偏移）
- fft: 纯 Python 基-2 FFT
- wavio: 16-bit PCM 单声道 WAV 读写与留量切样
- dsp: 加窗 FFT、音高显著性、基音追踪与音名证据
- chords: 12 根音 × 大三 / 小三 + 无和弦 的模板与评分
- segment: 证据累计、平滑、连续区间还原与四类展示分组
- synth: 自带合成键盘小样（三种低音位置 / 分先后起奏 / 交接 / 剩单音）
- export: CSV / JSON / 切样清单 / 自包含 HTML 报告
- verify: 用合成参数与原波形复核整条链路
- cli: ``python3 -m chordlab`` 命令行入口
"""

__version__ = "1.0.0"
