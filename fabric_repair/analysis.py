"""织物场景分析：明暗分区、笔直分区线、织纹朝向与尺度。

所有几何量都在图像像素坐标系中定义：
- 数组索引为 ``[y, x]``；
- 几何点写作 ``(x, y)``；
- 直线用法线参数 ``rho = x*cos(theta) + y*sin(theta)``，
  ``theta`` 是法线相对 +x 轴的夹角（弧度），直线自身方向角为
  ``line_angle = theta + 90° (mod 180)``。
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
from scipy import ndimage as ndi


def luminance(rgb: np.ndarray) -> np.ndarray:
    return (
        0.299 * rgb[..., 0].astype(np.float32)
        + 0.587 * rgb[..., 1].astype(np.float32)
        + 0.114 * rgb[..., 2].astype(np.float32)
    )


def smooth_tone(gray: np.ndarray, known: np.ndarray, sigma: float = 9.0) -> np.ndarray:
    """归一化高斯平滑得到低频色调场；遮罩内也能由周围已知像素插值。"""
    g = gray.astype(np.float32)
    w = known.astype(np.float32)
    num = ndi.gaussian_filter(g * w, sigma=sigma, mode="reflect")
    den = ndi.gaussian_filter(w, sigma=sigma, mode="reflect")
    tone = num / np.maximum(den, 1e-6)
    plain = ndi.gaussian_filter(g, sigma=sigma, mode="reflect")
    return np.where(den > 1e-3, tone, plain).astype(np.float32)


def cluster_1d(values: np.ndarray, k: int = 2, seed: int = 0) -> np.ndarray:
    """一维 k-means，返回升序聚类中心。"""
    v = np.asarray(values, dtype=np.float64)
    if v.size == 0:
        return np.linspace(0, 255, k)
    if v.size < k:
        return np.sort(np.unique(v))[0] * np.ones(k) if v.size == 1 else np.linspace(v.min(), v.max(), k)
    rng = np.random.default_rng(seed)
    centers = np.quantile(v, np.linspace(0.15, 0.85, k))
    if k > 1 and np.any(np.diff(centers) < 1e-6):
        centers = rng.choice(v, size=k, replace=False).astype(np.float64)
    for _ in range(30):
        labels = np.argmin(np.abs(v[:, None] - centers[None, :]), axis=1)
        new_centers = centers.copy()
        for j in range(k):
            members = v[labels == j]
            if members.size:
                new_centers[j] = members.mean()
        if np.max(np.abs(new_centers - centers)) < 1e-4:
            centers = new_centers
            break
        centers = new_centers
    return np.sort(centers)


@dataclass
class PartitionLine:
    """笔直分区线的规范表示。

    - ``angle_deg``：直线自身方向角 α ∈ [0,180)（图像坐标 x 右、y 下）；
    - ``nx, ny``：与 α 配套的单位法线 ``n = (-sin α, cos α)``；
    - ``rho``：满足 ``n·p = rho``，即直线到原点的有向距离；
    - 有符号距离 ``s = x*nx + y*ny - rho``。
    """

    angle_deg: float
    nx: float
    ny: float
    rho: float
    inliers: int
    span: float  # 沿直线方向的支撑长度（像素）

    @property
    def theta(self) -> float:
        """法线角（弧度，atan2(ny, nx)，可能落在 (-pi, pi]）。"""
        return math.atan2(self.ny, self.nx)

    def to_json(self) -> dict:
        return {
            "line_angle_deg": round(self.angle_deg, 3),
            "normal_angle_deg": round(math.degrees(self.theta) % 360.0, 3),
            "rho_px": round(self.rho, 2),
            "normal_xy": [round(self.nx, 5), round(self.ny, 5)],
            "inliers": int(self.inliers),
            "span_px": round(self.span, 1),
        }

    def signed_distance(self, xx: np.ndarray, yy: np.ndarray) -> np.ndarray:
        return xx * self.nx + yy * self.ny - self.rho


def _canonical_line(direction: np.ndarray, points_xy: np.ndarray) -> PartitionLine:
    """由直线方向向量与内点 (x,y) 构造规范表示。"""
    d = direction / max(float(np.linalg.norm(direction)), 1e-12)
    alpha = math.atan2(float(d[1]), float(d[0])) % math.pi
    nx, ny = -math.sin(alpha), math.cos(alpha)
    mean = points_xy.mean(axis=0)
    rho = float(nx * mean[0] + ny * mean[1])
    proj = ((points_xy[:, 0] - mean[0]) * math.cos(alpha)
            + (points_xy[:, 1] - mean[1]) * math.sin(alpha))
    return PartitionLine(
        angle_deg=math.degrees(alpha),
        nx=float(nx), ny=float(ny), rho=rho,
        inliers=int(points_xy.shape[0]),
        span=float(proj.max() - proj.min()),
    )


def _pca_line(points_xy: np.ndarray) -> PartitionLine:
    """对点集 (N,2)=(x,y) 做 PCA，返回规范直线。"""
    mean = points_xy.mean(axis=0)
    cov = np.cov((points_xy - mean).T)
    eigvals, eigvecs = np.linalg.eigh(cov)
    direction = eigvecs[:, int(np.argmax(eigvals))]
    return _canonical_line(direction, points_xy)


def line_x_at_y(ln: PartitionLine, y: float) -> float:
    """近竖直直线在给定行 y 处的 x 坐标（nx*x + ny*y = rho）。"""
    if abs(ln.nx) < 1e-6:
        return float("nan")
    return (ln.rho - ln.ny * y) / ln.nx


def _ransac_fit_line(
    points: np.ndarray,
    tol: float = 1.6,
    iterations: int = 300,
    seed: int = 0,
    min_inliers: int = 36,
) -> PartitionLine | None:
    """对点集做 RANSAC 直线拟合，再用内点 PCA 精修。"""
    rng = np.random.default_rng(seed)
    n = points.shape[0]
    if n < 2:
        return None
    best_inl: np.ndarray | None = None
    best_count = 0
    for _ in range(iterations):
        i, j = rng.integers(0, n, size=2)
        if i == j:
            continue
        p0 = points[i]
        d = points[j] - p0
        length = math.hypot(float(d[0]), float(d[1]))
        if length < 1e-6:
            continue
        d /= length
        rel = points - p0
        dist = np.abs(rel[:, 0] * d[1] - rel[:, 1] * d[0])
        inl = dist <= tol
        count = int(inl.sum())
        if count > best_count:
            best_count = count
            best_inl = inl
    if best_inl is None or best_count < min_inliers:
        return None
    ln = _pca_line(points[best_inl])
    d = ln.signed_distance(points[:, 0], points[:, 1])
    inl2 = np.abs(d) <= tol * 0.75
    if int(inl2.sum()) >= min_inliers:
        ln = _pca_line(points[inl2])
    return ln


def _sequential_line_fits(
    points: np.ndarray,
    h: int,
    w: int,
    min_inliers: int = 36,
    max_lines: int = 4,
    tol: float = 1.6,
    rms_tol: float = 2.2,
) -> list[PartitionLine]:
    """在点集上顺序 RANSAC 拟合多条直线，带线性残差检验与去重。"""
    lines: list[PartitionLine] = []
    remaining = points
    cx0, cy0 = w / 2.0, h / 2.0
    for k in range(max_lines):
        if remaining.shape[0] < min_inliers:
            break
        ln = _ransac_fit_line(
            remaining, tol=tol, iterations=300, seed=100 + k, min_inliers=min_inliers
        )
        if ln is None:
            break
        d_all = ln.signed_distance(remaining[:, 0], remaining[:, 1])
        core = np.abs(d_all) <= tol * 0.875
        rms = float(np.sqrt(np.mean(d_all[core] ** 2))) if core.any() else 99.0
        if ln.span < min(h, w) * 0.22 or rms > rms_tol:
            break
        dup = False
        for old in lines:
            da = abs(ln.angle_deg - old.angle_deg) % 180.0
            da = min(da, 180.0 - da)
            sep = abs(
                ln.signed_distance(np.array(cx0), np.array(cy0))
                - old.signed_distance(np.array(cx0), np.array(cy0))
            )
            if da < 2.5 and sep < 12.0:
                dup = True
                break
        if not dup:
            lines.append(ln)
        remaining = remaining[np.abs(d_all) > 3.0]
    return lines


def detect_partition_lines(
    tone: np.ndarray,
    edge_quantile: float = 0.97,
    min_inliers: int = 36,
    max_lines: int = 4,
) -> list[PartitionLine]:
    """在低频色调场的强梯度边缘点上检测笔直分区线（通用兜底）。"""
    h, w = tone.shape
    gy, gx = np.gradient(tone.astype(np.float32))
    mag = np.hypot(gx, gy)
    positive = mag[mag > 1e-6]
    if positive.size < 50:
        return []
    threshold = max(2.0, float(np.quantile(positive, edge_quantile)))
    ys, xs = np.nonzero(mag >= threshold)
    points = np.stack([xs.astype(np.float64), ys.astype(np.float64)], axis=1)
    if points.shape[0] > 80000:
        idx = np.random.default_rng(7).choice(points.shape[0], 80000, replace=False)
        points = points[idx]
    return _sequential_line_fits(points, h, w, min_inliers, max_lines)


def zone_labels_from_tone(
    tone: np.ndarray, known: np.ndarray
) -> tuple[np.ndarray, np.ndarray, float]:
    """对低频色调做一维二聚类，返回 (zone 0=暗/1=亮, 中心, 阈值)。"""
    centers = cluster_1d(tone[known], k=2)
    threshold = float((centers[0] + centers[1]) / 2.0) if centers.size >= 2 else float(np.median(tone))
    zone = (tone > threshold).astype(np.uint8)
    return zone, centers, threshold


def detect_zone_boundary_lines(
    zone: np.ndarray,
    min_inliers: int = 40,
    max_lines: int = 4,
) -> list[PartitionLine]:
    """在二值分区标签的边界轮廓上拟合笔直分区线。

    色调阈值穿越点对模糊对称、位置稳定，比梯度峰值更贴近两块纹理的真实分界；
    遮罩内部的标签来自归一化色调插值，因此边界线天然被延伸过修补区。
    """
    h, w = zone.shape
    z = zone.astype(np.uint8)
    cross = np.ones((3, 3), dtype=bool)
    boundary = (
        ((z == 0) & ndi.binary_dilation(z == 1, structure=cross))
        | ((z == 1) & ndi.binary_dilation(z == 0, structure=cross))
    )
    ys, xs = np.nonzero(boundary)
    if xs.size < min_inliers:
        return []
    points = np.stack([xs.astype(np.float64), ys.astype(np.float64)], axis=1)
    return _sequential_line_fits(
        points, h, w, min_inliers=min_inliers, max_lines=max_lines,
        tol=1.2, rms_tol=1.6,
    )


@dataclass
class ZoneModel:
    zone: np.ndarray  # uint8, 0=暗调, 1=亮调（按色调聚类排序）
    colors: np.ndarray  # (2,3) float32 各区代表 RGB
    tone_centers: np.ndarray
    tone_threshold: float
    guide: np.ndarray  # (H,W,3) float32 结构引导图：分区底色 + 锐利直线
    line_distance: np.ndarray  # 到最近分区线的距离
    line_side_zone: dict[int, tuple[int, int]] = field(default_factory=dict)


def build_zone_model(
    rgb: np.ndarray,
    gray: np.ndarray,
    known: np.ndarray,
    tone: np.ndarray,
    lines: list[PartitionLine],
    zone: np.ndarray | None = None,
    tone_centers: np.ndarray | None = None,
    tone_threshold: float | None = None,
) -> ZoneModel:
    h, w = gray.shape
    if tone_centers is None:
        tone_centers = cluster_1d(tone[known], k=2)
    if tone_threshold is None:
        tone_threshold = float((tone_centers[0] + tone_centers[1]) / 2.0) if tone_centers.size >= 2 else float(np.median(tone))
    if zone is None:
        zone = (tone > tone_threshold).astype(np.uint8)
        zone = zone.astype(np.uint8)

    colors = np.zeros((2, 3), dtype=np.float32)
    if int(known.sum()) == 0:
        # 整图都在遮罩内：没有任何已知素材，给中性代表色，引擎会走未补分支
        colors[:] = np.median(rgb.reshape(-1, 3), axis=0)
    for z in (0, 1):
        members = known & (zone == z)
        if members.sum() >= 8:
            colors[z] = np.median(rgb[members], axis=0)
        elif int(known.sum()) > 0:
            colors[z] = np.median(rgb[known], axis=0)

    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    zone_sharp = zone.copy()
    line_dist = np.full((h, w), 1e6, dtype=np.float32)
    side_map: dict[int, tuple[int, int]] = {}

    for li, ln in enumerate(lines):
        s = ln.signed_distance(xx, yy)
        d = np.abs(s).astype(np.float32)
        line_dist = np.minimum(line_dist, d)
        pos_known = known & (s > 0)
        neg_known = known & (s < 0)
        if pos_known.sum() > 20 and neg_known.sum() > 20:
            t_pos = float(np.median(tone[pos_known]))
            t_neg = float(np.median(tone[neg_known]))
            z_pos = 1 if t_pos > tone_threshold else 0
            z_neg = 1 - z_pos
            side_map[li] = (z_neg, z_pos)  # s<0 -> z_neg, s>0 -> z_pos
            near = d <= 3.0
            zone_sharp[near & (s >= 0)] = z_pos
            zone_sharp[near & (s < 0)] = z_neg

    guide = colors[zone_sharp]  #  fancy indexing -> (H,W,3)
    return ZoneModel(
        zone=zone_sharp,
        colors=colors,
        tone_centers=tone_centers.astype(np.float32),
        tone_threshold=float(tone_threshold),
        guide=np.ascontiguousarray(guide, dtype=np.float32),
        line_distance=line_dist,
        line_side_zone=side_map,
    )


@dataclass
class TextureStats:
    orientation_deg: np.ndarray  # (H,W) 织纹方向角 [0,180)
    coherence: np.ndarray
    period_px: dict[int, float]  # 每个 zone 的大致织距
    angle_per_zone: dict[int, float]


def structure_tensor_orientation(gray: np.ndarray, hp_sigma: float = 2.0,
                                 smooth_sigma: float = 5.0) -> tuple[np.ndarray, np.ndarray]:
    """用高频谱 + 结构张量估计每像素织纹方向（直线方向，度）。"""
    g = gray.astype(np.float32)
    hp = g - ndi.gaussian_filter(g, sigma=hp_sigma, mode="reflect")
    gx = ndi.sobel(hp, axis=1)
    gy = ndi.sobel(hp, axis=0)
    jxx = ndi.gaussian_filter(gx * gx, sigma=smooth_sigma, mode="reflect")
    jyy = ndi.gaussian_filter(gy * gy, sigma=smooth_sigma, mode="reflect")
    jxy = ndi.gaussian_filter(gx * gy, sigma=smooth_sigma, mode="reflect")
    grad_axis = 0.5 * np.arctan2(2.0 * jxy, jxx - jyy)  # 法线（梯度主轴）
    line_ang = (np.degrees(grad_axis) + 90.0) % 180.0
    coh = np.sqrt(np.maximum((jxx - jyy) ** 2 + 4.0 * jxy * jxy, 0.0))
    coh /= np.maximum(jxx + jyy, 1e-6)
    return line_ang.astype(np.float32), coh.astype(np.float32)


def circular_mean_angle(angles_deg: np.ndarray, weights: np.ndarray | None = None) -> float:
    """角度按 180° 周期（无向纹理方向）求圆均值，返回 [0,180)。"""
    angles_deg = np.asarray(angles_deg, dtype=np.float64)
    if angles_deg.size == 0:
        return 0.0
    a = np.deg2rad(angles_deg * 2.0)
    if weights is None:
        c = np.mean(np.cos(a))
        s = np.mean(np.sin(a))
    else:
        w = weights.astype(np.float64)
        c = np.sum(w * np.cos(a)) / max(w.sum(), 1e-9)
        s = np.sum(w * np.sin(a)) / max(w.sum(), 1e-9)
    return float((np.rad2deg(np.arctan2(s, c)) / 2.0) % 180.0)


def estimate_period_per_zone(
    gray: np.ndarray,
    known: np.ndarray,
    zone: np.ndarray,
    patch: int = 64,
    max_patches: int = 10,
) -> dict[int, float]:
    """在各区干净区域取小块，用 FFT 功率峰估计织纹主周期（像素）。"""
    h, w = gray.shape
    hp = gray.astype(np.float32) - ndi.gaussian_filter(
        gray.astype(np.float32), sigma=2.0, mode="reflect"
    )
    if min(h, w) < 48:  # 小图无法放 64 窗口，给保守默认尺度
        return {0: 8.0, 1: 8.0}
    known_eroded = ndi.binary_erosion(known, structure=np.ones((7, 7)), border_value=0)
    yy, xx = np.mgrid[0:h, 0:w]
    result: dict[int, float] = {}
    rng = np.random.default_rng(11)
    window = np.hanning(patch).astype(np.float32)[None, :] * np.hanning(patch)[:, None]
    for z in (0, 1):
        candidates = np.nonzero(known_eroded & (zone == z))
        if candidates[0].size < patch * patch:
            result[z] = 8.0
            continue
        idx = rng.choice(candidates[0].size, size=min(max_patches, candidates[0].size), replace=False)
        periods: list[float] = []
        for i in idx:
            cy, cx = int(candidates[0][i]), int(candidates[1][i])
            y0 = min(max(cy - patch // 2, 0), h - patch)
            x0 = min(max(cx - patch // 2, 0), w - patch)
            block = hp[y0:y0 + patch, x0:x0 + patch] * window
            spec = np.abs(np.fft.rfft2(block)) ** 2
            spec[0, 0] = 0
            # 周期合理范围 3..24 px -> 频率 bin (每块周期数) patch/24 .. patch/3
            k_lo = max(1, int(round(patch / 24.0)))
            k_hi = min(spec.shape[0] - 1, int(round(patch / 3.0)))
            if k_hi <= k_lo:
                continue
            band = spec[k_lo:k_hi + 1, :]
            ky, kx = np.unravel_index(np.argmax(band), band.shape)
            ky += k_lo
            # rfft 频率：竖直方向 bin ky 周期数=ky（64 块），水平 kx 取绝对值
            cycles = max(ky, int(min(kx, patch - kx)))
            if cycles > 0:
                periods.append(patch / cycles)
        result[z] = float(np.median(periods)) if periods else 8.0
        result[z] = float(np.clip(result[z], 3.0, 24.0))
    return result


def analyze_scene(
    rgb: np.ndarray,
    mask: np.ndarray,
    tone_sigma: float = 9.0,
) -> tuple[np.ndarray, np.ndarray, list[PartitionLine], ZoneModel, TextureStats]:
    """完整分析流程，返回 tone、known、分区线、分区模型、纹理统计。"""
    gray = luminance(rgb)
    known = ~mask
    tone = smooth_tone(gray, known, sigma=tone_sigma)
    zone, centers, threshold = zone_labels_from_tone(tone, known)
    # 优先用两块色调的边界轮廓定直线；找不到再退回强梯度 Hough/RANSAC
    lines = detect_zone_boundary_lines(zone)
    if not lines:
        lines = detect_partition_lines(tone)
    zone_model = build_zone_model(
        rgb, gray, known, tone, lines,
        zone=zone, tone_centers=centers, tone_threshold=threshold,
    )
    ori, coh = structure_tensor_orientation(gray)
    periods = estimate_period_per_zone(gray, known, zone_model.zone)
    angle_per_zone: dict[int, float] = {}
    for z in (0, 1):
        sel = known & (zone_model.zone == z) & (coh > 0.18)
        if sel.sum() > 50:
            angle_per_zone[z] = circular_mean_angle(ori[sel], weights=coh[sel])
        else:
            angle_per_zone[z] = circular_mean_angle(ori[known & (coh > 0.18)])
    stats = TextureStats(
        orientation_deg=ori,
        coherence=coh,
        period_px=periods,
        angle_per_zone=angle_per_zone,
    )
    return tone, known, lines, zone_model, stats
