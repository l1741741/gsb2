"""区域图与核对报告。

输出三类可核对产物：
  * 区域标注图 regions.png：纯色块 + 图例，移动区与无可靠高光/暗部颜色区分
  * 叠加审阅图 overlay.png：区域半透明叠在参考图上，修图师可直接对照
  * report.json / report.html：按区域列出位置（包围盒、面积、中心点）
    与该区域实际使用了哪张源图
"""

from __future__ import annotations

import base64
import io
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from .fusion import FusionResult, SRC_BOTH, SRC_NONE
from .imaging import linear_to_srgb
from .regions import connected_components

# 区域颜色（sRGB 0..255）
COLOR_MOTION = (255, 0, 255)       # 洋红：移动区（以参考图为准）
COLOR_HIGH = (255, 48, 48)         # 红：两张图都缺细节的高光
COLOR_SHADOW = (48, 96, 255)       # 蓝：两张图都缺细节的暗部
COLOR_MOTION_FEATHER = (255, 160, 255)  # 浅洋红：羽化过渡带

REGION_MOTION = "motion"
REGION_HIGH = "unreliable_highlight"
REGION_SHADOW = "unreliable_shadow"

REGION_INFO = {
    # 英文标签用于 PNG 图例（Pillow 内置字体不含中文字形，跨机器可渲染）；
    # 中文说明保留在 HTML / JSON 报告中
    REGION_MOTION: ("Motion (use reference)", "移动区（取参考图）", COLOR_MOTION),
    REGION_HIGH: ("No reliable highlight (both clipped)", "无可靠高光（两图均截断）", COLOR_HIGH),
    REGION_SHADOW: ("No reliable shadow (both at noise floor)", "无可靠暗部（两图均到噪声底）", COLOR_SHADOW),
}


def _region_components(result: FusionResult) -> list[dict]:
    """把三类掩膜拆成连通域，汇总每个区域的位置与来源信息。

    运动区按硬掩膜（alpha>0.5）做连通域：羽化带只是显示过渡，
    不应在报告里产生独立区域。
    """
    h, w = result.motion_alpha.shape
    motion_hard = result.motion_alpha > 0.5
    specs = [
        (REGION_MOTION, motion_hard),
        (REGION_HIGH, result.high_mask),
        (REGION_SHADOW, result.shadow_mask),
    ]
    regions: list[dict] = []
    for kind, mask in specs:
        labels, comps = connected_components(mask)
        for label, area, y0, x0, y1, x1 in comps:
            comp_mask = labels == label
            # 运动区的来源统计同样只用硬掩膜部分
            stat_mask = comp_mask
            source_counts = _count_sources(result.pixel_source, stat_mask)
            regions.append(
                {
                    "id": f"{kind}-{label}",
                    "kind": kind,
                    "label": REGION_INFO[kind][1],
                    "area_px": int(area),
                    "bbox": {
                        "x": int(x0),
                        "y": int(y0),
                        "width": int(x1 - x0),
                        "height": int(y1 - y0),
                    },
                    "centroid": {
                        "x": round(float((np.argwhere(comp_mask)[:, 1]).mean()), 2),
                        "y": round(float((np.argwhere(comp_mask)[:, 0]).mean()), 2),
                    },
                    "frame_fraction": round(area / (h * w), 6),
                    "source_usage": source_counts,
                }
            )
    regions.sort(key=lambda r: (r["kind"], -r["area_px"]))
    return regions


def _count_sources(pixel_source: np.ndarray, mask: np.ndarray) -> dict[str, int]:
    """统计一个区域内各来源标签的像素数。"""
    values, counts = np.unique(pixel_source[mask], return_counts=True)
    order = sorted(range(len(values)), key=lambda i: -counts[i])
    return {str(values[i]): int(counts[i]) for i in order}


def render_region_map(result: FusionResult, path: str) -> None:
    """保存纯色块区域标注图（含图例边条）。"""
    h, w = result.motion_alpha.shape
    canvas = np.zeros((h, w, 3), dtype=np.uint8)
    # 优先级：运动 > 高光 > 暗部，羽化带用浅色
    feather_band = (result.motion_alpha > 0.0) & (result.motion_alpha <= 0.5)
    canvas[feather_band] = COLOR_MOTION_FEATHER
    canvas[result.shadow_mask] = COLOR_SHADOW
    canvas[result.high_mask] = COLOR_HIGH
    canvas[result.motion_alpha > 0.5] = COLOR_MOTION

    legend_w = 340
    legend = np.full((h, legend_w, 3), 255, dtype=np.uint8)
    img = Image.fromarray(canvas, "RGB")
    leg = Image.fromarray(legend, "RGB")
    draw = ImageDraw.Draw(leg)
    draw.text((12, 12), "Region map", fill=(0, 0, 0))
    y = 44
    for kind, (text_en, _text_zh, color) in REGION_INFO.items():
        draw.rectangle((12, y, 40, y + 28), fill=color, outline=(0, 0, 0))
        draw.text((48, y + 6), text_en, fill=(0, 0, 0))
        y += 40
    draw.rectangle((12, y, 40, y + 28), fill=COLOR_MOTION_FEATHER, outline=(0, 0, 0))
    draw.text((48, y + 6), "Motion feather band", fill=(0, 0, 0))
    draw.text(
        (12, h - 60),
        f"reference: {result.reference}\nA exposure: {result.exposure_a:g}\nB exposure: {result.exposure_b:g}",
        fill=(0, 0, 0),
    )
    out = Image.new("RGB", (w + legend_w, h), (255, 255, 255))
    out.paste(img, (0, 0))
    out.paste(leg, (w, 0))
    out.save(path, format="PNG")


def render_overlay(result: FusionResult, ref_rgb_u8: np.ndarray, path: str) -> None:
    """把区域半透明叠加到参考图上保存。"""
    base = ref_rgb_u8.astype(np.float64)
    overlay = np.zeros_like(base)
    alpha = np.zeros(base.shape[:2])

    overlay[result.shadow_mask] = COLOR_SHADOW
    alpha[result.shadow_mask] = 0.45
    overlay[result.high_mask] = COLOR_HIGH
    alpha[result.high_mask] = 0.45

    # 运动区按羽化 alpha 叠加，过渡带自然变淡
    m = result.motion_alpha
    overlay[m > 0] = COLOR_MOTION
    alpha = np.maximum(alpha, m * 0.5)

    a = alpha[..., None]
    mixed = base * (1.0 - a) + overlay * a
    Image.fromarray(np.clip(mixed, 0, 255).astype(np.uint8), "RGB").save(
        path, format="PNG"
    )


def _png_b64(rgb_u8: np.ndarray) -> str:
    buf = io.BytesIO()
    Image.fromarray(rgb_u8, "RGB").save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def build_reports(
    result: FusionResult,
    ref_rgb_u8: np.ndarray,
    out_dir: str | Path,
    *,
    path_a: str,
    path_b: str,
    fused_filename: str,
    region_map_filename: str,
    overlay_filename: str,
) -> dict:
    """生成 JSON 与 HTML 报告，返回 JSON 可序列化字典。"""
    out_dir = Path(out_dir)
    regions = _region_components(result)

    total = result.motion_alpha.size
    summary = {
        "reference": result.reference,
        "inputs": {"A": path_a, "B": path_b},
        "exposures": {
            "A": result.exposure_a,
            "B": result.exposure_b,
            "ratio_B_over_A": result.exposure_b / result.exposure_a,
        },
        "outputs": {
            "fused": fused_filename,
            "region_map": region_map_filename,
            "overlay": overlay_filename,
        },
        "area_fraction": {
            REGION_MOTION: round(float((result.motion_alpha > 0.5).sum()) / total, 6),
            REGION_HIGH: round(float(result.high_mask.sum()) / total, 6),
            REGION_SHADOW: round(float(result.shadow_mask.sum()) / total, 6),
        },
        "source_legend": {
            SRC_BOTH: "两图均可靠，按曝光时间加权",
            SRC_NONE: "两图均截断，按高光取大/暗部取小规则",
            "A-only": "仅 A 该通道可靠",
            "B-only": "仅 B 该通道可靠",
            "ref-A": "运动区，整块取参考图 A",
            "ref-B": "运动区，整块取参考图 B",
        },
        "regions": regions,
    }
    with open(out_dir / "report.json", "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=2)

    _render_html(result, ref_rgb_u8, out_dir / "report.html", summary)
    return summary


def _render_html(
    result: FusionResult,
    ref_rgb_u8: np.ndarray,
    path: Path,
    summary: dict,
) -> None:
    # 叠加图与区域图的内联版本直接在 HTML 里重绘，保证单文件可分发
    overlay_buf = io.BytesIO()
    a = np.zeros(result.motion_alpha.shape)[..., None]
    overlay = np.zeros_like(ref_rgb_u8, dtype=np.float64)
    overlay[result.shadow_mask] = COLOR_SHADOW
    overlay[result.high_mask] = COLOR_HIGH
    overlay[result.motion_alpha > 0] = COLOR_MOTION
    alpha = np.maximum(
        (result.high_mask | result.shadow_mask).astype(np.float64) * 0.45,
        result.motion_alpha * 0.5,
    )[..., None]
    mixed = ref_rgb_u8 * (1 - alpha) + overlay * alpha
    Image.fromarray(np.clip(mixed, 0, 255).astype(np.uint8)).save(
        overlay_buf, format="PNG"
    )
    overlay_b64 = base64.b64encode(overlay_buf.getvalue()).decode()

    rows = []
    for r in summary["regions"]:
        usage = " / ".join(f"{k}: {v}px" for k, v in r["source_usage"].items())
        b = r["bbox"]
        rows.append(
            "<tr>"
            f"<td>{r['id']}</td>"
            f"<td>{r['label']}</td>"
            f"<td>{r['area_px']}</td>"
            f"<td>({b['x']}, {b['y']}) {b['width']}×{b['height']}</td>"
            f"<td>({r['centroid']['x']}, {r['centroid']['y']})</td>"
            f"<td>{usage}</td>"
            "</tr>"
        )
    html = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>双曝光融合核对报告</title>
<style>
body {{ font-family: -apple-system, "PingFang SC", sans-serif; margin: 24px; color: #222; }}
table {{ border-collapse: collapse; margin-top: 12px; }}
th, td {{ border: 1px solid #bbb; padding: 6px 10px; font-size: 13px; }}
th {{ background: #f0f0f0; }}
img {{ max-width: 720px; border: 1px solid #ccc; }}
code {{ background: #f4f4f4; padding: 1px 4px; }}
</style></head><body>
<h1>双曝光融合核对报告</h1>
<p>参考图：<code>{summary['reference']}</code>｜
曝光 A={summary['exposures']['A']:g}，B={summary['exposures']['B']:g}
（B/A={summary['exposures']['ratio_B_over_A']:g}）</p>
<h2>区域叠加（参考图底图）</h2>
<img src="data:image/png;base64,{overlay_b64}" alt="overlay">
<h2>面积占比</h2>
<ul>
<li>移动区：{summary['area_fraction']['motion']:.3%}</li>
<li>无可靠高光：{summary['area_fraction']['unreliable_highlight']:.3%}</li>
<li>无可靠暗部：{summary['area_fraction']['unreliable_shadow']:.3%}</li>
</ul>
<h2>区域明细（位置与所用源图）</h2>
<table><thead><tr>
<th>ID</th><th>类型</th><th>面积(px)</th><th>包围盒 x,y 宽×高</th><th>中心</th><th>来源使用</th>
</tr></thead><tbody>
{''.join(rows)}
</tbody></table>
<h2>来源标签说明</h2>
<ul>{''.join(f'<li><code>{k}</code> — {v}</li>' for k, v in summary['source_legend'].items())}</ul>
</body></html>"""
    path.write_text(html, encoding="utf-8")
