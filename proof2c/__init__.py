"""两色分色版本地校样工具(二值 PNG 色版)。

模块划分:
- plate_io: 读图、二值/尺寸校验、写图
- geometry: 欧氏距离变换、补边(trapping)、平移截断、露白检测
- render: 套印合成、并排预览图
- cli: 命令行入口
"""

from .geometry import add_trap, euclidean_distance_to_ink, shift_plate, paper_gaps
from .plate_io import InputValidationError, load_binary_png, save_binary_png
from .render import build_preview, composite

__all__ = [
    "InputValidationError",
    "load_binary_png",
    "save_binary_png",
    "euclidean_distance_to_ink",
    "add_trap",
    "shift_plate",
    "paper_gaps",
    "composite",
    "build_preview",
]
