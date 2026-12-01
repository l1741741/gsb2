"""核心算法：裁切、3x3 拼接预览、接缝度量、受限修复、对比图输出。

像素约定：RGBA8，bytearray/bytes，行优先。
保护掩码：bytearray，0=不保护，1..255=保护权重（>0 即禁止修改，
同时按 1+3*w/255 放大该处接缝误差在评判中的权重）。
"""


# ---------------------------------------------------------------- 基础工具

def clamp8(v):
    if v <= 0:
        return 0
    if v >= 255:
        return 255
    return int(v + 0.5)


def crop(px, w, h, rect):
    """rect = (x, y, cw, ch)，返回 (cw, ch, bytearray)。"""
    x, y, cw, ch = rect
    if x < 0 or y < 0 or x + cw > w or y + ch > h:
        raise ValueError("裁切矩形 %s 超出图像范围 %dx%d" % (rect, w, h))
    out = bytearray(cw * ch * 4)
    for row in range(ch):
        src = ((y + row) * w + x) * 4
        out[row * cw * 4:(row + 1) * cw * 4] = px[src:src + cw * 4]
    return cw, ch, out


def rects_to_tile(protect_rects, crop_rect):
    """源图坐标的保护矩形 -> 裁切后 tile 坐标（求交）。"""
    cx, cy, cw, ch = crop_rect
    out = []
    for (x, y, rw, rh, wt) in protect_rects:
        ix = max(x, cx)
        iy = max(y, cy)
        ix2 = min(x + rw, cx + cw)
        iy2 = min(y + rh, cy + ch)
        if ix2 > ix and iy2 > iy:
            out.append((ix - cx, iy - cy, ix2 - ix, iy2 - iy, wt))
    return out


def build_mask(w, h, rects):
    """保护矩形 (x,y,w,h,weight 0..1) -> 掩码 0..255（重叠取最大）。"""
    m = bytearray(w * h)
    for (x, y, rw, rh, wt) in rects:
        v = int(round(max(0.0, min(1.0, wt)) * 255))
        if v == 0:
            continue
        for yy in range(y, min(y + rh, h)):
            base = yy * w
            for xx in range(x, min(x + rw, w)):
                if v > m[base + xx]:
                    m[base + xx] = v
    return m


# ---------------------------------------------------------------- 接缝度量

def seam_error(px, w, h, protect=None):
    """接缝误差（每通道平均绝对差，0..255）。

    x_seam: 左右边对接（水平方向平铺产生的竖直接缝）
    y_seam: 上下边对接
    corner: 3x3 拼接中四角相遇点，四个角像素两两差异
    同时给出按保护权重放大后的 weighted 值与 alpha 通道单独值。
    """
    def wgt(i):
        return 1.0 + 3.0 * protect[i] / 255.0 if protect else 1.0

    xs = xs_w = xa = 0.0
    for y in range(h):
        a = (y * w) * 4
        b = (y * w + w - 1) * 4
        dr = abs(px[a] - px[b])
        dg = abs(px[a + 1] - px[b + 1])
        db = abs(px[a + 2] - px[b + 2])
        da = abs(px[a + 3] - px[b + 3])
        d = (dr + dg + db + da) / 4.0
        ww = (wgt(y * w) + wgt(y * w + w - 1)) / 2.0
        xs += d
        xs_w += d * ww
        xa += da
    ys = ys_w = ya = 0.0
    for x in range(w):
        a = x * 4
        b = ((h - 1) * w + x) * 4
        dr = abs(px[a] - px[b])
        dg = abs(px[a + 1] - px[b + 1])
        db = abs(px[a + 2] - px[b + 2])
        da = abs(px[a + 3] - px[b + 3])
        d = (dr + dg + db + da) / 4.0
        ww = (wgt(x) + wgt((h - 1) * w + x)) / 2.0
        ys += d
        ys_w += d * ww
        ya += da

    corners = [0, (w - 1) * 4, (h - 1) * w * 4, ((h - 1) * w + w - 1) * 4]
    cs = cs_w = 0.0
    pairs = 0
    for i in range(4):
        for j in range(i + 1, 4):
            a, b = corners[i], corners[j]
            d = (abs(px[a] - px[b]) + abs(px[a + 1] - px[b + 1])
                 + abs(px[a + 2] - px[b + 2]) + abs(px[a + 3] - px[b + 3])) / 4.0
            ww = (wgt(corners[i] // 4) + wgt(corners[j] // 4)) / 2.0
            cs += d
            cs_w += d * ww
            pairs += 1
    return {
        "x": xs / h, "y": ys / h, "corner": cs / pairs,
        "x_weighted": xs_w / h, "y_weighted": ys_w / h,
        "corner_weighted": cs_w / pairs,
        "alpha_x": xa / h, "alpha_y": ya / h,
    }


def worst_weighted(err):
    return max(err["x_weighted"], err["y_weighted"], err["corner_weighted"])


# ---------------------------------------------------------------- 接缝修复

def repair(px, w, h, band, protect=None, passes=5):
    """把四边修正到互相匹配，仅允许修改距边缘 band 像素以内、
    且未被保护的像素。

    修正量按到边缘的距离线性衰减；角部同时受水平/垂直两组修正时
    按权重归一化（取加权平均而非叠加），避免接缝叠加处双重加深。
    返回 (修复后像素, 改动掩码 0/255)。
    """
    out = bytearray(px)
    changed = bytearray(w * h)
    band = max(1, min(band, (min(w, h) + 1) // 2))
    for _ in range(max(1, passes)):
        # 每条边的目标值 = 对边均值；delta 按行/列预计算
        dl = [(0.0, 0.0, 0.0, 0.0)] * h  # 左边每行修正量
        dr = [(0.0, 0.0, 0.0, 0.0)] * h
        for y in range(h):
            a = (y * w) * 4
            b = (y * w + w - 1) * 4
            dl[y] = tuple((out[b + c] - out[a + c]) / 2.0 for c in range(4))
            dr[y] = tuple((out[a + c] - out[b + c]) / 2.0 for c in range(4))
        dt = [(0.0, 0.0, 0.0, 0.0)] * w
        db = [(0.0, 0.0, 0.0, 0.0)] * w
        for x in range(w):
            a = x * 4
            b = ((h - 1) * w + x) * 4
            dt[x] = tuple((out[b + c] - out[a + c]) / 2.0 for c in range(4))
            db[x] = tuple((out[a + c] - out[b + c]) / 2.0 for c in range(4))

        fb = float(band)
        for y in range(h):
            wt = (band - y) / fb if y < band else 0.0
            wb = (y - (h - 1 - band)) / fb if y >= h - band else 0.0
            row = y * w
            for x in range(w):
                wl = (band - x) / fb if x < band else 0.0
                wr = (x - (w - 1 - band)) / fb if x >= w - band else 0.0
                wsum = wl + wr + wt + wb
                if wsum <= 0.0:
                    continue
                idx = row + x
                if protect is not None and protect[idx] > 0:
                    continue  # 保护区域禁止修改
                den = wsum if wsum > 1.0 else 1.0  # 角部归一化，防止双重加深
                base = idx * 4
                dly = dl[y]
                dry = dr[y]
                dtx = dt[x]
                dbx = db[x]
                for c in range(4):
                    corr = (wl * dly[c] + wr * dry[c]
                            + wt * dtx[c] + wb * dbx[c]) / den
                    if corr:
                        nv = clamp8(out[base + c] + corr)
                        if nv != out[base + c]:
                            out[base + c] = nv
                            changed[idx] = 255
    return out, changed


# ---------------------------------------------------------------- 可视化

def _set(px, w, h, x, y, color):
    if 0 <= x < w and 0 <= y < h:
        i = (y * w + x) * 4
        px[i:i + 4] = bytes(color)


def draw_rect_outline(px, w, h, rect, color):
    x, y, rw, rh = rect
    for xx in range(x, x + rw):
        _set(px, w, h, xx, y, color)
        _set(px, w, h, xx, y + rh - 1, color)
    for yy in range(y, y + rh):
        _set(px, w, h, x, yy, color)
        _set(px, w, h, x + rw - 1, yy, color)


def draw_cross(px, w, h, cx, cy, r, color):
    for d in range(-r, r + 1):
        _set(px, w, h, cx + d, cy, color)
        _set(px, w, h, cx, cy + d, color)


SEAM_COLOR = (255, 40, 40, 255)
CORNER_COLOR = (255, 220, 0, 255)
PROTECT_COLOR = (60, 130, 255, 255)


def tile_preview(tile, w, h, protect_rects=()):
    """3x3 拼接预览，叠加横竖接缝线与四角标记、保护区框。"""
    W, H = w * 3, h * 3
    out = bytearray(W * H * 4)
    for ty in range(3):
        for tx in range(3):
            for row in range(h):
                dst = ((ty * h + row) * W + tx * w) * 4
                out[dst:dst + w * 4] = tile[row * w * 4:(row + 1) * w * 4]
    # 横竖接缝线
    for gx in (w, 2 * w):
        for y in range(H):
            _set(out, W, H, gx, y, SEAM_COLOR)
    for gy in (h, 2 * h):
        for x in range(W):
            _set(out, W, H, x, gy, SEAM_COLOR)
    # 四角（3x3 中四个拼接交点）
    for cx in (w, 2 * w):
        for cy in (h, 2 * h):
            draw_cross(out, W, H, cx, cy, 4, CORNER_COLOR)
    # 保护区（画在中间那块 tile 上，避免满屏重复框）
    for (x, y, rw, rh, _wt) in protect_rects:
        draw_rect_outline(out, W, H, (w + x, h + y, rw, rh), PROTECT_COLOR)
    return W, H, out


def changes_overlay(tile, w, h, changed, protect_rects=()):
    """实际改动区域：原图压暗，改动像素标红，保护区描蓝框。"""
    out = bytearray(w * h * 4)
    for i in range(w * h):
        b = i * 4
        if changed[i]:
            out[b:b + 4] = bytes((255, 40, 40, 255))
        else:
            out[b] = tile[b] // 2
            out[b + 1] = tile[b + 1] // 2
            out[b + 2] = tile[b + 2] // 2
            out[b + 3] = 255
    for (x, y, rw, rh, _wt) in protect_rects:
        draw_rect_outline(out, w, h, (x, y, rw, rh), PROTECT_COLOR)
    return w, h, out


def stack_vertical(images, gap=8, gap_color=(32, 32, 32, 255)):
    """把多张同宽图竖向拼接（接缝前后对比）。"""
    w = images[0][0]
    total_h = sum(im[1] for im in images) + gap * (len(images) - 1)
    out = bytearray(total_h * w * 4)
    for i in range(total_h * w):
        out[i * 4:i * 4 + 4] = bytes(gap_color)
    y = 0
    for (iw, ih, px) in images:
        if iw != w:
            raise ValueError("宽度不一致，无法拼接")
        for row in range(ih):
            dst = ((y + row) * w) * 4
            out[dst:dst + w * 4] = px[row * w * 4:(row + 1) * w * 4]
        y += ih + gap
    return w, total_h, out
