"""合成织纹小样生成器：经纬交织 + 噪声 + 半透明斜纹。

周期故意取不整除图像尺寸的值，保证四边与四角都存在接缝误差；
alpha 通道同样带空间变化，用于验证半透明边纳入接缝处理。
"""
import math
import random


def weave(w=320, h=240, seed=7):
    rnd = random.Random(seed)
    px = bytearray(w * h * 4)
    for y in range(h):
        for x in range(w):
            warp = math.sin(2.0 * math.pi * x / 9.3)   # 经纱（竖向）
            weft = math.sin(2.0 * math.pi * y / 7.9)   # 纬纱（横向）
            over = ((x // 9) + (y // 8)) % 2 == 0       # 平纹上下交织
            t = warp if over else weft
            base = 150 + 38 * t + rnd.uniform(-6, 6)
            if over:
                r, g, b = base + 25, base - 5, base - 30
            else:
                r, g, b = base - 30, base - 5, base + 25
            # 半透明斜纹：alpha 随位置变化，边缘处左右/上下对不上
            a = 200 + 55 * math.sin(2.0 * math.pi * (x * 0.7 + y) / 31.7)
            i = (y * w + x) * 4
            px[i] = _c(r)
            px[i + 1] = _c(g)
            px[i + 2] = _c(b)
            px[i + 3] = _c(a)
    # 织标（视觉上标识一块“不能动”的区域）
    _fill_rect(px, w, h, (100, 150, 60, 36), (230, 220, 60, 255))
    _border(px, w, h, (100, 150, 60, 36), (120, 110, 20, 255))
    return w, h, bytes(px)


def _c(v):
    return 0 if v < 0 else (255 if v > 255 else int(v + 0.5))


def _fill_rect(px, w, h, rect, color):
    x, y, rw, rh = rect
    for yy in range(y, min(y + rh, h)):
        for xx in range(x, min(x + rw, w)):
            i = (yy * w + xx) * 4
            px[i:i + 4] = bytes(color)


def _border(px, w, h, rect, color):
    x, y, rw, rh = rect
    for xx in range(x, x + rw):
        for yy in (y, y + rh - 1):
            i = (yy * w + xx) * 4
            px[i:i + 4] = bytes(color)
    for yy in range(y, y + rh):
        for xx in (x, x + rw - 1):
            i = (yy * w + xx) * 4
            px[i:i + 4] = bytes(color)
