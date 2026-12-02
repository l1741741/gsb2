"""相似变换（平移+旋转）拟合与异常点剔除。

稳健策略：穷举全部两点子集，每个子集确定一个相似变换，
按 min_tol 内点计数打分取最优（确定性 RANSAC，无随机），
再对最优内点集做最小二乘精化。相比"中位数平移起步 + 迭代剔除"，
它从第一步就带旋转，不会在整体旋转时把正常点误判为异常。
"""
import math


def fit_similarity(pairs):
    """pairs = [(xr, yr, xs, ys), ...]，返回 (theta_deg, tx, ty)，ref -> sample。"""
    n = len(pairs)
    mxr = sum(p[0] for p in pairs) / n
    myr = sum(p[1] for p in pairs) / n
    mxs = sum(p[2] for p in pairs) / n
    mys = sum(p[3] for p in pairs) / n
    sxx = sxy = 0.0
    for xr, yr, xs, ys in pairs:
        ax, ay = xr - mxr, yr - myr
        bx, by = xs - mxs, ys - mys
        sxx += ax * bx + ay * by
        sxy += ax * by - ay * bx
    theta = math.atan2(sxy, sxx)
    c, s = math.cos(theta), math.sin(theta)
    tx = mxs - (c * mxr - s * myr)
    ty = mys - (s * mxr + c * myr)
    return math.degrees(theta), tx, ty


def _similarity_from_two(p, q):
    """由两对对应点确定相似变换。参考点重合时返回 None。"""
    ax, ay = q[0] - p[0], q[1] - p[1]
    bx, by = q[2] - p[2], q[3] - p[3]
    if math.hypot(ax, ay) < 0.5:
        return None
    da = math.atan2(by, bx) - math.atan2(ay, ax)
    c, s = math.cos(da), math.sin(da)
    tx = p[2] - (c * p[0] - s * p[1])
    ty = p[3] - (s * p[0] + c * p[1])
    return math.degrees(da), tx, ty


def apply_transform(theta_deg, tx, ty, x, y):
    t = math.radians(theta_deg)
    c, s = math.cos(t), math.sin(t)
    return c * x - s * y + tx, s * x + c * y + ty


def residuals(pairs, theta_deg, tx, ty):
    out = []
    for xr, yr, xs, ys in pairs:
        ex, ey = apply_transform(theta_deg, tx, ty, xr, yr)
        out.append((xs - ex, ys - ey))
    return out


def _inliers(pairs, theta, tx, ty, tol):
    mags = [math.hypot(dx, dy) for dx, dy in residuals(pairs, theta, tx, ty)]
    idx = [i for i, r in enumerate(mags) if r <= tol]
    return idx, sum(mags[i] for i in idx)


def robust_fit(pairs, min_tol=2.0):
    """稳健拟合。返回 dict 或 None（无配对时）：

    {theta_deg, tx, ty, inliers, outliers, rotation_reliable}
    inliers/outliers 为 pairs 中的下标。内点不足 3 个时退化为
    纯平移，旋转角为 None（不可靠就不硬报）。
    """
    n = len(pairs)
    if n == 0:
        return None
    if n == 1:
        p = pairs[0]
        return {"theta_deg": None, "tx": p[2] - p[0], "ty": p[3] - p[1],
                "inliers": [0], "outliers": [], "rotation_reliable": False}

    # 穷举两点子集，选内点最多、残差和最小的变换
    best = None  # (n_inliers, -residual_sum, theta, tx, ty)
    for i in range(n):
        for j in range(i + 1, n):
            cand = _similarity_from_two(pairs[i], pairs[j])
            if cand is None:
                continue
            theta, tx, ty = cand
            idx, sres = _inliers(pairs, theta, tx, ty, min_tol)
            key = (len(idx), -sres)
            if best is None or key > best[0]:
                best = (key, theta, tx, ty)
    if best is None:  # 所有参考点重合
        p = pairs[0]
        return {"theta_deg": None, "tx": p[2] - p[0], "ty": p[3] - p[1],
                "inliers": [0], "outliers": list(range(1, n)),
                "rotation_reliable": False}

    (_, theta, tx, ty) = best[0], best[1], best[2], best[3]
    inliers, _ = _inliers(pairs, theta, tx, ty, min_tol)

    if len(inliers) >= 3:
        # 最小二乘精化后重新划定内点
        theta, tx, ty = fit_similarity([pairs[i] for i in inliers])
        inliers, _ = _inliers(pairs, theta, tx, ty, min_tol)
        rotation_reliable = True
    else:
        # 退化为纯平移：取内点位移中位数
        dxs = sorted(pairs[i][2] - pairs[i][0] for i in inliers)
        dys = sorted(pairs[i][3] - pairs[i][1] for i in inliers)
        tx, ty = dxs[len(dxs) // 2], dys[len(dys) // 2]
        theta = None
        rotation_reliable = False
    return {
        "theta_deg": theta,
        "tx": tx,
        "ty": ty,
        "inliers": inliers,
        "outliers": [i for i in range(n) if i not in set(inliers)],
        "rotation_reliable": rotation_reliable,
    }
