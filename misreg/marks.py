"""十字定位点检测与匹配。

流程：掩膜连通域 -> 按形状筛出十字标记 -> 参考图与抽样图按位置配对。
质心给出亚像素坐标。被遮挡/缺失的标记在配对阶段自然落空，
不会进入后续拟合。
"""


def components(mask, w, h):
    """8-连通域标记。返回 [{cx, cy, n, bbox}]，坐标为质心（浮点）。"""
    m = bytearray(mask)  # 复制，避免改动调用方的掩膜
    comps = []
    for i in range(len(m)):
        if not m[i]:
            continue
        stack = [i]
        m[i] = 0
        n = sx = sy = 0
        minx, miny, maxx, maxy = w, h, -1, -1
        while stack:
            j = stack.pop()
            y, x = divmod(j, w)
            n += 1
            sx += x
            sy += y
            if x < minx:
                minx = x
            if x > maxx:
                maxx = x
            if y < miny:
                miny = y
            if y > maxy:
                maxy = y
            for dy in (-1, 0, 1):
                ny = y + dy
                if ny < 0 or ny >= h:
                    continue
                rowbase = ny * w
                for dx in (-1, 0, 1):
                    nx = x + dx
                    if 0 <= nx < w:
                        k = rowbase + nx
                        if m[k]:
                            m[k] = 0
                            stack.append(k)
        comps.append({
            "cx": sx / n, "cy": sy / n, "n": n,
            "bbox": (minx, miny, maxx, maxy),
        })
    return comps


def is_cross(comp, mask=None, w=0, h=0, min_size=5, max_size=120):
    """形状判据：外接框近方形、填充率符合十字（排除实心块/细条/大色块）、
    质心基本在框中心；给出掩膜时再查对角线——十字臂外的对角线上应基本
    无墨，借此排除圆点等填充率相近的形状。"""
    minx, miny, maxx, maxy = comp["bbox"]
    bw = maxx - minx + 1
    bh = maxy - miny + 1
    if not (min_size <= bw <= max_size and min_size <= bh <= max_size):
        return False
    if not (0.6 <= bw / bh <= 1.6):
        return False
    fill = comp["n"] / (bw * bh)
    if not (0.12 <= fill <= 0.72):
        return False
    if abs(comp["cx"] - (minx + maxx) / 2) > 0.25 * bw:
        return False
    if abs(comp["cy"] - (miny + maxy) / 2) > 0.25 * bh:
        return False
    if mask is not None:
        cx = (minx + maxx) / 2.0
        cy = (miny + maxy) / 2.0
        half = min(bw, bh) / 2.0
        t0, t1 = 0.45 * half, 0.8 * half
        total = hit = 0
        t = t0
        while t <= t1:
            for sx in (-1, 1):
                for sy in (-1, 1):
                    x = int(round(cx + sx * t))
                    y = int(round(cy + sy * t))
                    if 0 <= x < w and 0 <= y < h:
                        total += 1
                        hit += mask[y * w + x]
            t += 1.0
        if total and hit / total > 0.2:
            return False
    return True


def find_crosses(mask, w, h, **kw):
    """返回 [{cx, cy, size}]，按从上到下、从左到右排序，保证顺序稳定。

    位置取外接框中心而非像素质心：外接框由十字臂端点决定，
    对标记内部的颜色差异（叠印混合、轻微缺墨）不敏感。
    """
    out = []
    for c in components(mask, w, h):
        if is_cross(c, mask=mask, w=w, h=h, **kw):
            minx, miny, maxx, maxy = c["bbox"]
            out.append({
                "cx": (minx + maxx) / 2.0,
                "cy": (miny + maxy) / 2.0,
                "size": max(maxx - minx + 1, maxy - miny + 1),
            })
    out.sort(key=lambda m: (round(m["cy"] / 40), m["cx"]))
    return out


def match_marks(ref_marks, sample_marks, search_radius):
    """把参考图的每个十字配对到抽样图中最近的十字。

    返回 (pairs, missing_indices)：
    pairs = [(ref_index, sample_cx, sample_cy), ...]
    找不到的参考标记记入 missing（被遮挡/印丢/超出搜索半径）。
    """
    pairs = []
    missing = []
    used = set()
    for i, rm in enumerate(ref_marks):
        best = None
        bestd = search_radius
        for j, sm in enumerate(sample_marks):
            if j in used:
                continue
            d = ((sm["cx"] - rm["cx"]) ** 2 + (sm["cy"] - rm["cy"]) ** 2) ** 0.5
            if d <= bestd:
                bestd = d
                best = j
        if best is None:
            missing.append(i)
        else:
            used.add(best)
            pairs.append((i, sample_marks[best]["cx"], sample_marks[best]["cy"]))
    return pairs, missing
