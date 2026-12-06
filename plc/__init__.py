"""离线丢包补音（PLC）工具包。

仅依赖 Python 标准库：
- :mod:`plc.wavio`      16 位单声道 PCM WAV 读写
- :mod:`plc.losses`     丢包表校验、诊断与合并
- :mod:`plc.strategies` 静音补齐 / 连续性补齐与逐缺口分析
- :mod:`plc.synth`      脉冲、周期声、类语音合成样例
- :mod:`plc.report`     逐缺口报告渲染
"""

from .losses import LossItem, LossTableError, merge_gaps, parse_loss_table
from .strategies import GapResult, conceal, ms_to_samples, quantize
from .wavio import WavData, read_wav, write_wav

__all__ = [
    "WavData",
    "read_wav",
    "write_wav",
    "LossItem",
    "LossTableError",
    "parse_loss_table",
    "merge_gaps",
    "GapResult",
    "conceal",
    "ms_to_samples",
    "quantize",
]
