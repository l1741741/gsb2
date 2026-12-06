"""oscbench —— 离线振荡器混叠对比试听台（纯 Python 标准库）。

模块划分
--------
controls  采样时刻控制点、恒定/线性段插值与输入校验
synth     同一套绝对采样相位积分：普通波形 + BLEP 限高频波形
fft       纯标准库 radix-2 FFT 与频谱工具
spectrum  预期谐波/折叠位置表、峰匹配、混叠分量核对
wavio     单声道 PCM16 WAV 读写与分块写入
png       无依赖 PNG 编码器（频谱热力图）
viz       SVG 报告（绝对采样位置 × 频率刻度 + 预期轨迹）
report    Markdown / JSON / HTML 报告
presets   三枚内置可生成输入
cli       命令行入口
"""

__version__ = "1.0.0"
