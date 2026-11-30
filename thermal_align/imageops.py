"""重采样、伪彩色与叠图（仅标准库）。

关键约定：
- 对齐后的 16 位图保存热图原始量纲的值，绝不做显示拉伸；
- 有效覆盖掩模为 255 的像素才有有效热值，掩模为 0 的位置对齐图里填 0，
  该 0 只是占位，必须与掩模一起使用，不能当成真实零值；
- 显示范围（tmin/tmax）只用于生成叠图预览，不回写对齐数据。
"""
from array import array


def warp_u16(src, sw, sh, m_inv, ow, oh, nearest=False):
    """按 可见光->热图 的逆变换，把 16 位热图重采样到可见光图坐标系。

    返回 (aligned array('H'), mask bytearray, 有效像素数)。
    有效域：连续采样点落在 [0, sw-1] x [0, sh-1] 内。
    """
    a, b, c, d, e, f = m_inv
    aligned = array('H', bytes(2 * ow * oh))
    mask = bytearray(ow * oh)
    count = 0
    swm1 = sw - 1
    shm1 = sh - 1
    for y in range(oh):
        base_x = b * y + c
        base_y = e * y + f
        row = y * ow
        for x in range(ow):
            tx = a * x + base_x
            ty = d * x + base_y
            if 0.0 <= tx <= swm1 and 0.0 <= ty <= shm1:
                if nearest:
                    xi = int(tx + 0.5)
                    yi = int(ty + 0.5)
                    aligned[row + x] = src[yi * sw + xi]
                else:
                    x0 = int(tx)
                    y0 = int(ty)
                    fx = tx - x0
                    fy = ty - y0
                    i0 = y0 * sw + x0
                    v00 = src[i0]
                    v10 = src[i0 + 1]
                    v01 = src[i0 + sw]
                    v11 = src[i0 + sw + 1]
                    top = v00 + (v10 - v00) * fx
                    bot = v01 + (v11 - v01) * fx
                    aligned[row + x] = int(top + (bot - top) * fy + 0.5)
                mask[row + x] = 255
                count += 1
    return aligned, mask, count


def auto_range(aligned, mask, lo_pct=2.0, hi_pct=98.0):
    """按有效像素的百分位数估计显示范围，返回 (tmin, tmax) 或 None。"""
    vals = sorted(aligned[i] for i in range(len(mask)) if mask[i])
    if not vals:
        return None

    def pct(p):
        k = (len(vals) - 1) * p / 100.0
        i = int(k)
        frac = k - i
        if i + 1 < len(vals):
            return vals[i] * (1.0 - frac) + vals[i + 1] * frac
        return float(vals[i])

    return pct(lo_pct), pct(hi_pct)


# 铁红（iron）伪彩色控制点：黑 -> 暗红 -> 红 -> 橙 -> 黄 -> 白
_IRON_STOPS = (
    (0.00, (0, 0, 0)),
    (0.25, (127, 0, 0)),
    (0.50, (255, 31, 0)),
    (0.75, (255, 160, 0)),
    (0.90, (255, 255, 0)),
    (1.00, (255, 255, 255)),
)


def _iron(t):
    for i in range(1, len(_IRON_STOPS)):
        t1, c1 = _IRON_STOPS[i]
        if t <= t1:
            t0, c0 = _IRON_STOPS[i - 1]
            f = (t - t0) / (t1 - t0) if t1 > t0 else 0.0
            return tuple(int(c0[k] + (c1[k] - c0[k]) * f + 0.5) for k in range(3))
    return _IRON_STOPS[-1][1]


_IRON_LUT = [_iron(i / 255.0) for i in range(256)]


def make_overlay(vis_rgb, aligned, mask, npix, tmin, tmax, alpha):
    """生成叠图 RGB。只读 aligned/mask，不修改它们。"""
    if tmax <= tmin:
        tmax = tmin + 1.0
    inv = 1.0 / (tmax - tmin)
    keep = 1.0 - alpha
    out = bytearray(vis_rgb)
    for i in range(npix):
        if mask[i]:
            t = (aligned[i] - tmin) * inv
            if t < 0.0:
                t = 0.0
            elif t > 1.0:
                t = 1.0
            r, g, b = _IRON_LUT[int(t * 255.0)]
            j = i * 3
            out[j] = int(vis_rgb[j] * keep + r * alpha + 0.5)
            out[j + 1] = int(vis_rgb[j + 1] * keep + g * alpha + 0.5)
            out[j + 2] = int(vis_rgb[j + 2] * keep + b * alpha + 0.5)
    return out


def draw_cross(rgb, w, h, x, y, color, radius=4):
    """在 RGB 图上画十字标记（用于在叠图上标出控制点/检查点）。"""
    xi = int(round(x))
    yi = int(round(y))
    r, g, b = color
    for d in range(-radius, radius + 1):
        for px, py in ((xi + d, yi), (xi, yi + d)):
            if 0 <= px < w and 0 <= py < h:
                j = (py * w + px) * 3
                rgb[j] = r
                rgb[j + 1] = g
                rgb[j + 2] = b
