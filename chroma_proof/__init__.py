"""chroma_proof: 本地 JPEG 色度采样校样命令。

模块划分:
- jpegio:  本地 JPEG 编码、SOF 采样因子回读、解码
- color:   JPEG 常用 BT.601 全范围 RGB<->YCbCr 与误差指标
- font5x7: 内置 5x7 像素点阵字(合成样图用, 每个字素即一个像素)
- synth:   等亮异色细线 + 无色细字的合成校样图与演示作业
- viz:     像素级放大对照图、共享量程差异图、像素线 SVG/CSV
- runner:  多图多选区作业执行、坏输入隔离、manifest
- report:  Markdown / 自包含 HTML 校样报告
"""

__version__ = "1.0.0"
