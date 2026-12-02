"""按墨色把像素分类到各色掩膜（减色叠印模型）。

实物印刷是减色过程：多种墨叠印时像素颜色是各墨色的"乘积混合"。
因此分类不做"最近单色"，而是先由墨色原型枚举全部叠印组合
（N 种墨 -> 2^N 个混合色），像素归入最近的组合后，该组合里的
每一种墨都在自己的掩膜中记为存在。这样同一位置重叠/套印的颜色
互不遮挡，各自标记保持完整。白纸（空组合）不落入任何掩膜。
"""

# 常见四色墨的近似 RGB，可用 --color name=r,g,b 覆盖或增删
DEFAULT_COLORS = {
    "cyan": (0, 158, 227),
    "magenta": (228, 0, 127),
    "yellow": (249, 221, 0),
    "black": (35, 35, 35),
}

DEFAULT_TOL = 100


def _blend_table(colors):
    """枚举全部叠印组合的混合色。返回 (色名列表, [(位掩码, (r,g,b)), ...])。"""
    names = list(colors)
    table = []
    for bits in range(1 << len(names)):
        r = g = b = 255
        for i, name in enumerate(names):
            if bits >> i & 1:
                p = colors[name]
                r = r * p[0] // 255
                g = g * p[1] // 255
                b = b * p[2] // 255
        table.append((bits, (r, g, b)))
    return names, table


def classify(rows, w, h, colors, tol=DEFAULT_TOL):
    """返回 {色名: bytearray(w*h)}，该墨存在的像素为 1。"""
    names, table = _blend_table(colors)
    masks = {name: bytearray(w * h) for name in names}
    tolsq = tol * tol
    for y in range(h):
        row = rows[y]
        base = y * w
        for x in range(w):
            p = 3 * x
            r, g, b = row[p], row[p + 1], row[p + 2]
            if r > 245 and g > 245 and b > 245:
                continue  # 白纸快路径
            best = 0
            bd = tolsq
            for bits, (br, bg, bb) in table:
                d = (r - br) * (r - br) + (g - bg) * (g - bg) + (b - bb) * (b - bb)
                if d <= bd:
                    bd = d
                    best = bits
            for i, name in enumerate(names):
                if best >> i & 1:
                    masks[name][base + x] = 1
    return masks
