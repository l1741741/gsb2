#!/usr/bin/env python3
"""红外 16 位热图 + 可见光图：对应点配准与叠图工具（仅依赖标准库）。

用法概览：
  python3 thermal_align.py register --visible 可见光.png --thermal 热图16位.png \
      --points 对应点.csv --out-dir 输出目录
  python3 thermal_align.py preview --visible 可见光.png \
      --aligned 输出目录/aligned_u16.png --mask 输出目录/mask.png \
      --tmin 29600 --tmax 31000 --out 新叠图.png
  python3 thermal_align.py selftest [--out-dir demo_out]

对应点 CSV 表头：name,vis_x,vis_y,th_x,th_y,use
  vis_x/vis_y  可见光图上的像素坐标；th_x/th_y  16 位热图上的像素坐标。
  坐标原点都在各自图像左上角，x 向右、y 向下，允许小数。
  use 列：fit=参与拟合（默认），check=不参与拟合、只用来检查偏差。
"""
import argparse
import os
import sys

import geom
import imageops
import pngio

EXIT_OK = 0
EXIT_DATA = 2  # 点位 / 数据问题，未产出结果


# ---------------------------------------------------------------- register

def _fmt_matrix(m):
    a, b, c, d, e, f = m
    return ('  [ %+.6f  %+.6f  %+.3f ]\n'
            '  [ %+.6f  %+.6f  %+.3f ]' % (a, b, c, d, e, f))


def _residual_table(title, residuals):
    lines = [title]
    lines.append('  %-10s %12s %12s %14s' % ('点名', '热图坐标', '可见光坐标', '残差(px)'))
    for p, dx, dy, dist in residuals:
        lines.append('  %-10s (%7.1f,%7.1f) (%7.1f,%7.1f) %8.2f'
                     % (p.name, p.tx, p.ty, p.vx, p.vy, dist))
    lines.append('  RMSE = %.2f px，最大 = %.2f px'
                 % (geom.rmse(residuals), max(r[3] for r in residuals)))
    return lines


def cmd_register(args):
    report = []
    problems = []   # 致命问题：不产出结果
    warnings = []

    # 1. 读取对应点
    try:
        points = geom.load_points(args.points)
    except geom.FitError as exc:
        print('错误：%s' % exc, file=sys.stderr)
        return EXIT_DATA
    dropped = set(args.drop or [])
    unknown = dropped - {p.name for p in points}
    if unknown:
        print('错误：--drop 指定的点不存在：%s' % ', '.join(sorted(unknown)),
              file=sys.stderr)
        return EXIT_DATA
    fit_pts = [p for p in points if p.use == 'fit' and p.name not in dropped]
    check_pts = [p for p in points if p.use == 'check' and p.name not in dropped]
    if dropped:
        warnings.append('已按 --drop 排除点：%s' % ', '.join(sorted(dropped)))
    report.append('对应点：共 %d 个（拟合 %d，检查 %d）'
                  % (len(points), len(fit_pts), len(check_pts)))

    # 2. 模型与点位几何检查
    model = args.model
    if model == 'auto':
        model = 'affine' if len(fit_pts) >= 3 else 'similarity'
    report.append('变换模型：%s（热图 -> 可见光图）'
                  % ('仿射（旋转+比例+轻微倾斜）' if model == 'affine'
                     else '相似（旋转+等比缩放）'))
    try:
        warnings += geom.check_point_geometry(fit_pts, model)
    except geom.FitError as exc:
        print('错误：%s' % exc, file=sys.stderr)
        return EXIT_DATA

    # 3. 拟合 + 残差诊断
    try:
        m = geom.fit_transform(fit_pts, model)
    except geom.FitError as exc:
        print('错误：%s' % exc, file=sys.stderr)
        return EXIT_DATA
    report.append('拟合矩阵（热图 -> 可见光）：\n' + _fmt_matrix(m))
    fit_res = geom.compute_residuals(m, fit_pts)
    report += _residual_table('拟合点残差（可见光图像素）：', fit_res)
    worst = max(fit_res, key=lambda r: r[3])
    if worst[3] > args.tol:
        min_needed = 3 if model == 'affine' else 2
        diagnosed = False
        if len(fit_pts) - 1 >= min_needed:
            rest = [p for p in fit_pts if p is not worst[0]]
            m2 = geom.fit_transform(rest, model)
            res2 = geom.compute_residuals(m2, rest)
            if max(r[3] for r in res2) <= args.tol:
                problems.append(
                    '控制点 "%s" 疑似误点：残差 %.1f px 超过容差 %.1f px，'
                    '剔除后其余点最大残差仅 %.2f px。请核对该点坐标；'
                    '确认无误可用 --force 强制继续，或在 CSV 中把该行 use 改为 '
                    'check / 用 --drop %s 排除后重跑'
                    % (worst[0].name, worst[3], args.tol,
                       max(r[3] for r in res2), worst[0].name))
                diagnosed = True
        if not diagnosed:
            problems.append(
                '拟合残差过大：点 "%s" 残差 %.1f px 超过容差 %.1f px，'
                '且剔除单个点无法修复——可能存在多个误点、两侧坐标填反、'
                '或对应关系本身错误。请核对对应点表；确认无误可用 --force 强制继续'
                % (worst[0].name, worst[3], args.tol))

    # 4. 检查点（未参与拟合）偏差
    if check_pts:
        check_res = geom.compute_residuals(m, check_pts)
        report += _residual_table('检查点残差（未参与拟合）：', check_res)
        if max(r[3] for r in check_res) > args.tol:
            warnings.append(
                '检查点最大偏差 %.1f px 超过容差 %.1f px：'
                '拟合在控制点之外可能不可靠，建议增加/修正对应点'
                % (max(r[3] for r in check_res), args.tol))
    else:
        warnings.append('没有 use=check 的检查点，无法独立验证拟合偏差；'
                        '建议留几个点不参与拟合')

    if problems and not args.force:
        for line in report:
            print(line)
        print('')
        for line in warnings:
            print('警告：%s' % line)
        for line in problems:
            print('错误：%s' % line, file=sys.stderr)
        print('未写出任何结果。', file=sys.stderr)
        return EXIT_DATA
    if problems:
        warnings += ['已用 --force 忽略：' + p for p in problems]

    # 5. 读图并重采样
    try:
        vw, vh, vis_rgb = pngio.load_visible_rgb(args.visible)
        tw, th, thermal, warn = pngio.load_thermal_u16(args.thermal)
    except (pngio.PngError, OSError) as exc:
        print('错误：%s' % exc, file=sys.stderr)
        return EXIT_DATA
    if warn:
        warnings.append(warn)
    report.append('可见光图：%dx%d；热图：%dx%d（16 位原值）' % (vw, vh, tw, th))

    try:
        m_inv = geom.invert_transform(m)
    except geom.FitError as exc:
        print('错误：%s' % exc, file=sys.stderr)
        return EXIT_DATA
    aligned, mask, valid = imageops.warp_u16(thermal, tw, th, m_inv, vw, vh,
                                             nearest=args.nearest)
    coverage = valid / float(vw * vh)
    report.append('有效覆盖：%d / %d 像素（%.1f%%）' % (valid, vw * vh, coverage * 100))
    if valid == 0:
        for line in report:
            print(line)
        print('错误：配准后热图与可见光图没有任何重叠。可能两台相机视场不重合、'
              '对应点不属于同一物件，或 vis/th 两列坐标填反。未写出任何结果。',
              file=sys.stderr)
        return EXIT_DATA
    if coverage < 0.05:
        warnings.append('有效覆盖不足 5%%，请确认两台相机视场确实只有很小重叠')

    # 6. 写结果
    os.makedirs(args.out_dir, exist_ok=True)
    aligned_path = os.path.join(args.out_dir, 'aligned_u16.png')
    mask_path = os.path.join(args.out_dir, 'mask.png')
    overlay_path = os.path.join(args.out_dir, 'overlay.png')
    report_path = os.path.join(args.out_dir, 'report.txt')
    pngio.write_gray16(aligned_path, vw, vh, aligned)
    pngio.write_gray8(mask_path, vw, vh, mask)

    rng = imageops.auto_range(aligned, mask)
    tmin = args.tmin if args.tmin is not None else (rng[0] if rng else 0.0)
    tmax = args.tmax if args.tmax is not None else (rng[1] if rng else 1.0)
    overlay = imageops.make_overlay(vis_rgb, aligned, mask, vw * vh,
                                    tmin, tmax, args.alpha)
    for p, _dx, _dy, _dist in fit_res:
        imageops.draw_cross(overlay, vw, vh, p.vx, p.vy, (0, 220, 0))
    if check_pts:
        for p, _dx, _dy, _dist in geom.compute_residuals(m, check_pts):
            imageops.draw_cross(overlay, vw, vh, p.vx, p.vy, (0, 200, 255))
    pngio.write_rgb8(overlay_path, vw, vh, overlay)

    report.append('显示范围（仅影响叠图预览，不影响对齐数据）：'
                  'tmin=%.1f tmax=%.1f alpha=%.2f' % (tmin, tmax, args.alpha))
    report.append('输出文件：')
    report.append('  %s  对齐后的 16 位热图（原始热值，掩模外填 0 占位）'
                  % aligned_path)
    report.append('  %s  有效覆盖掩模（255=有效，0=范围外）' % mask_path)
    report.append('  %s  彩色叠图（绿十字=拟合点，青十字=检查点）' % overlay_path)
    for line in warnings:
        report.append('警告：%s' % line)
    for line in report:
        print(line)
    with open(report_path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(report) + '\n')
    print('报告已保存：%s' % report_path)
    return EXIT_OK


# ----------------------------------------------------------------- preview

def cmd_preview(args):
    """只按新的显示范围重新生成叠图；对齐的 16 位数据只读、绝不改写。"""
    try:
        vw, vh, vis_rgb = pngio.load_visible_rgb(args.visible)
        aw, ah, aligned, warn = pngio.load_thermal_u16(args.aligned)
        mask = pngio.load_mask(args.mask, aw, ah)
    except (pngio.PngError, OSError) as exc:
        print('错误：%s' % exc, file=sys.stderr)
        return EXIT_DATA
    if warn:
        print('警告：%s' % warn)
    if (aw, ah) != (vw, vh):
        print('错误：对齐图尺寸 %dx%d 与可见光图 %dx%d 不一致'
              % (aw, ah, vw, vh), file=sys.stderr)
        return EXIT_DATA
    rng = imageops.auto_range(aligned, mask)
    tmin = args.tmin if args.tmin is not None else (rng[0] if rng else 0.0)
    tmax = args.tmax if args.tmax is not None else (rng[1] if rng else 1.0)
    overlay = imageops.make_overlay(vis_rgb, aligned, mask, vw * vh,
                                    tmin, tmax, args.alpha)
    pngio.write_rgb8(args.out, vw, vh, overlay)
    print('已按显示范围 [%.1f, %.1f]、alpha=%.2f 生成叠图：%s'
          % (tmin, tmax, args.alpha, args.out))
    print('（对齐的 16 位数据未被修改）')
    return EXIT_OK


# ---------------------------------------------------------------- selftest

def cmd_selftest(args):
    import selftest as st
    return st.run(args.out_dir)


# -------------------------------------------------------------------- main

def build_parser():
    parser = argparse.ArgumentParser(
        prog='thermal_align.py',
        description='红外 16 位热图与可见光图的对应点配准、叠图工具（纯标准库）')
    sub = parser.add_subparsers(dest='command', required=True)

    p = sub.add_parser('register', help='拟合变换并输出对齐图、掩模和叠图')
    p.add_argument('--visible', required=True, help='可见光 PNG（8/16 位灰度或彩色）')
    p.add_argument('--thermal', required=True, help='16 位灰度热图 PNG')
    p.add_argument('--points', required=True, help='对应点 CSV')
    p.add_argument('--out-dir', required=True, help='输出目录')
    p.add_argument('--model', choices=('auto', 'affine', 'similarity'),
                   default='auto',
                   help='变换模型：auto（默认，>=3 点用仿射）、affine、similarity')
    p.add_argument('--tol', type=float, default=3.0,
                   help='拟合残差容差（可见光图像素，默认 3.0），超过即报错')
    p.add_argument('--force', action='store_true',
                   help='残差超差也强制输出（仍会打印警告）')
    p.add_argument('--drop', action='append', metavar='NAME',
                   help='从拟合中排除指定点名的点，可重复')
    p.add_argument('--nearest', action='store_true',
                   help='最近邻重采样（严格保留原始采样值；默认双线性）')
    p.add_argument('--tmin', type=float, default=None, help='叠图显示下限（默认自动）')
    p.add_argument('--tmax', type=float, default=None, help='叠图显示上限（默认自动）')
    p.add_argument('--alpha', type=float, default=0.5, help='叠图热层不透明度')
    p.set_defaults(func=cmd_register)

    p = sub.add_parser('preview', help='只调整显示范围重新出叠图，不改对齐数据')
    p.add_argument('--visible', required=True, help='可见光 PNG')
    p.add_argument('--aligned', required=True, help='register 输出的 aligned_u16.png')
    p.add_argument('--mask', required=True, help='register 输出的 mask.png')
    p.add_argument('--out', required=True, help='新叠图输出路径')
    p.add_argument('--tmin', type=float, default=None, help='显示下限（默认自动）')
    p.add_argument('--tmax', type=float, default=None, help='显示上限（默认自动）')
    p.add_argument('--alpha', type=float, default=0.5, help='热层不透明度')
    p.set_defaults(func=cmd_preview)

    p = sub.add_parser('selftest', help='生成棋盘/角标样例并运行自检用例')
    p.add_argument('--out-dir', default='thermal_align_demo',
                   help='样例与自检输出目录（默认 thermal_align_demo）')
    p.set_defaults(func=cmd_selftest)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == '__main__':
    sys.exit(main())
