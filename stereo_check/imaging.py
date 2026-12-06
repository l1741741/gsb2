"""对应点测量: 灰度化、纹理评分、NCC 模板匹配与置信度。

全部为纯 Python 实现(无 numpy)。性能策略:
* 窗口求和/平方和走积分图 O(1);
* 模板与搜索窗的乘积和按滑窗增量更新, 每个候选位置 O(1);
* 对应点数量为散布的几十级, 离线查验足够快。

坐标约定: 所有坐标在"还原后的单眼尺度"上; 若调用方用了分析缩放,
由调用方把坐标线性映射回还原尺度, 本模块只处理传入的像素数组。
"""

from __future__ import annotations

from dataclasses import dataclass

# ITU-R BT.601 亮度权重(定点, 除以 1000)。
_W_R, _W_G, _W_B = 299, 587, 114


@dataclass
class Match:
    """一对对应点, 坐标位于左眼/右眼同一单眼像素坐标系。"""
    point_id: str
    lx: float
    ly: float
    rx: float
    ry: float
    dx: float            # rx - lx(水平视差, 负=右眼画面在左眼左侧)
    dy: float            # ry - ly(竖向偏差, 正=右眼画面偏低)
    ncc: float           # 最佳归一化相关系数 [-1, 1]
    reverse_error: float # 反向匹配位置误差(像素), -1 表示未做反向校验
    confidence: str      # high / medium / low
    source: str          # auto / user
    depth: str | None = None   # near / far, 仅当点落在用户标注区域内
    note: str = ""


def to_gray(rgb: bytearray | bytes, width: int, height: int) -> bytearray:
    """rgb24 缓冲转灰度 bytearray。"""
    gray = bytearray(width * height)
    idx = 0
    for i in range(0, width * height * 3, 3):
        gray[idx] = (
            rgb[i] * _W_R + rgb[i + 1] * _W_G + rgb[i + 2] * _W_B
        ) // 1000
        idx += 1
    return gray


def integral_images(gray: bytearray, width: int, height: int
                    ) -> tuple[list[int], list[int]]:
    """返回灰度与灰度平方的积分图(各 (w+1)*(h+1), 边界补零)。"""
    stride = width + 1
    integ = [0] * (stride * (height + 1))
    sq = [0] * (stride * (height + 1))
    for y in range(height):
        row_sum = 0
        row_sq = 0
        src = y * width
        out = (y + 1) * stride + 1
        for x in range(width):
            v = gray[src + x]
            row_sum += v
            row_sq += v * v
            integ[out] = integ[out - stride] + row_sum
            sq[out] = sq[out - stride] + row_sq
            out += 1
    return integ, sq


def rect_sum(table: list[int], stride: int, x: int, y: int,
             win: int) -> int:
    """积分图上 (x,y) 起 win*win 窗口的和, 坐标为窗口左上角。"""
    x2, y2 = x + win, y + win
    return (table[y2 * stride + x2] - table[y * stride + x2]
            - table[y2 * stride + x] + table[y * stride + x])


def structure_score(gray: bytearray, width: int, height: int,
                    cx: int, cy: int, radius: int = 3
                    ) -> tuple[float, float]:
    """结构张量纹理分, 返回 (x 向能量, y 向能量) 的窗口均值。

    水平边缘只有 y 能量(aperture 问题), 无法做水平立体匹配,
    调用方要求两个方向都有量才接受。
    """
    x0 = max(1, cx - radius)
    x1 = min(width - 1, cx + radius + 1)
    y0 = max(1, cy - radius)
    y1 = min(height - 1, cy + radius + 1)
    gxx = gyy = 0
    count = 0
    for y in range(y0, y1):
        base = y * width
        for x in range(x0, x1):
            gx = gray[base + x + 1] - gray[base + x - 1]
            gy = gray[base + x + width] - gray[base - width]
            gxx += gx * gx
            gyy += gy * gy
            count += 1
    if not count:
        return 0.0, 0.0
    return gxx / count, gyy / count


def auto_seeds(gray: bytearray, width: int, height: int,
               grid_x: int = 10, grid_y: int = 8,
               texture_threshold: float = 12.0,
               win: int = 9, margin: int = 24) -> list[tuple[int, int]]:
    """在规则网格上散布选点, 每格取 x/y 纹理能量综合最高者。

    两个方向都要超过阈值的 1/3, 以此剔除天空水平边缘这类 aperture 点;
    纯弱纹理格留空(不硬凑对应点)。
    """
    seeds: list[tuple[int, int]] = []
    cell_w = (width - 2 * margin) / grid_x
    cell_h = (height - 2 * margin) / grid_y
    directional_min = texture_threshold / 3.0
    for gy in range(grid_y):
        for gx in range(grid_x):
            bx = margin + int(cell_w * gx)
            by = margin + int(cell_h * gy)
            ex = max(bx + 1, margin + int(cell_w * (gx + 1)))
            ey = max(by + 1, margin + int(cell_h * (gy + 1)))
            best: tuple[float, int, int] | None = None
            for y in range(by, ey, 2):
                for x in range(bx, ex, 2):
                    ex_energy, ey_energy = structure_score(
                        gray, width, height, x, y
                    )
                    if ex_energy < directional_min \
                            or ey_energy < directional_min:
                        continue
                    score = ex_energy + ey_energy
                    if best is None or score > best[0]:
                        best = (score, x, y)
            if best and best[0] >= texture_threshold:
                x, y = best[1], best[2]
                if win // 2 <= x < width - win // 2 and \
                        win // 2 <= y < height - win // 2:
                    seeds.append((x, y))
    return seeds


def _window_std(sq_integ: list[int], integ: list[int], stride: int,
                x: int, y: int, win: int) -> float:
    n = win * win
    s = rect_sum(integ, stride, x, y, win)
    ss = rect_sum(sq_integ, stride, x, y, win)
    var = max(0.0, ss - (s * s) / n)
    return (var / n) ** 0.5


def ncc_match(left_gray: bytearray, right_gray: bytearray,
              width: int, height: int,
              cx: int, cy: int, win: int = 9,
              max_disp: int = 60, max_dy: int = 20,
              disp_sign: int = 0
              ) -> tuple[float, float, float, bool]:
    """以左眼 (cx,cy) 为中心取 win*win 模板, 在右眼搜索零均值 NCC 峰。

    NCC = Σ(t-t̄)(r-r̄) / sqrt(Σ(t-t̄)² · Σ(r-r̄)²)。
    返回 (best_x, best_y, best_ncc, textured)。
    textured=False 表示模板本身方差过低, 调用方应放弃该点(留空)。
    disp_sign: 0=双向搜索; -1=只在右眼更左侧找(常规负视差);
               +1=只在右眼更右侧找(眼序互换场景)。
    """
    half = win // 2
    n = win * win
    tx0, ty0 = cx - half, cy - half
    r_integ, r_sq = integral_images(right_gray, width, height)
    stride = width + 1
    l_integ, l_sq = integral_images(left_gray, width, height)
    t_std = _window_std(l_sq, l_integ, stride, tx0, ty0, win)
    if t_std < 0.5:
        return 0.0, 0.0, 0.0, False
    t_mean = rect_sum(l_integ, stride, tx0, ty0, win) / n
    # sqrt(Σ(t-t̄)²); 右窗对应量为 r_std*n, 分母两者相乘。
    t_norm = t_std * (n ** 0.5)

    if disp_sign < 0:
        x_lo, x_hi = max(half, cx - max_disp), min(width - half - 1, cx)
    elif disp_sign > 0:
        x_lo, x_hi = max(half, cx), min(width - half - 1, cx + max_disp)
    else:
        x_lo = max(half, cx - max_disp)
        x_hi = min(width - half - 1, cx + max_disp)
    y_lo = max(half, cy - max_dy)
    y_hi = min(height - half - 1, cy + max_dy)

    # 零均值模板(扁平)与零均值模长。
    t0 = [0.0] * n
    k = 0
    for wy in range(win):
        base_l = (ty0 + wy) * width + tx0
        for wx in range(win):
            t0[k] = left_gray[base_l + wx] - t_mean
            k += 1

    def _ncc_at(rx: int, ry: int) -> float:
        """直接计算 (rx,ry) 处的零均值 NCC, 作为正确性基准。"""
        wx0, wy0 = rx - half, ry - half
        r_mean = rect_sum(r_integ, stride, wx0, wy0, win) / n
        r_std = _window_std(r_sq, r_integ, stride, wx0, wy0, win)
        if r_std < 0.5:
            return -2.0
        num = 0.0
        kk = 0
        for wy in range(win):
            row = (wy0 + wy) * width + wx0
            for wx in range(win):
                num += t0[kk] * (right_gray[row + wx] - r_mean)
                kk += 1
        return num / (t_norm * r_std * (n ** 0.5))

    best = (-2.0, x_lo, y_lo)
    for ry in range(y_lo, y_hi + 1):
        for rx in range(x_lo, x_hi + 1):
            wx0, wy0 = rx - half, ry - half
            r_mean = rect_sum(r_integ, stride, wx0, wy0, win) / n
            r_std = _window_std(r_sq, r_integ, stride, wx0, wy0, win)
            if r_std < 0.5:
                continue
            # 零均值 NCC 分子; Σt0=0, 可直接用 t0 与原始右窗求点积。
            num = 0.0
            kk = 0
            for wy in range(win):
                row = (wy0 + wy) * width + wx0
                for wx in range(win):
                    num += t0[kk] * (right_gray[row + wx] - r_mean)
                    kk += 1
            ncc = num / (t_norm * r_std * (n ** 0.5))
            if ncc > best[0]:
                best = (ncc, rx, ry)

    best_ncc, bx, by = best
    if best_ncc <= -1.5:
        return float(bx), float(by), 0.0, True

    # 亚像素: 峰周围 3x3 的 NCC 二次抛物面拟合(直接计算保证正确)。
    sx = sy = 0.0
    if half < bx < width - half - 1 and half < by < height - half - 1:
        c = best_ncc
        left_v = _ncc_at(bx - 1, by)
        right_v = _ncc_at(bx + 1, by)
        up_v = _ncc_at(bx, by - 1)
        down_v = _ncc_at(bx, by + 1)
        denom_x = left_v + right_v - 2 * c
        denom_y = up_v + down_v - 2 * c
        if abs(denom_x) > 1e-9:
            sx = max(-1.0, min(1.0, 0.5 * (left_v - right_v) / denom_x))
        if abs(denom_y) > 1e-9:
            sy = max(-1.0, min(1.0, 0.5 * (up_v - down_v) / denom_y))
    return bx + sx, by + sy, max(-1.0, min(1.0, best_ncc)), True


def find_correspondences(left_rgb: bytearray, right_rgb: bytearray,
                         width: int, height: int,
                         user_points: list[tuple[int, int]] | None = None,
                         win: int = 9, max_disp: int = 60,
                         max_dy: int = 20,
                         analysis_scale: float = 1.0
                         ) -> list[Match]:
    """散布自动点 + 用户点, 逐点 NCC 匹配并做反向校验。

    每个种子按常规负视差方向先匹配; 若峰值弱, 再用正视差方向重试
    (眼序互换素材)。反向校验在与前向相反的方向上进行。
    analysis_scale: 分析画面相对还原尺度的缩放比,
    输出坐标统一除回还原尺度。弱纹理/低相关点直接丢弃(留空)。
    """
    left_gray = to_gray(left_rgb, width, height)
    right_gray = to_gray(right_rgb, width, height)

    seeds = auto_seeds(left_gray, width, height, win=win)
    seed_set = set(seeds)
    user_set: set[tuple[int, int]] = set()
    half = win // 2
    for ux, uy in user_points or []:
        ax = int(round(ux * analysis_scale))
        ay = int(round(uy * analysis_scale))
        if not (half <= ax < width - half and half <= ay < height - half):
            continue
        user_set.add((ax, ay))
        if (ax, ay) not in seed_set:
            seeds.append((ax, ay))
            seed_set.add((ax, ay))

    matches: list[Match] = []
    for idx, (cx, cy) in enumerate(seeds):
        # 第一轮常规负视差(右眼匹配点更靠左), 第二轮正视差(互换眼序)。
        candidates = []
        for sign in (-1, +1):
            bx, by, ncc, textured = ncc_match(
                left_gray, right_gray, width, height, cx, cy,
                win=win, max_disp=max_disp, max_dy=max_dy,
                disp_sign=sign,
            )
            if textured:
                candidates.append((ncc, sign, bx, by))
        if not candidates:
            continue  # 弱纹理模板: 留空
        candidates.sort(reverse=True)
        ncc, sign, bx, by = candidates[0]

        # 严格左右一致性: 从右眼最佳点回配左眼。回配是前向的逆映射,
        # 方向必须相反(前向 L->R 负视差, 回配 R->L 即正视差方向)。
        # 周期性纹理的假峰无法通过同位校验(回到另一个周期位置),
        # 这是比单向相关更强的遮挡/歧义剔除。
        rev_x, rev_y, rev_ncc, rev_textured = ncc_match(
            right_gray, left_gray, width, height,
            int(round(bx)), int(round(by)), win=win,
            max_disp=max_disp, max_dy=max_dy, disp_sign=-sign,
        )
        if not rev_textured or rev_ncc < 0.9:
            continue
        rev_err = ((rev_x - cx) ** 2 + (rev_y - cy) ** 2) ** 0.5
        if rev_err > 0.75:
            continue  # 左右不一致: 遮挡/周期歧义, 留空
        conf = "high" if (ncc >= 0.95 and rev_err <= 0.5) else "medium"
        note = "" if conf == "high" else "lr-check-marginal"
        src = "user" if (cx, cy) in user_set else "auto"
        pid = f"P{idx:03d}"
        lx, ly = cx / analysis_scale, cy / analysis_scale
        rx, ry = bx / analysis_scale, by / analysis_scale
        matches.append(Match(
            point_id=pid, lx=lx, ly=ly, rx=rx, ry=ry,
            dx=rx - lx, dy=ry - ly, ncc=ncc,
            reverse_error=rev_err / analysis_scale,
            confidence=conf, source=src, note=note,
        ))
    return matches
