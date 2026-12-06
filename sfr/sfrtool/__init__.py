"""斜边清晰度测量 (SFR/MTF) 工具。

模块划分:
  config    测量参数与质量门限
  io        线性灰度 PNG 读写、标注文件读写
  geometry  选框几何、边方向与亚像素边拟合
  quality   对比度 / 饱和 / 双条边等可测性检查
  esf       亚像素重采样与边距离曲线 (ESF)
  mtf       LSF / SFR(MTF) 与 MTF50
  analyze   单块选区测量流程与结果数据结构
  report    汇总 CSV/JSON、逐区 CSV、选框叠加图
  synth     合成斜边图像 (高斯模糊, 可反极性/亚像素平移/做双边)
  cli       命令行入口
"""

__all__ = ["__version__"]
__version__ = "1.0.0"
