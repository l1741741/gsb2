"""colorcal —— 本地博物馆色卡校正工具。

模块划分：
- chart:      带坐标的色块表读取（JSON / CSV）
- imaging:    PNG 读入/写出，保持尺寸与 Alpha 通道
- sample:     色块 ROI 稳健采样与统计
- quality:    不可用色块识别与原因
- colorspace: sRGB/Lab 转换与 ΔE 残差
- model:      仿射 RGB 校正参数的拟合、序列化与应用
- visualize:  对比样片、接触表、残差图、超范围图
- pipeline:   calibrate / apply 高层流程
- synth:      合成验证照片生成器
- cli:        命令行入口
"""

__version__ = "0.1.0"

SCHEMA_CALIBRATION = "colorcal.calibration/v1"
SCHEMA_REPORT = "colorcal.patch-report/v1"

# 颜色与通道约定（README 中有完整说明，calibration.json 中也会写入）
CONVENTIONS = {
    "image_format": "PNG, 8-bit per channel",
    "color_space": "sRGB encoded values (gamma-encoded bytes, 0-255); "
    "correction is an affine RGB mapping fitted directly in encoded sRGB space",
    "reference_color": "sRGB encoded 8-bit RGB, '#RRGGBB' or [r,g,b] in 0..255",
    "coordinates": "pixel rect [x, y, w, h], origin top-left, half-open sampling "
    "region x..x+w, y..y+h in the image's native pixel grid",
    "alpha": "PNG non-premultiplied alpha; color correction applies to RGB only; "
    "the alpha channel is copied byte-for-byte to every output",
    "sampling_color": "per-patch representative color is the per-channel median of "
    "the inset ROI (robust to localized highlights/noise)",
    "model": "out_c = sum_k A[c,k] * in_k + b[c]  (3x3 color mixing + per-channel offset)",
}
