"""显微多帧位移离线合成工具（纯标准库实现）。

模块划分：
- geometry:  坐标约定、像素中心映射、相位/直接采样判定
- pngio:     最小灰度/RGB PNG 读写（zlib + struct，无第三方依赖）
- synthesis: 直接采样累积、分歧检测、邻域借值填充、单图双线性放大
- report:    覆盖图、使用统计、分歧报告、剖线数值导出
- cli:       命令行入口
"""

__all__ = ["geometry", "pngio", "synthesis", "report", "cli"]
