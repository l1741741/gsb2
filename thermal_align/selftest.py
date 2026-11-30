"""自检：生成棋盘 + 角标样例，并用未参与拟合的点验证配准偏差。

覆盖三个用例：
  1. clean      正常点位 —— 拟合应成功，检查点 RMSE 足够小；
  2. badpoint   一个拟合点被故意写错 —— 工具必须点名报错而不是默默出图；
  3. nooverlap  点位把热图映射到可见光画面之外 —— 工具必须报“无重叠”。

运行：python3 thermal_align.py selftest [--out-dir 目录]
生成的样例图和 CSV 会保留在输出目录里，可直接拿去手动试 register/preview。
"""
import csv
import io
import math
import os
import random
import sys
from array import array
from contextlib import redirect_stderr, redirect_stdout

import geom
import pngio
import thermal_align as cli

# 场景尺寸
VW, VH = 800, 600          # 可见光图
TW, TH = 400, 300          # 热图
# 真实变换（热图 -> 可见光）：旋转 4°、比例 1.9、轻微剪切、平移
_TRUE_M = (1.89805, -0.09463, 130.0,
           0.15149, 1.89407, 90.0)
_NOOVERLAP_T = (2600.0, 1800.0)  # 无重叠用例的平移


def _temperature(vx, vy):
    """可见光坐标系下的解析温度场（单位：开尔文 x100，模拟 16 位热值）。"""
    t = 29600.0
    t += 800.0 * math.exp(-((vx - 330.0) ** 2 + (vy - 260.0) ** 2) / (2 * 70.0 ** 2))
    t += 1600.0 * math.exp(-((vx - 580.0) ** 2 + (vy - 380.0) ** 2) / (2 * 45.0 ** 2))
    t += 0.4 * (vx - 400.0) + 0.3 * (vy - 300.0)
    return t


def _fill_circle(rgb, w, h, cx, cy, r, color):
    for yy in range(cy - r, cy + r + 1):
        for xx in range(cx - r, cx + r + 1):
            if (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r and 0 <= xx < w and 0 <= yy < h:
                j = (yy * w + xx) * 3
                rgb[j] = color[0]
                rgb[j + 1] = color[1]
                rgb[j + 2] = color[2]


def build_visible():
    """棋盘格 + 彩色圆点角标，返回 (rgb, markers[(x, y), ...])。"""
    rgb = bytearray(VW * VH * 3)
    for y in range(VH):
        for x in range(VW):
            c = 200 if ((x // 50) + (y // 50)) % 2 == 0 else 110
            j = (y * VW + x) * 3
            rgb[j] = rgb[j + 1] = rgb[j + 2] = c
    markers = [(100 + 120 * i, 90 + 110 * j) for j in range(4) for i in range(6)]
    colors = ((230, 30, 30), (30, 160, 30), (30, 60, 220))
    for k, (mx, my) in enumerate(markers):
        _fill_circle(rgb, VW, VH, mx, my, 8, (0, 0, 0))
        _fill_circle(rgb, VW, VH, mx, my, 6, colors[k % 3])
    return rgb, markers


def build_thermal():
    """按真实变换从温度场采样出 400x300 的 16 位热图。"""
    m_inv = geom.invert_transform(_TRUE_M)
    data = array('H', bytes(2 * TW * TH))
    for y in range(TH):
        for x in range(TW):
            vx, vy = geom.apply_transform(_TRUE_M, x, y)
            if 0.0 <= vx < VW and 0.0 <= vy < VH:
                v = int(_temperature(vx, vy) + 0.5)
            else:
                v = 28000  # 相机视场外的背景
            data[y * TW + x] = max(0, min(65535, v))
    return data


def make_points(markers, translation, rng, bad_index=None, in_bounds_only=True):
    """由角标生成对应点行；默认只保留落在热图画面内的角标。

    in_bounds_only=False 时不做视场过滤（用于模拟点位与图像不匹配的
    无重叠场景：坐标在数值上自洽，但把热图映射到了可见光画面之外）。
    """
    m = (_TRUE_M[0], _TRUE_M[1], translation[0],
         _TRUE_M[3], _TRUE_M[4], translation[1])
    m_inv = geom.invert_transform(m)
    rows = []
    for k, (vx, vy) in enumerate(markers):
        tx, ty = geom.apply_transform(m_inv, vx, vy)
        if in_bounds_only and not (0.0 <= tx < TW and 0.0 <= ty < TH):
            continue  # 该角标只在可见光相机视场内
        tx += rng.gauss(0.0, 0.4)  # 模拟人工选点误差
        ty += rng.gauss(0.0, 0.4)
        if bad_index is not None and len(rows) == bad_index:
            tx += 35.0  # 故意写错一个点
        rows.append(['M%02d' % (k + 1), '%.2f' % vx, '%.2f' % vy,
                     '%.2f' % tx, '%.2f' % ty, 'fit'])
    return rows


def write_csv(path, rows):
    with open(path, 'w', newline='', encoding='utf-8') as f:
        w = csv.writer(f)
        w.writerow(['name', 'vis_x', 'vis_y', 'th_x', 'th_y', 'use'])
        w.writerows(rows)


def _run_cli(argv):
    """运行 CLI，返回 (退出码, 全部输出文本)。"""
    buf_out = io.StringIO()
    buf_err = io.StringIO()
    with redirect_stdout(buf_out), redirect_stderr(buf_err):
        rc = cli.main(argv)
    return rc, buf_out.getvalue() + buf_err.getvalue()


def run(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    checks = []

    def record(name, ok, detail=''):
        checks.append((name, ok, detail))
        print('%s  %s%s' % ('PASS' if ok else 'FAIL', name,
                            (' —— ' + detail) if detail else ''))

    # ---- 生成样例 ----
    vis_rgb, markers = build_visible()
    thermal = build_thermal()
    vis_path = os.path.join(out_dir, 'visible.png')
    th_path = os.path.join(out_dir, 'thermal16.png')
    pngio.write_rgb8(vis_path, VW, VH, vis_rgb)
    pngio.write_gray16(th_path, TW, TH, thermal)

    rng = random.Random(20240607)
    rows = make_points(markers, (_TRUE_M[2], _TRUE_M[5]), rng)
    if len(rows) < 12:
        print('FAIL  样例生成：落在热图视场内的角标不足 12 个（%d 个）' % len(rows))
        return 1
    # 交错分配，让拟合点铺满整个画面，检查点落在拟合点之间
    fit_rows = rows[::2]
    check_rows = [r[:] for r in rows[1::2]]
    for r in check_rows:
        r[5] = 'check'
    clean_rows = fit_rows + check_rows

    rng = random.Random(20240607)
    bad_rows = make_points(markers, (_TRUE_M[2], _TRUE_M[5]), rng, bad_index=2)
    bad_name = bad_rows[2][0]
    bad_rows = bad_rows[::2] + [r[:5] + ['check'] for r in bad_rows[1::2]]

    rng = random.Random(20240607)
    noov_rows = make_points(markers, _NOOVERLAP_T, rng, in_bounds_only=False)
    noov_rows = noov_rows[::2] + [r[:5] + ['check'] for r in noov_rows[1::2]]

    clean_csv = os.path.join(out_dir, 'points_clean.csv')
    bad_csv = os.path.join(out_dir, 'points_badpoint.csv')
    noov_csv = os.path.join(out_dir, 'points_nooverlap.csv')
    write_csv(clean_csv, clean_rows)
    write_csv(bad_csv, bad_rows)
    write_csv(noov_csv, noov_rows)
    print('样例已生成：%s（visible.png / thermal16.png / points_*.csv）' % out_dir)

    # ---- 用例 1：正常点位 ----
    case1 = os.path.join(out_dir, 'case_clean')
    rc, text = _run_cli(['register', '--visible', vis_path, '--thermal', th_path,
                         '--points', clean_csv, '--out-dir', case1])
    ok = rc == 0
    record('clean: register 正常完成', ok, '退出码 %d' % rc)
    if ok:
        pts = geom.load_points(clean_csv)
        fit_pts = [p for p in pts if p.use == 'fit']
        chk_pts = [p for p in pts if p.use == 'check']
        m = geom.fit_transform(fit_pts, 'affine')
        chk_rmse = geom.rmse(geom.compute_residuals(m, chk_pts))
        record('clean: 检查点 RMSE < 2.0 px（未参与拟合的 %d 个点）'
               % len(chk_pts), chk_rmse < 2.0, 'RMSE=%.2f px' % chk_rmse)
        _mw, _mh, _bd, _ct, mask_raw = pngio.read_png(
            os.path.join(case1, 'mask.png'))
        valid = sum(1 for v in mask_raw if v >= 128)
        cover = valid / float(VW * VH)
        record('clean: 有效覆盖 > 30%%', cover > 0.3, '覆盖 %.1f%%' % (cover * 100))
        # 用例 1b：preview 只改显示范围，不动对齐数据
        aligned_path = os.path.join(case1, 'aligned_u16.png')
        with open(aligned_path, 'rb') as f:
            before = f.read()
        prev_out = os.path.join(case1, 'overlay_narrow.png')
        rc2, _t = _run_cli(['preview', '--visible', vis_path,
                            '--aligned', aligned_path,
                            '--mask', os.path.join(case1, 'mask.png'),
                            '--tmin', '30000', '--tmax', '30600',
                            '--out', prev_out])
        with open(aligned_path, 'rb') as f:
            after = f.read()
        record('preview: 调整显示范围后对齐 16 位数据不变',
               rc2 == 0 and before == after and os.path.exists(prev_out),
               'preview 退出码 %d，数据%s' % (rc2, '未变' if before == after else '被改动！'))

    # ---- 用例 2：一个坏控制点 ----
    case2 = os.path.join(out_dir, 'case_badpoint')
    rc, text = _run_cli(['register', '--visible', vis_path, '--thermal', th_path,
                         '--points', bad_csv, '--out-dir', case2])
    record('badpoint: 拒绝出图（退出码 2）', rc == 2, '退出码 %d' % rc)
    record('badpoint: 报告点名误点 %s' % bad_name,
           bad_name in text and '误点' in text,
           '输出中%s找到该点诊断' % ('' if bad_name in text else '未'))
    record('badpoint: 未写出错位结果',
           not os.path.exists(os.path.join(case2, 'aligned_u16.png')))

    # ---- 用例 3：无重叠 ----
    case3 = os.path.join(out_dir, 'case_nooverlap')
    rc, text = _run_cli(['register', '--visible', vis_path, '--thermal', th_path,
                         '--points', noov_csv, '--out-dir', case3])
    record('nooverlap: 拒绝出图（退出码 2）', rc == 2, '退出码 %d' % rc)
    record('nooverlap: 报告“没有重叠”', '重叠' in text and '未写出任何结果' in text)
    record('nooverlap: 未写出错位结果',
           not os.path.exists(os.path.join(case3, 'aligned_u16.png')))

    failed = [c for c in checks if not c[1]]
    print('')
    print('自检完成：%d 项通过，%d 项失败' % (len(checks) - len(failed), len(failed)))
    return 1 if failed else 0
