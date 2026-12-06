"""squeal — 排练录音窄带尖声/啸叫检查工具(纯标准库)。

公开入口见 :mod:`squeal.cli`。核心子模块:

- :mod:`squeal.wavio`   16 位 PCM WAV 只读加载与短样写出
- :mod:`squeal.dsp`     实数 FFT / Hann 窗 / STFT
- :mod:`squeal.detect`  逐声道窄带峰检出、跨窗口声纹合并与分类
- :mod:`squeal.synth`   生成带标注的合成样例
- :mod:`squeal.refs`    乐器试音参考区间解析
"""

__all__ = ["wavio", "dsp", "detect", "synth", "refs", "cli"]
__version__ = "1.0.0"
