"""对应点读取、变换拟合与几何诊断（仅标准库）。

坐标约定：像素坐标，原点在图像左上角，x 向右，y 向下，允许小数（亚像素）。
变换统一表示为仿射六元组 (a, b, c, d, e, f)：
    vis_x = a*th_x + b*th_y + c
    vis_y = d*th_x + e*th_y + f
即把热图坐标映射到可见光图坐标（输出叠图的坐标系）。
"""
import csv
import math


class FitError(Exception):
    """点位或拟合存在问题，信息面向用户。"""


class Point(object):
    __slots__ = ('name', 'vx', 'vy', 'tx', 'ty', 'use', 'line_no')

    def __init__(self, name, vx, vy, tx, ty, use, line_no):
        self.name = name
        self.vx = vx
        self.vy = vy
        self.tx = tx
        self.ty = ty
        self.use = use  # 'fit' 或 'check'
        self.line_no = line_no


def load_points(path):
    """读取对应点 CSV。

    必需列：vis_x, vis_y, th_x, th_y（可见光侧 / 热图侧像素坐标）。
    可选列：name（点名称，缺省用行号），use（fit=参与拟合，check=仅用于检查，
    缺省 fit）。列名不区分大小写，允许有多余列。
    """
    points = []
    try:
        f = open(path, 'r', newline='', encoding='utf-8-sig')
    except OSError as exc:
        raise FitError('无法打开对应点表 %s：%s' % (path, exc))
    with f:
        reader = csv.DictReader(f)
        if reader.fieldnames is None:
            raise FitError('%s: 空的 CSV 文件' % path)
        header = {h.strip().lower(): h for h in reader.fieldnames if h}
        missing = [k for k in ('vis_x', 'vis_y', 'th_x', 'th_y') if k not in header]
        if missing:
            raise FitError(
                '%s: 缺少必需列 %s。表头需要包含 vis_x,vis_y,th_x,th_y'
                '（可选 name,use）' % (path, ','.join(missing)))
        for row_no, row in enumerate(reader, start=2):
            def cell(key):
                raw = row.get(header[key])
                return raw.strip() if raw else ''

            try:
                vx = float(cell('vis_x'))
                vy = float(cell('vis_y'))
                tx = float(cell('th_x'))
                ty = float(cell('th_y'))
            except ValueError:
                raise FitError('%s 第 %d 行：坐标不是数字，请检查该行'
                               % (path, row_no))
            name = cell('name') if 'name' in header else ''
            use = (cell('use') if 'use' in header else '').lower() or 'fit'
            if use not in ('fit', 'check'):
                raise FitError('%s 第 %d 行：use 列只能是 fit 或 check（当前 "%s"）'
                               % (path, row_no, use))
            if not name:
                name = 'P%02d' % (row_no - 1)
            points.append(Point(name, vx, vy, tx, ty, use, row_no))
    if not points:
        raise FitError('%s: 没有任何对应点' % path)
    names = [p.name for p in points]
    if len(set(names)) != len(names):
        raise FitError('%s: 存在重名的点，请让 name 列唯一' % path)
    return points


def solve_linear(mat, rhs):
    """高斯-约当消元（带部分主元）解 n 元线性方程组。"""
    n = len(mat)
    aug = [list(mat[i]) + [rhs[i]] for i in range(n)]
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(aug[r][col]))
        if abs(aug[piv][col]) < 1e-12:
            raise FitError('法方程奇异：点位退化（可能重复或共线），无法求解')
        aug[col], aug[piv] = aug[piv], aug[col]
        for r in range(n):
            if r == col:
                continue
            factor = aug[r][col] / aug[col][col]
            if factor:
                for c in range(col, n + 1):
                    aug[r][c] -= factor * aug[col][c]
    return [aug[i][n] / aug[i][i] for i in range(n)]


def fit_transform(fit_pts, model):
    """最小二乘拟合 热图->可见光 变换，返回仿射六元组。"""
    if model == 'similarity':
        return _fit_similarity(fit_pts)
    if model == 'affine':
        return _fit_affine(fit_pts)
    raise FitError('未知模型：%s' % model)


def _fit_similarity(pts):
    # vx = a*tx - b*ty + c ; vy = b*tx + a*ty + d
    mat = [[0.0] * 4 for _ in range(4)]
    rhs = [0.0] * 4
    for p in pts:
        rows = ((p.tx, -p.ty, 1.0, 0.0), (p.ty, p.tx, 0.0, 1.0))
        vals = (p.vx, p.vy)
        for r, v in zip(rows, vals):
            for i in range(4):
                rhs[i] += r[i] * v
                for j in range(4):
                    mat[i][j] += r[i] * r[j]
    a, b, c, d = solve_linear(mat, rhs)
    return (a, -b, c, b, a, d)


def _fit_affine(pts):
    mat = [[0.0] * 3 for _ in range(3)]
    rhs_x = [0.0] * 3
    rhs_y = [0.0] * 3
    for p in pts:
        r = (p.tx, p.ty, 1.0)
        for i in range(3):
            rhs_x[i] += r[i] * p.vx
            rhs_y[i] += r[i] * p.vy
            for j in range(3):
                mat[i][j] += r[i] * r[j]
    a, b, c = solve_linear([row[:] for row in mat], rhs_x)
    d, e, f = solve_linear(mat, rhs_y)
    return (a, b, c, d, e, f)


def invert_transform(m):
    a, b, c, d, e, f = m
    det = a * e - b * d
    if abs(det) < 1e-15:
        raise FitError('拟合出的变换不可逆（行列式为 0），点位可能退化')
    ia = e / det
    ib = -b / det
    id_ = -d / det
    ie = a / det
    ic = -(ia * c + ib * f)
    if_ = -(id_ * c + ie * f)
    return (ia, ib, ic, id_, ie, if_)


def apply_transform(m, x, y):
    a, b, c, d, e, f = m
    return a * x + b * y + c, d * x + e * y + f


def compute_residuals(m, pts):
    """返回 [(point, dx, dy, dist)]，残差在可见光图像素坐标下。"""
    out = []
    for p in pts:
        px, py = apply_transform(m, p.tx, p.ty)
        dx = px - p.vx
        dy = py - p.vy
        out.append((p, dx, dy, math.hypot(dx, dy)))
    return out


def rmse(residuals):
    if not residuals:
        return 0.0
    return math.sqrt(sum(r[3] ** 2 for r in residuals) / len(residuals))


def point_spread(fit_pts):
    """热图侧点位的协方差特征值 (lambda_max, lambda_min)，单位 px^2。"""
    n = len(fit_pts)
    mx = sum(p.tx for p in fit_pts) / n
    my = sum(p.ty for p in fit_pts) / n
    sxx = sum((p.tx - mx) ** 2 for p in fit_pts) / n
    syy = sum((p.ty - my) ** 2 for p in fit_pts) / n
    sxy = sum((p.tx - mx) * (p.ty - my) for p in fit_pts) / n
    tr = sxx + syy
    det = sxx * syy - sxy * sxy
    disc = math.sqrt(max(tr * tr / 4.0 - det, 0.0))
    return tr / 2.0 + disc, tr / 2.0 - disc


def check_point_geometry(fit_pts, model):
    """点位数量与分布检查，返回警告列表；严重问题抛 FitError。"""
    warnings = []
    n = len(fit_pts)
    if model == 'affine' and n < 3:
        raise FitError('仿射模型至少需要 3 个拟合点（当前 %d 个）。'
                       '请补充对应点，或改用 --model similarity' % n)
    if model == 'similarity' and n < 2:
        raise FitError('相似模型至少需要 2 个拟合点（当前 %d 个）' % n)
    lmax, lmin = point_spread(fit_pts)
    if lmax < 1.0:
        raise FitError('拟合点几乎重合（热图侧分布范围不足 1 px），'
                       '无法确定旋转和比例，请让点位在画面上分散开')
    if model == 'affine':
        ratio = lmin / lmax if lmax > 0 else 0.0
        if ratio < 1e-8:
            raise FitError('拟合点近乎共线，含倾斜的仿射变换无法稳定求解。'
                           '请补充不在同一直线上的点；若点位确实只能沿一条线布置，'
                           '可改用 --model similarity（不拟合倾斜）')
        if ratio < 1e-4:
            warnings.append('拟合点接近共线（短轴/长轴 ≈ %.1e），'
                            '垂直于点列方向的倾斜可能不可靠' % math.sqrt(ratio))
    if model == 'affine' and n == 3:
        warnings.append('仿射模型只有 3 个拟合点，恰好定解、没有冗余，'
                        '任何一个误点都会直接反映到结果里；建议至少 4 个点')
    return warnings
