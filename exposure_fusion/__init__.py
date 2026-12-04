"""双曝光固定机位 PNG 融合工具。

两张同机位、不同曝光时间的 sRGB PNG，在线性光域按曝光时间对齐后融合，
并输出供修图师核对的区域图（移动区 / 无可靠曝光区）与报告。
"""

__all__ = ["fusion", "imaging", "regions", "report", "testimages"]
