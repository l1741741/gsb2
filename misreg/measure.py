"""测量主流程：读图 -> 分色 -> 找十字 -> 配对 -> 拟合 -> 报告。

坐标约定：报告中所有坐标与偏移一律换算回原图像素；
物理尺寸由 --dpi 换算（mm = px * 25.4 / dpi）。
"""
import json
import math
import os

from . import colorsep, fit, imutil, marks, pngio, render


def auto_downscale(w, h):
    f = 1
    while max(w, h) / f > 1200:
        f += 1
    return f


def measure(ref_path, sample_path, out_dir, dpi=300.0, downscale=None,
            search_radius=30.0, color_tol=colorsep.DEFAULT_TOL,
            colors=None, mag=20.0, crop_half=20):
    """执行测量，返回报告 dict，并在 out_dir 下写出报告与图像。"""
    colors = dict(colors or colorsep.DEFAULT_COLORS)
    os.makedirs(out_dir, exist_ok=True)

    rw, rh, ref_rows = pngio.read_png(ref_path)
    sw, sh, smp_rows = pngio.read_png(sample_path)
    f = downscale or auto_downscale(max(rw, sw), max(rh, sh))
    ref_ds, rdw, rdh = imutil.box_downscale(ref_rows, rw, rh, f)
    smp_ds, sdw, sdh = imutil.box_downscale(smp_rows, sw, sh, f)

    ref_masks = colorsep.classify(ref_ds, rdw, rdh, colors, color_tol)
    smp_masks = colorsep.classify(smp_ds, sdw, sdh, colors, color_tol)

    radius_ds = search_radius / f
    mm_per_px = 25.4 / dpi

    # 每色配对（坐标换算回原图像素）
    per_color = {}
    all_pairs, all_ids = [], []
    for name in colors:
        ref_crosses = marks.find_crosses(ref_masks[name], rdw, rdh)
        smp_crosses = marks.find_crosses(smp_masks[name], sdw, sdh)
        pairs, missing = marks.match_marks(ref_crosses, smp_crosses, radius_ds)
        xy_pairs = []
        mark_rows = []
        for k, (ri, sx, sy) in enumerate(pairs):
            rm = ref_crosses[ri]
            entry = (rm["cx"] * f, rm["cy"] * f, sx * f, sy * f)
            xy_pairs.append(entry)
            mark_rows.append({"id": f"{name}#{ri}", "pair": entry})
        per_color[name] = {
            "n_ref_marks": len(ref_crosses),
            "missing": [f"{name}#{i}" for i in missing],
            "pairs": xy_pairs,
            "mark_rows": mark_rows,
        }
        for row in mark_rows:
            all_pairs.append(row["pair"])
            all_ids.append(row["id"])

    # 公共变换：全部颜色的配对一起做稳健拟合。
    # 单色整体套偏会在公共拟合中被 MAD 阈值识别为异常并剔除，
    # 因此公共结果只反映拍照/纸张的整体移动。
    common = fit.robust_fit(all_pairs)
    if common is None:
        raise RuntimeError("两张图都没有找到可配对的定位点，无法测量")
    common_outliers = [all_ids[i] for i in common["outliers"]]
    cth, ctx, cty = common["theta_deg"] or 0.0, common["tx"], common["ty"]
    # 旋转是绕坐标原点拟合的，换算成图心处的等效平移更直观
    ccx, ccy = rw / 2.0, rh / 2.0
    scx, scy = fit.apply_transform(cth, ctx, cty, ccx, ccy)
    shift_cx, shift_cy = scx - ccx, scy - ccy

    # 各色：自身稳健拟合 + 扣除公共变换后的相对偏差
    colors_result = {}
    for name, info in per_color.items():
        pairs = info["pairs"]
        cfit = fit.robust_fit(pairs)
        mark_details = []
        outlier_ids = []
        if cfit is not None:
            outlier_set = set(cfit["outliers"])
            res = fit.residuals(pairs, cth, ctx, cty)
            for k, row in enumerate(info["mark_rows"]):
                xr, yr, xs, ys = row["pair"]
                ex, ey = fit.apply_transform(cth, ctx, cty, xr, yr)
                status = "outlier" if k in outlier_set else "ok"
                if status == "outlier":
                    outlier_ids.append(row["id"])
                mark_details.append({
                    "id": row["id"],
                    "ref": [round(xr, 2), round(yr, 2)],
                    "expected": [round(ex, 2), round(ey, 2)],
                    "measured": [round(xs, 2), round(ys, 2)],
                    "residual_px": [round(res[k][0], 3), round(res[k][1], 3)],
                    "status": status,
                })
            inl = cfit["inliers"]
            rel_dx = sum(res[k][0] for k in inl) / len(inl)
            rel_dy = sum(res[k][1] for k in inl) / len(inl)
            dtheta = None
            if cfit["rotation_reliable"] and common["rotation_reliable"]:
                dtheta = cfit["theta_deg"] - common["theta_deg"]
            relative = {
                "dx_px": round(rel_dx, 3), "dy_px": round(rel_dy, 3),
                "mag_px": round(math.hypot(rel_dx, rel_dy), 3),
                "dx_mm": round(rel_dx * mm_per_px, 4),
                "dy_mm": round(rel_dy * mm_per_px, 4),
                "mag_mm": round(math.hypot(rel_dx, rel_dy) * mm_per_px, 4),
                "dtheta_deg": (round(dtheta, 4) if dtheta is not None else None),
            }
            color_fit = {
                "theta_deg": cfit["theta_deg"],
                "tx_px": round(cfit["tx"], 3), "ty_px": round(cfit["ty"], 3),
                "rotation_reliable": cfit["rotation_reliable"],
            }
        else:
            relative = None
            color_fit = None
        colors_result[name] = {
            "n_marks": info["n_ref_marks"],
            "n_matched": len(pairs),
            "n_missing": len(info["missing"]),
            "missing": info["missing"],
            "outliers": outlier_ids,
            "fit": color_fit,
            "relative": relative,
            "marks": mark_details,
        }

    report = {
        "ref": os.path.abspath(ref_path),
        "sample": os.path.abspath(sample_path),
        "dpi": dpi,
        "mm_per_px": round(mm_per_px, 6),
        "downscale": f,
        "image_size": {"ref": [rw, rh], "sample": [sw, sh]},
        "common": {
            "theta_deg": (round(cth, 4) if common["rotation_reliable"] else None),
            "tx_px": round(ctx, 3), "ty_px": round(cty, 3),
            "shift_at_center_px": [round(shift_cx, 3), round(shift_cy, 3)],
            "shift_at_center_mm": [round(shift_cx * mm_per_px, 4),
                                   round(shift_cy * mm_per_px, 4)],
            "rotation_reliable": common["rotation_reliable"],
            "n_marks_used": len(common["inliers"]),
            "n_outliers_excluded": len(common_outliers),
            "outliers": common_outliers,
        },
        "colors": colors_result,
    }

    with open(os.path.join(out_dir, "report.json"), "w", encoding="utf-8") as fp:
        json.dump(report, fp, ensure_ascii=False, indent=2)
    with open(os.path.join(out_dir, "report.txt"), "w", encoding="utf-8") as fp:
        fp.write(format_text(report))

    render.render_overlay(smp_ds, sdw, sdh, colors_result, colors, f, mag,
                          os.path.join(out_dir, "overlay.png"))
    render.render_crops(ref_ds, smp_ds, colors_result, colors, f, crop_half,
                        os.path.join(out_dir, "crops"))
    return report


def _fmt_xy(dx, dy, mm_per_px):
    return (f"({dx:+.2f}, {dy:+.2f}) px = "
            f"({dx * mm_per_px:+.3f}, {dy * mm_per_px:+.3f}) mm")


def format_text(rep):
    mm = rep["mm_per_px"]
    c = rep["common"]
    lines = [
        "套色偏移测量报告",
        "=" * 56,
        f"参考图: {rep['ref']}",
        f"抽样图: {rep['sample']}",
        f"DPI: {rep['dpi']:g}  (1 px = {mm:.4f} mm)   降采样倍数: {rep['downscale']}",
        "",
        "公共变换（拍照倾斜/纸张整体移动，已从各色结果中扣除）:",
        f"  图心平移: {_fmt_xy(c['shift_at_center_px'][0], c['shift_at_center_px'][1], mm)}",
    ]
    if c["theta_deg"] is None:
        lines.append("  旋转: 内点不足，未估计")
    else:
        lines.append(f"  旋转: {c['theta_deg']:+.3f}°"
                     + ("" if c["rotation_reliable"] else "（低置信）"))
    lines.append(f"  参与拟合标记 {c['n_marks_used']} 个，剔除异常 {c['n_outliers_excluded']} 个")
    if c["outliers"]:
        lines.append(f"  公共拟合剔除: {', '.join(c['outliers'])}")
    lines += ["", "各色相对偏移（扣除公共变换后，即真正需要关注的套偏）:"]
    for name, r in rep["colors"].items():
        lines.append(f"  [{name}] 标记 {r['n_matched']}/{r['n_marks']}"
                     f"，缺失 {r['n_missing']}，异常 {len(r['outliers'])}")
        if r["relative"] is None:
            lines.append("    无有效配对，未给出结果")
            continue
        rel = r["relative"]
        lines.append(f"    相对偏移: {_fmt_xy(rel['dx_px'], rel['dy_px'], mm)}"
                     f"  |偏移| {rel['mag_px']:.2f} px = {rel['mag_mm']:.3f} mm")
        if rel["dtheta_deg"] is None:
            lines.append("    相对旋转: 标记不足或置信度低，未估计")
        else:
            lines.append(f"    相对旋转: {rel['dtheta_deg']:+.4f}°")
        if r["missing"]:
            lines.append(f"    缺失定位点（未计入）: {', '.join(r['missing'])}")
        if r["outliers"]:
            lines.append(f"    异常定位点（未计入）: {', '.join(r['outliers'])}")
    lines += ["", "逐标记明细（residual = 实测 - 公共变换后的期望位置）:"]
    for name, r in rep["colors"].items():
        for m in r["marks"]:
            lines.append(
                f"  {m['id']:<14} 参考{tuple(m['ref'])} 期望{tuple(m['expected'])} "
                f"实测{tuple(m['measured'])} 残差{tuple(m['residual_px'])} [{m['status']}]")
        for mid in r["missing"]:
            lines.append(f"  {mid:<14} [missing] 未在抽样图中找到")
    lines += ["", "图像输出: overlay.png（套色方向叠图，箭头=偏移方向，已放大显示）",
              "          crops/（逐标记局部裁图：左=参考，右=抽样，红十字=期望位置，绿十字=实测质心）",
              ""]
    return "\n".join(lines)
