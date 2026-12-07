"""导出合成图、覆盖图、逐图使用统计、分歧报告与剖线数值。

覆盖图（coverage.png）为 RGB，颜色语义固定：
- 绿色系：直接采样格，亮度随二维支持数升高（支持 1/2/3/4+ 四档）
- 蓝色：行内线性插值格（仅借水平邻域）
- 青色：列向线性插值格（仅借竖直邻域）
- 黄色：边缘最近邻夹持格
- 灰色：整帧无样本格
- 红色：存疑格（同格直接样本分歧超阈值），覆盖在上述底色之上
同色阶的具体 RGB 值见 COVERAGE_LEGEND，并在 sidecar 文本中重复说明。
"""

from __future__ import annotations

import csv
import json
from typing import List, Sequence, Tuple

from . import geometry
from .synthesis import (
    FILL_DIRECT,
    FILL_EDGE,
    FILL_EMPTY,
    FILL_H_INTERP,
    FILL_LABELS,
    FILL_V_INTERP,
    Accumulator,
    ImageRecord,
)

#: 覆盖图固定图例（fill 类别或 suspect → RGB）
COVERAGE_LEGEND = {
    "direct_support_1": (40, 120, 40),
    "direct_support_2": (60, 170, 60),
    "direct_support_3": (110, 210, 90),
    "direct_support_4_plus": (180, 245, 140),
    FILL_LABELS[FILL_H_INTERP]: (60, 90, 200),
    FILL_LABELS[FILL_V_INTERP]: (40, 180, 190),
    FILL_LABELS[FILL_EDGE]: (210, 180, 60),
    FILL_LABELS[FILL_EMPTY]: (120, 120, 120),
    "suspect": (230, 40, 40),
}

_DIRECT_STEPS = [
    (1, COVERAGE_LEGEND["direct_support_1"]),
    (2, COVERAGE_LEGEND["direct_support_2"]),
    (3, COVERAGE_LEGEND["direct_support_3"]),
]
_DIRECT_MAX = COVERAGE_LEGEND["direct_support_4_plus"]


def _direct_color(n: int) -> Tuple[int, int, int]:
    for bound, color in _DIRECT_STEPS:
        if n <= bound:
            return color
    return _DIRECT_MAX


def render_coverage(acc: Accumulator) -> List[List[Tuple[int, int, int]]]:
    """把累积状态渲染成 RGB 覆盖图。"""
    OH, OW = acc.out_h, acc.out_w
    img = [[(0, 0, 0)] * OW for _ in range(OH)]
    for R in range(OH):
        for C in range(OW):
            flag = acc.fill_flags[R][C]
            if flag == FILL_DIRECT:
                color = _direct_color(acc.support2d[R][C])
            elif flag == FILL_H_INTERP:
                color = COVERAGE_LEGEND[FILL_LABELS[FILL_H_INTERP]]
            elif flag == FILL_V_INTERP:
                color = COVERAGE_LEGEND[FILL_LABELS[FILL_V_INTERP]]
            elif flag == FILL_EDGE:
                color = COVERAGE_LEGEND[FILL_LABELS[FILL_EDGE]]
            else:
                color = COVERAGE_LEGEND[FILL_LABELS[FILL_EMPTY]]
            if (R, C) in acc.suspect_cells:
                color = COVERAGE_LEGEND["suspect"]
            img[R][C] = color
    return img


def write_support_csv(path: str, acc: Accumulator) -> None:
    """逐输出格写出支持数与填充标记。

    列：output_row, output_col, scene_x, scene_y, support_2d,
    support_h_axis, support_v_axis, fill_flag, is_suspect
    """
    with open(path, "w", newline="", encoding="utf-8") as fh:
        writer = csv.writer(fh)
        writer.writerow([
            "output_row", "output_col", "scene_x", "scene_y",
            "support_2d", "support_h_axis", "support_v_axis",
            "fill_flag", "is_suspect",
        ])
        for R in range(acc.out_h):
            for C in range(acc.out_w):
                x, y = geometry.output_center_xy(R, C)
                writer.writerow([
                    R, C, f"{x:.4f}", f"{y:.4f}",
                    acc.support2d[R][C], acc.support_h[R][C],
                    acc.support_v[R][C], FILL_LABELS[acc.fill_flags[R][C]],
                    int((R, C) in acc.suspect_cells),
                ])


def build_usage_stats(
    records: Sequence[ImageRecord],
    acc: Accumulator,
    H: int,
    W: int,
    config: dict,
) -> dict:
    """汇总逐图使用统计与整作业覆盖统计。"""
    OH, OW = acc.out_h, acc.out_w
    total_cells = OH * OW
    direct_cells = sum(acc.fill_flags[R][C] == FILL_DIRECT for R in range(OH) for C in range(OW))
    flag_counts = {label: 0 for label in FILL_LABELS.values()}
    for R in range(OH):
        for C in range(OW):
            flag_counts[FILL_LABELS[acc.fill_flags[R][C]]] += 1

    per_image = []
    for rec in records:
        per_image.append({
            "index": rec.index,
            "name": rec.name,
            "path": rec.path,
            "dx": rec.dx,
            "dy": rec.dy,
            "h_half_phase": rec.h_phase,
            "v_half_phase": rec.v_phase,
            "roi": rec.roi,
            "roi_pixels": rec.roi_pixels,
            "samples_used": rec.samples_used,
            "samples_off_frame": rec.samples_off_frame,
            "weighted_samples": round(rec.weighted_samples, 4),
            "disagreement_hits": rec.disagreement_hits,
        })
    return {
        "input_size": {"height": H, "width": W},
        "output_size": {"height": OH, "width": OW},
        "disagreement_policy": config.get("policy", "downweight"),
        "disagreement_threshold": config.get("threshold"),
        "coverage": {
            "total_output_cells": total_cells,
            "direct_sampled_cells": direct_cells,
            "interpolated_or_clamped_cells": total_cells - direct_cells,
            "direct_fraction": round(direct_cells / total_cells, 6),
            "suspect_cells": len(acc.suspect_cells),
            "fill_flag_counts": flag_counts,
        },
        "per_image": per_image,
    }


def write_stats_json(path: str, stats: dict) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(stats, fh, ensure_ascii=False, indent=2)


def write_disagreement_report(path: str, acc: Accumulator, stats: dict) -> None:
    """人类可读分歧报告：出现在哪几张图的哪一处、各自取值。"""
    lines = [
        "# 直接样本分歧报告",
        f"# 阈值: {stats['disagreement_threshold']} 灰度级 | "
        f"策略: {stats['disagreement_policy']} | "
        f"存疑输出格数: {len(acc.suspect_cells)} | 分歧事件数: {len(acc.disagreements)}",
        "# 坐标为输出像素索引 (row, col) 与场景坐标 (x, y)，单位=原图像素",
        "",
    ]
    for d in acc.disagreements:
        lines.append(
            f"输出格 (R={d.R}, C={d.C}) 场景 (x={d.x:.2f}, y={d.y:.2f}): "
            f"{d.image_a}={d.value_a:g} vs {d.image_b}={d.value_b:g} "
            f"| 差={d.diff:g} > 阈值 {d.threshold:g}"
        )
    if not acc.disagreements:
        lines.append("（未检测到超阈值分歧）")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


def write_legend(path: str) -> None:
    """覆盖图颜色图例的 sidecar 文本。"""
    lines = ["# coverage.png 颜色图例（RGB）", ""]
    for name, rgb in COVERAGE_LEGEND.items():
        lines.append(f"{name}: rgb{rgb}")
    lines += [
        "",
        "说明：",
        "- direct_support_N 为直接采样格，N=该输出格的独立直接样本数（二维支持数）",
        "- h_interpolation 仅借水平邻域线性插值；v_interpolation 仅借竖直邻域",
        "- edge_clamp 为边缘无外侧样本时的最近邻夹持；no_sample 为整帧无样本兜底",
        "- suspect 为同格直接样本取值差超阈值（覆盖底色显示）",
        "- 逐格数值见 support_counts.csv，逐图统计见 usage_stats.json",
    ]
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


def write_profiles(
    path: str,
    profiles: Sequence[dict],
    composite: Sequence[Sequence[float]],
    bilinear: Sequence[Sequence[float]],
    acc: Accumulator,
) -> None:
    """沿若干剖线导出合成值、双线性对照值与支持/填充标记。

    每条剖线：{"name": str, "axis": "row"|"col", "index": int}
    axis=row 表示固定输出行、沿列走；axis=col 反之。
    """
    OH, OW = acc.out_h, acc.out_w
    with open(path, "w", newline="", encoding="utf-8") as fh:
        writer = csv.writer(fh)
        writer.writerow([
            "profile", "axis", "fixed_index", "sample_index",
            "scene_x", "scene_y", "composite_value",
            "bilinear_reference_value", "support_2d",
            "support_h_axis", "support_v_axis", "fill_flag", "is_suspect",
        ])
        for prof in profiles:
            axis, idx = prof["axis"], int(prof["index"])
            if axis == "row":
                if not 0 <= idx < OH:
                    raise ValueError(f"剖线 {prof['name']} 行号 {idx} 越界（输出高 {OH}）")
                coords = [(idx, C) for C in range(OW)]
            elif axis == "col":
                if not 0 <= idx < OW:
                    raise ValueError(f"剖线 {prof['name']} 列号 {idx} 越界（输出宽 {OW}）")
                coords = [(R, idx) for R in range(OH)]
            else:
                raise ValueError(f"剖线 {prof['name']} 的 axis 必须是 row 或 col")
            for R, C in coords:
                x, y = geometry.output_center_xy(R, C)
                writer.writerow([
                    prof["name"], axis, idx, C if axis == "row" else R,
                    f"{x:.4f}", f"{y:.4f}",
                    f"{composite[R][C]:.4f}", f"{bilinear[R][C]:.4f}",
                    acc.support2d[R][C], acc.support_h[R][C],
                    acc.support_v[R][C], FILL_LABELS[acc.fill_flags[R][C]],
                    int((R, C) in acc.suspect_cells),
                ])


def default_profiles(OH: int, OW: int) -> List[dict]:
    """未显式指定剖线时的默认选择：穿过输出中心的横/纵两条。"""
    return [
        {"name": "center_row", "axis": "row", "index": OH // 2},
        {"name": "center_col", "axis": "col", "index": OW // 2},
    ]
