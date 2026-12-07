"""inksep —— 检修草图红蓝笔迹分离工具。

从同一张 RGB PNG 中, 依据用户圈选的纸色 / 红墨 / 蓝墨参考框,
输出两路独立的笔迹强度图与遮罩, 并把过曝、黑块、残差异常的像素
单独标为存疑, 绝不把存疑像素强行分入某一种墨。
"""

__version__ = "1.0.0"

# 存疑位标志 (suspect.png 的像素值)
SUSPECT_OVEREXPOSED = 1
SUSPECT_BLACK = 2
SUSPECT_RESIDUAL = 4

# 分类标签 (labels.png 的像素值)
LABEL_PAPER = 0
LABEL_RED = 1
LABEL_BLUE = 2
LABEL_BOTH = 3
LABEL_SUSPECT = 4

LABEL_COLORS = {
    LABEL_PAPER: (255, 255, 255),
    LABEL_RED: (220, 38, 38),
    LABEL_BLUE: (37, 72, 220),
    LABEL_BOTH: (148, 40, 180),
    LABEL_SUSPECT: (255, 170, 0),
}

SUSPECT_REASON_NAMES = {
    SUSPECT_OVEREXPOSED: "overexposed",
    SUSPECT_BLACK: "black",
    SUSPECT_RESIDUAL: "residual",
}
