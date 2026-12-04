"""4:2:0 色度平面上采样。

4:2:0 的色度平面在水平、垂直方向各为亮度的一半。画面尺寸为奇数时
色度平面尺寸为 ceil(W/2) x ceil(H/2)，最后一个色度样本在亮度侧
没有右/下邻居，需要单独处理，不能直接假设偶数尺寸。

支持两种对齐（chroma_location / chroma_sample_location）:
- left / topleft / top_left: 色度样本与左上亮度样本同位
  （MPEG-2 风格，H.264 默认值也是 left）。上采样采用最近邻复制，
  与 ffmpeg swscale 默认的色度处理语义一致且完全确定。
- center: 色度样本 (c,r) 中心位于亮度 (2c+0.5, 2r+0.5)。亮度偶数
  像素与色度样本精确同位（直接取样），奇数像素位于两个色度样本正中
  （50/50 平均）；可分离双线性，右/下边缘缺邻居时退化为边缘样本。
  与单次全权重双线性的差异不超过 1（逐级定点取整），结果确定可复现。

其他对齐 (bottom-left 等) 在本工具范围内不支持，会明确报错。
"""

from __future__ import annotations

import numpy as np

SUPPORTED_CHROMA_LOCATIONS = {"left", "topleft", "top_left", "center"}
# ffmpeg/ffprobe 用词归一化
_LOCATION_ALIASES = {
    "left": "left",
    "topleft": "left",
    "top_left": "left",
    "center": "center",
    "middle": "center",
}


def normalize_chroma_location(value: str | None) -> str | None:
    if value is None:
        return None
    key = value.strip().lower().replace("-", "_")
    return _LOCATION_ALIASES.get(key)


def chroma_plane_dims(width: int, height: int) -> tuple[int, int]:
    """4:2:0 色度平面的 (宽, 高)，奇数尺寸向上取整。"""
    return (width + 1) // 2, (height + 1) // 2


def upsample_plane(plane: np.ndarray, width: int, height: int,
                   chroma_location: str) -> np.ndarray:
    """把 (ch, cw) 的色度平面上采样到 (height, width)，uint8 -> uint8。

    使用整数定点加权（系数 256）避免浮点取整歧义；结果与浮点实现
    差异不超过 1，且完全可复现。
    """
    cw, ch = chroma_plane_dims(width, height)
    if plane.shape != (ch, cw):
        raise ValueError(
            f"色度平面尺寸 {plane.shape} 与亮度 {height}x{width} 不匹配，"
            f"期望 {(ch, cw)}"
        )
    loc = normalize_chroma_location(chroma_location)
    if loc is None:
        raise ValueError(
            f"不支持的色度对齐 chroma_location={chroma_location!r}，"
            f"本工具仅支持 left/topleft 与 center"
        )

    p = plane.astype(np.uint16)

    if loc == "left":
        # 最近邻：亮度 (x, y) 取色度 (x//2, y//2)。
        # 奇数宽/高时最后一行/列自然映射到最后一个色度样本。
        xi = np.arange(width) // 2
        yi = np.arange(height) // 2
        return p[np.ix_(yi, xi)].astype(np.uint8)

    # center：色度样本 (c,r) 的中心位于亮度坐标 (2c+0.5, 2r+0.5)，
    # 亮度像素 i 的中心在 i+0.5。于是:
    #   亮度偶数 2c0   的中心 = 色度 c0 的中心 -> 直接取 c0（不混合）；
    #   亮度奇数 2c0+1 的中心在色度 c0 与 c0+1 正中 -> 各 128 平均，
    #       右/下邻居缺失（奇数宽高的最后一条奇坐标）时退化为 c0。
    # 垂直方向同构。可分离：先水平再垂直，定点权重 //256，逐级取整。
    out_w = np.empty((ch, width), dtype=np.uint16)
    for x in range(width):
        c0 = x // 2
        if x % 2 == 0:
            out_w[:, x] = p[:, c0]                       # 与色度 c0 同位
        else:
            c1 = c0 + 1
            if c1 >= cw:
                out_w[:, x] = p[:, c0]                   # 右边缘退化
            else:
                out_w[:, x] = (
                    p[:, c0].astype(np.uint32)
                    + p[:, c1].astype(np.uint32)
                ) // 2

    out = np.empty((height, width), dtype=np.uint16)
    for y in range(height):
        r0 = y // 2
        if y % 2 == 0:
            out[y, :] = out_w[r0, :]                     # 与色度行 r0 同位
        else:
            r1 = r0 + 1
            if r1 >= ch:
                out[y, :] = out_w[r0, :]                 # 下边缘退化
            else:
                out[y, :] = (
                    out_w[r0, :].astype(np.uint32)
                    + out_w[r1, :].astype(np.uint32)
                ) // 2
    return out.astype(np.uint8)
