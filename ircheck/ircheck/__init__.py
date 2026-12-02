# -*- coding: utf-8 -*-
"""本地脉冲响应检查工具（仅依赖 Python 标准库）。

模块划分：

- ``dsp``      纯 Python FFT/卷积与通用数学
- ``wavio``    WAV 读写（PCM 与 IEEE float）
- ``sweep``    对数扫频生成与频域反卷积
- ``quality``  缺段 / 削波 / 弱信号等可信性检查
- ``analysis`` 直达声、反射、频段能量与双路对比
- ``report``   CSV / SVG / Markdown 导出
- ``cli``      命令行入口
"""

__all__ = ["dsp", "wavio", "sweep", "quality", "analysis", "report", "cli"]
__version__ = "0.1.0"
