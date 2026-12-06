"""Wire the pieces together: read, map, estimate, clean, report."""

from __future__ import annotations

import json
from pathlib import Path

from . import clean, geometry, masks, pngio


class PipelineError(ValueError):
    """Raised for problems that should be shown to the operator verbatim."""


def parse_controls(data):
    """Accept ``[...]``, ``{"points": [...]}``, dicts or 4-number lists."""
    if isinstance(data, dict):
        data = data.get("points")
    if not isinstance(data, list):
        raise PipelineError("控制点文件必须包含一个点列表")
    points = []
    for index, item in enumerate(data):
        if isinstance(item, dict):
            front = item.get("front")
            back = item.get("back")
        elif isinstance(item, (list, tuple)) and len(item) == 4:
            front = item[0:2]
            back = item[2:4]
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            front, back = item
        else:
            raise PipelineError("第 %d 个控制点格式不正确" % (index + 1))
        try:
            points.append(
                (float(front[0]), float(front[1]), float(back[0]), float(back[1]))
            )
        except (TypeError, IndexError, ValueError) as exc:
            raise PipelineError(
                "第 %d 个控制点必须是数值坐标对" % (index + 1)
            ) from exc
    return points


def load_json(path, label):
    path = Path(path)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise PipelineError("无法读取%s %s: %s" % (label, path, exc)) from exc
    except json.JSONDecodeError as exc:
        raise PipelineError("%s %s 不是合法 JSON: %s" % (label, path, exc)) from exc


def _bbox(mask, width, height):
    xs = []
    ys = []
    for y in range(height):
        row = y * width
        for x in range(width):
            if mask[row + x]:
                xs.append(x)
                ys.append(y)
    if not xs:
        return None
    return [min(xs), min(ys), max(xs) + 1, max(ys) + 1]


def _decode_flip(name):
    name = name.lower()
    if name not in geometry.FLIPS:
        raise PipelineError(
            "翻页方向必须是 %s 之一" % ", ".join(geometry.FLIPS)
        )
    return name


def _region_caps(config, width, height, max_value):
    """Build ``[(mask, cap_in_native_levels)]`` from the caps JSON."""
    if not config:
        return [], []
    if not isinstance(config, dict):
        raise PipelineError("caps 必须是对象")
    entries = config.get("regions", [])
    if not isinstance(entries, list):
        raise PipelineError("caps.regions 必须是列表")
    built = []
    described = []
    for index, entry in enumerate(entries):
        if not isinstance(entry, dict) or "region" not in entry:
            raise PipelineError("caps.regions[%d] 需要 region 与 max_delta" % index)
        limit = entry.get("max_delta")
        if not isinstance(limit, (int, float)) or limit < 0:
            raise PipelineError(
                "caps.regions[%d].max_delta 必须是非负数" % index
            )
        region = masks.build_mask(
            width, height,
            [masks.parse_region(entry["region"],
                                "caps.regions[%d].region" % index)],
        )
        built.append((region, float(limit) * max_value / 255.0))
        described.append(
            {"region": entry["region"], "max_delta": limit,
             "pixels": sum(region)}
        )
    default = config.get("default_max_delta")
    if default is not None:
        if not isinstance(default, (int, float)) or default < 0:
            raise PipelineError("caps.default_max_delta 必须是非负数")
        built.append((None, float(default) * max_value / 255.0))
        described.append({"region": "全页", "max_delta": default,
                          "pixels": width * height})
    return built, described


def run(front_path, back_path, flip, controls_path, annotations_path,
        out_dir, strength=1.0, dark_ink_margin=0.55,
        uncertain_margin=0.035):
    front = pngio.read_png(front_path)
    back = pngio.read_png(back_path)
    flip = _decode_flip(flip)

    controls = parse_controls(load_json(controls_path, "控制点文件"))
    matrix, residuals, method = geometry.fit_affine(
        controls, flip, back.width, back.height
    )
    annotation_data = load_json(annotations_path, "标注文件")
    if not isinstance(annotation_data, dict):
        raise PipelineError("标注文件顶层必须是对象")
    front_ann = masks.parse_annotations(annotation_data.get("front"), "front")
    back_ann = masks.parse_annotations(annotation_data.get("back"), "back")

    front_paper = front_ann.mask("paper", front.width, front.height)
    front_calibrate = front_ann.mask("calibrate", front.width, front.height)
    front_protect = front_ann.mask("protect", front.width, front.height)
    if not front_ann.paper:
        raise PipelineError("请在正面标注至少一块纸底 (front.paper)")
    if not front_ann.calibrate:
        raise PipelineError(
            "请在正面标注至少一块仅透字的校准区 (front.calibrate)"
        )

    front_ink = front.pixels
    levels = clean.estimate_levels(front_ink, front_paper, front_calibrate)

    if back_ann.paper:
        back_paper_mask = back_ann.mask("paper", back.width, back.height)
        back_paper = clean.back_paper_level(back, back_paper_mask)
        back_paper_source = "back.paper"
    else:
        back_paper = clean._percentile(back.pixels, 0.75)
        back_paper_source = "back 图像 75% 分位（未标注 back.paper）"

    table = geometry.map_front_to_back(
        front.width, front.height, back.width, back.height, flip, matrix
    )
    overlap_count = sum(1 for coords in table if coords is not None)

    gain_info = clean.fit_gain(
        front_ink, back, levels["paper_level"], front_calibrate, table,
        back_paper
    )

    cap_masks, cap_descriptions = _region_caps(
        annotation_data.get("caps"), front.width, front.height, front.max_value
    )
    cleaned, status, uncertain, applied = clean.clean_page(
        front, back, table, gain_info["gain"], levels["paper_level"],
        back_paper, front_protect, cap_masks, strength=strength,
        dark_ink_margin=dark_ink_margin, uncertain_margin=uncertain_margin
    )

    compare = clean.calibrate_compare(
        front, cleaned, front_calibrate, front_paper
    )

    # Per calibration region before/after, so each marked patch can be checked.
    region_compare = []
    for index, region in enumerate(front_ann.calibrate):
        region_mask = masks.build_mask(front.width, front.height, [region])
        entry = clean.calibrate_compare(front, cleaned, region_mask, front_paper)
        entry["region"] = (
            list(region[1]) if region[0] == "rect"
            else [list(point) for point in region[1]]
        )
        region_compare.append(entry)

    counts = {
        "cleaned": sum(1 for s in status if s == clean.STATUS_CLEANED),
        "held": sum(1 for s in status if s == clean.STATUS_HELD),
        "uncovered": sum(1 for s in status if s == clean.STATUS_UNCOVERED),
        "uncertain": sum(uncertain),
        "unchanged": sum(1 for s in status if s == clean.STATUS_UNCHANGED),
    }

    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    max_value = front.max_value
    cleaned_image = pngio.PNGImage(
        front.width, front.height, front.bit_depth, cleaned
    )
    cleaned_path = pngio.write_png(out / "cleaned.png", cleaned_image)

    overlap = bytearray(1 if c is not None else 0 for c in table)
    overlap_path = pngio.write_png(
        out / "overlap.png",
        pngio.PNGImage(front.width, front.height, front.bit_depth,
                       [max_value if v else 0 for v in overlap]),
    )

    changes_path = pngio.write_png(
        out / "changes.png",
        pngio.PNGImage(front.width, front.height, front.bit_depth, applied),
    )

    uncertain_path = pngio.write_png(
        out / "uncertain.png",
        pngio.PNGImage(front.width, front.height, front.bit_depth,
                       [max_value if v else 0 for v in uncertain]),
    )

    control_rows = []
    for fx, fy, bx, by in controls:
        qx, qy = geometry.flip_point(bx, by, back.width, back.height, flip)
        mx, my = geometry.apply_matrix(matrix, qx, qy)
        control_rows.append({
            "front": [fx, fy],
            "back_raw": [bx, by],
            "back_after_flip": [qx, qy],
            "mapped_front": [mx, my],
            "residual": ((mx - fx) ** 2 + (my - fy) ** 2) ** 0.5,
        })

    warnings = []
    shape = geometry.describe_matrix(matrix)
    # Residual rotation far from identity means the control points contradict
    # the stated flip.  A reflection in the fit is reported separately because
    # describe_matrix's rotation is measured only from the x axis.
    det = matrix[0][0] * matrix[1][1] - matrix[0][1] * matrix[1][0]
    if det < 0:
        flip_hint = "拟合含镜像分量；翻页方向可能不对"
    elif abs(shape["rotation_deg"]) > 1.0:
        flip_hint = "残余旋转 %.2f°，翻页方向可能不对" % shape["rotation_deg"]
    else:
        flip_hint = None
    if flip_hint:
        warnings.append(flip_hint + "；请核对 --flip 与控制点")
    if not (0.98 <= shape["scale_x"] <= 1.02) or not (
        0.98 <= shape["scale_y"] <= 1.02
    ):
        warnings.append(
            "残余缩放 %.3f / %.3f 偏离 1 较多；两页可能尺寸不同或镜头畸变"
            % (shape["scale_x"], shape["scale_y"])
        )
    if max(residuals) > 2.0:
        warnings.append(
            "控制点最大偏差 %.2f 像素，偏大；透视或纸面形变未建模，"
            "清理结果请逐区核对" % max(residuals)
        )
    if gain_info["r2"] < 0.7:
        warnings.append(
            "透字强度拟合 R²=%.2f 偏低；校准区可能混入了正面墨迹或纸面纹理"
            % gain_info["r2"]
        )

    report = {
        "schema": "showthrough-report/v1",
        "inputs": {
            "front": str(front_path),
            "back": str(back_path),
            "front_size": [front.width, front.height],
            "back_size": [back.width, back.height],
            "bit_depth": front.bit_depth,
        },
        "flip": flip,
        "fit": {
            "method": method,
            "transform": [list(row) for row in matrix],
            "inverse": [list(row) for row in geometry.invert_matrix(matrix)],
            "residual_transform": geometry.describe_matrix(matrix),
            "control_points": control_rows,
            "max_residual": max(residuals),
            "mean_residual": sum(residuals) / len(residuals),
        },
        "overlap": {
            "pixels": overlap_count,
            "fraction": overlap_count / (front.width * front.height),
            "bbox": _bbox(overlap, front.width, front.height),
        },
        "levels": {
            "paper_level": levels["paper_level"],
            "show_level": levels["show_level"],
            "contrast": levels["contrast"],
            "back_paper_level": back_paper,
            "back_paper_source": back_paper_source,
            "paper_samples": levels["paper_stats"]["count"],
            "calibrate_samples": levels["calibrate_stats"]["count"],
        },
        "gain": gain_info,
        "strength": strength,
        "thresholds": {
            "dark_ink": dark_ink_margin * max_value,
            "uncertain_floor": levels["paper_level"]
            - uncertain_margin * max_value,
        },
        "caps": cap_descriptions,
        "caps_note": "max_delta 以 8 位灰阶为单位；16 位输入时按比例换算",
        "counts": counts,
        "calibrate_compare": compare,
        "calibrate_regions": region_compare,
        "outputs": {
            "cleaned": str(cleaned_path),
            "overlap": str(overlap_path),
            "changes": str(changes_path),
            "uncertain": str(uncertain_path),
        },
        "warnings": warnings,
        "coordinate_note": (
            "所有输出与正面输入同尺寸同位深；输出坐标即正面输入坐标。"
            "changes.png 的灰度值为该像素实际提亮的原始灰阶数，"
            "uncertain.png / overlap.png 为二值标记 (max=是)。"
        ),
    }
    report["outputs"]["report"] = str(out / "report.json")
    (out / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return report


def print_summary(report, stream):
    print("翻页方向: %s    拟合方式: %s" % (
        report["flip"], report["fit"]["method"]), file=stream)
    print("控制点残差: 最大 %.2fpx, 平均 %.2fpx" % (
        report["fit"]["max_residual"], report["fit"]["mean_residual"]),
        file=stream)
    print("背页可覆盖: %.1f%% (%d 像素)" % (
        report["overlap"]["fraction"] * 100, report["overlap"]["pixels"]),
        file=stream)
    print("纸底 %.1f / 透字 %.1f / 背纸底 %.1f / 增益 %.3f (R²=%.3f)" % (
        report["levels"]["paper_level"], report["levels"]["show_level"],
        report["levels"]["back_paper_level"], report["gain"]["gain"],
        report["gain"]["r2"]), file=stream)
    print("校准区前后: 均值 %.1f -> %.1f" % (
        report["calibrate_compare"]["calibrate_before"]["mean"],
        report["calibrate_compare"]["calibrate_after"]["mean"]),
        file=stream)
    print("像素: 清理 %d, 保留 %d, 越界 %d, 存疑 %d" % (
        report["counts"]["cleaned"], report["counts"]["held"],
        report["counts"]["uncovered"], report["counts"]["uncertain"]),
        file=stream)
    print("输出目录: %s" % report["outputs"]["cleaned"], file=stream)
