"""wavcut —— 本地 PCM WAV 批量取样工具。

只依赖 Python 标准库。模块划分：

- ``timefmt``  清单时间规格解析与唯一的秒→采样取整规则
- ``riff``     RIFF/WAV 块解析（fmt / data / cue / LIST-adtl-labl / LIST-INFO）
               与分段 WAV 流式写出
- ``samplegen`` 确定性的小型测试样本生成（16/24-bit、单/立体声、cue、INFO、负值）
- ``manifest`` CSV / JSON 清单读取与表头别名
- ``cutter``   校验、规划、批量切割与外部清单（JSON + CSV）输出
- ``cli``      命令行入口（``python -m wavcut``）
"""

__version__ = "0.1.0"

__all__ = ["__version__"]
