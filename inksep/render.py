"""输出渲染: 所有空间产物与原图同尺寸同坐标。

输出清单:
  red_strength.png / blue_strength.png  两路强度 (0-255 灰度)
  red_mask.png / blue_mask.png          可见笔迹二值遮罩
  both.png                              两路都很强的像素
  suspect.png                           存疑位掩码 (1 过曝 / 2 黑块 / 4 残差)
  labels.png                            五分类彩色标签图
  proof.png                             双色叠加静态校样
  proof.html                            自包含交互校样 (可查任意像素)
  report.json / report.txt              机器 / 人工可读报告
"""

from __future__ import annotations

import json
import zlib
from string import Template

import numpy as np
from PIL import Image

from . import (
    LABEL_BLUE,
    LABEL_BOTH,
    LABEL_COLORS,
    LABEL_PAPER,
    LABEL_RED,
    LABEL_SUSPECT,
    SUSPECT_BLACK,
    SUSPECT_OVEREXPOSED,
    SUSPECT_REASON_NAMES,
    SUSPECT_RESIDUAL,
)


def _save_gray_u8(path: str, arr01: np.ndarray) -> None:
    Image.fromarray((np.clip(arr01, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8),
                    mode="L").save(path)


def _save_mask(path: str, mask: np.ndarray) -> None:
    Image.fromarray((mask.astype(np.uint8) * 255), mode="L").save(path)


def render_labels(labels: np.ndarray) -> np.ndarray:
    out = np.zeros((*labels.shape, 3), dtype=np.uint8)
    for label, color in LABEL_COLORS.items():
        out[labels == label] = color
    return out


def render_proof(rgb: np.ndarray, result: dict) -> np.ndarray:
    """静态双色叠加校样: 红路染红、蓝路染蓝、交叉混紫、存疑描琥珀。"""
    h, w = rgb.shape[:2]
    base = rgb.astype(np.float32)
    s_red = result["strength"][..., 0]
    s_blue = result["strength"][..., 1]

    red_tint = np.zeros_like(base)
    red_tint[..., 0] = 220
    blue_tint = np.zeros_like(base)
    blue_tint[..., 2] = 220

    overlay = base * (1.0 - 0.45 * s_red[..., None]) + red_tint * (
        0.45 * s_red[..., None]
    )
    overlay = overlay * (1.0 - 0.45 * s_blue[..., None]) + blue_tint * (
        0.45 * s_blue[..., None]
    )

    suspect = result["suspect"] != 0
    amber = np.array([255, 170, 0], dtype=np.float32)
    overlay[suspect] = overlay[suspect] * 0.45 + amber * 0.55
    return np.clip(overlay, 0, 255).astype(np.uint8)


def _pack_interactive_blob(rgb, result) -> bytes:
    """打包交互校样所需的逐像素数据 (zlib, 无外部依赖可解压)。

    每像素 7 字节: R,G,B 原始值, 红强度, 蓝强度, 残差(0-255), 标签/存疑。
    最后一字节: 低 3 位存疑标志, 高 3 位存分类标签, 另留 2 位保留。
    """
    h, w = rgb.shape[:2]
    s = result["strength"]
    residual_u8 = np.clip(result["residual"] / 0.5 * 255.0, 0, 255).astype(np.uint8)
    packed = np.empty((h, w, 7), dtype=np.uint8)
    packed[..., 0:3] = rgb
    packed[..., 3] = (s[..., 0] * 255.0 + 0.5).astype(np.uint8)
    packed[..., 4] = (s[..., 1] * 255.0 + 0.5).astype(np.uint8)
    packed[..., 5] = residual_u8
    packed[..., 6] = (result["labels"].astype(np.uint8) << 3) | result["suspect"]
    return zlib.compress(packed.tobytes(), level=6)


def write_html_proof(path: str, rgb: np.ndarray, result: dict,
                     template_path: str) -> None:
    h, w = rgb.shape[:2]
    blob = _pack_interactive_blob(rgb, result)
    with open(template_path, "r", encoding="utf-8") as fh:
        template = Template(fh.read())
    html = template.safe_substitute(
        WIDTH=w,
        HEIGHT=h,
        BLOB_B64=_b64(blob),
        MASK_THRESHOLD=result["params"]["mask_threshold"],
    )
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(html)


def _b64(data: bytes) -> str:
    import base64

    return base64.b64encode(data).decode("ascii")


def build_report(rgb, paper_stats, red_stats, blue_stats, field_info,
                 k_red, k_blue, warnings_out, result, elapsed):
    h, w = rgb.shape[:2]
    total = h * w
    labels = result["labels"]
    suspect = result["suspect"]

    def count(flag):
        return int((suspect & flag).astype(bool).sum())

    counts = {
        "total_pixels": total,
        "paper": int((labels == LABEL_PAPER).sum()),
        "red_only": int((labels == LABEL_RED).sum()),
        "blue_only": int((labels == LABEL_BLUE).sum()),
        "both": int((labels == LABEL_BOTH).sum()),
        "suspect_total": int((labels == LABEL_SUSPECT).sum()),
        "suspect_overexposed": count(SUSPECT_OVEREXPOSED),
        "suspect_black": count(SUSPECT_BLACK),
        "suspect_residual": count(SUSPECT_RESIDUAL),
    }
    # 分类完整性自检: 五类之和必须等于总像素
    assert (
        counts["paper"] + counts["red_only"] + counts["blue_only"]
        + counts["both"] + counts["suspect_total"]
        == total
    )

    return {
        "image_size": [w, h],
        "reference_stats": {
            "paper_boxes": paper_stats,
            "red_box": red_stats,
            "blue_box": blue_stats,
        },
        "ink_absorbance_vectors": {
            "red": [round(float(x), 4) for x in k_red],
            "blue": [round(float(x), 4) for x in k_blue],
        },
        "paper_field": field_info,
        "warnings": warnings_out,
        "thresholds": result["params"],
        "strength_scales": [round(float(x), 5) for x in result["scales"]],
        "strength_saturated_fraction": [
            round(float(x), 6) for x in result["saturated"]
        ],
        "counts": counts,
        "elapsed_seconds": round(elapsed, 3),
    }


def write_text_report(path: str, report: dict) -> None:
    c = report["counts"]
    total = c["total_pixels"]
    lines = [
        "红蓝笔迹分离报告",
        "=" * 40,
        f"图像尺寸: {report['image_size'][0]} x {report['image_size'][1]} "
        f"(共 {total} 像素)",
        "",
        "[ 参考框像素统计 (RGB, 0-255) ]",
    ]
    for i, st in enumerate(report["reference_stats"]["paper_boxes"]):
        lines.append(
            f"  纸框{i + 1}: n={st['n']} 均值={st['mean']} "
            f"中位={st['median']} 标准差={st['std']} "
            f"min={st['min']} max={st['max']}"
        )
    for name, key in (("红墨框", "red_box"), ("蓝墨框", "blue_box")):
        st = report["reference_stats"][key]
        lines.append(
            f"  {name}: n={st['n']} 均值={st['mean']} "
            f"中位={st['median']} 标准差={st['std']} "
            f"min={st['min']} max={st['max']}"
        )
    lines += [
        "",
        "[ 质量提示 ]",
    ]
    if report["warnings"]:
        for item in report["warnings"]:
            lines.append(f"  ! {item['message']}")
    else:
        lines.append("  无异常: 纸框均匀, 红蓝墨可分性良好")
    lines += [
        "",
        "[ 亮度校正 ]",
        f"  拟合方式: {report['paper_field']['method']}, "
        f"纸样本像素: {report['paper_field']['n_paper_samples']}, "
        f"超范围钳制比例: {report['paper_field']['clamped_fraction']:.4%}",
        "",
        "[ 存疑门槛 ]",
        f"  过曝满反射距离: {report['thresholds']['overexposed_below_absorb']}",
        f"  黑块最大反射率: {report['thresholds']['black_max_reflectance']}",
        f"  残差阈值: {report['thresholds']['residual_threshold']}",
        f"  笔迹强度阈值: {report['thresholds']['mask_threshold']}",
        "",
        "[ 像素统计 (与 labels.png 完全一致) ]",
        f"  纸面:        {c['paper']:8d} ({c['paper'] / total:.2%})",
        f"  仅红墨:      {c['red_only']:8d} ({c['red_only'] / total:.2%})",
        f"  仅蓝墨:      {c['blue_only']:8d} ({c['blue_only'] / total:.2%})",
        f"  红蓝交叉:    {c['both']:8d} ({c['both'] / total:.2%})",
        f"  存疑合计:    {c['suspect_total']:8d} "
        f"({c['suspect_total'] / total:.2%})",
        f"    其中过曝:  {c['suspect_overexposed']}, 黑块: {c['suspect_black']}, "
        f"残差异常: {c['suspect_residual']} (标志可叠加)",
        f"  耗时: {report['elapsed_seconds']}s",
        "",
    ]
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines))


def write_all_outputs(out_dir: str, rgb: np.ndarray, result: dict,
                      report: dict, template_path: str) -> dict:
    """写出全部产物, 返回路径表。"""
    import os

    paths = {
        "red_strength": os.path.join(out_dir, "red_strength.png"),
        "blue_strength": os.path.join(out_dir, "blue_strength.png"),
        "red_mask": os.path.join(out_dir, "red_mask.png"),
        "blue_mask": os.path.join(out_dir, "blue_mask.png"),
        "both": os.path.join(out_dir, "both.png"),
        "suspect": os.path.join(out_dir, "suspect.png"),
        "labels": os.path.join(out_dir, "labels.png"),
        "proof": os.path.join(out_dir, "proof.png"),
        "proof_html": os.path.join(out_dir, "proof.html"),
        "report_json": os.path.join(out_dir, "report.json"),
        "report_txt": os.path.join(out_dir, "report.txt"),
    }
    _save_gray_u8(paths["red_strength"], result["strength"][..., 0])
    _save_gray_u8(paths["blue_strength"], result["strength"][..., 1])
    _save_mask(paths["red_mask"], result["red_mask"])
    _save_mask(paths["blue_mask"], result["blue_mask"])
    _save_mask(paths["both"], result["both_mask"])
    Image.fromarray(result["suspect"], mode="L").save(paths["suspect"])
    Image.fromarray(render_labels(result["labels"]), mode="RGB").save(
        paths["labels"]
    )
    Image.fromarray(render_proof(rgb, result), mode="RGB").save(paths["proof"])
    write_html_proof(paths["proof_html"], rgb, result, template_path)
    with open(paths["report_json"], "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)
    write_text_report(paths["report_txt"], report)
    return paths
