"""报告生成：参考范围汇总、JSON/Markdown 报告、同坐标局部对照图、标注图。"""
from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage as ndi

from .engine import RepairOutcome, FillResult, RepairConfig
from .imaging import Box, save_rgb


def load_font(size: int = 16) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/STHeiti Light.ttc",
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for path in candidates:
        try:
            return ImageFont.truetype(path, size)
        except Exception:
            continue
    return ImageFont.load_default()


def _rect_from_events(events: list[tuple], P: int, h: int, w: int) -> list[dict]:
    """把某次补图的取块事件聚类成实际使用的参考矩形范围。"""
    if not events:
        return []
    heat = np.zeros((h, w), dtype=np.int32)
    for _cid, qy, qx, _cost, _mse in events:
        cy = min(max(qy + P // 2, 0), h - 1)
        cx = min(max(qx + P // 2, 0), w - 1)
        heat[cy, cx] += 1
    dil = ndi.binary_dilation(heat > 0, structure=np.ones((P, P), dtype=bool))
    clab, n = ndi.label(dil, structure=np.ones((3, 3), dtype=int))
    ranges: list[dict] = []
    for cid in range(1, n + 1):
        member_events = [e for e in events if (
            clab[min(max(e[1] + P // 2, 0), h - 1),
                 min(max(e[2] + P // 2, 0), w - 1)] == cid
        )]
        if not member_events:
            continue
        x0 = min(e[2] for e in member_events)
        y0 = min(e[1] for e in member_events)
        x1 = max(e[2] + P for e in member_events)
        y1 = max(e[1] + P for e in member_events)
        ranges.append({
            "x": int(x0), "y": int(y0), "w": int(x1 - x0), "h": int(y1 - y0),
            "patch_uses": int(len(member_events)),
        })
    ranges.sort(key=lambda r: -r["patch_uses"])
    return ranges


def summarize_references(outcome: RepairOutcome, result: FillResult) -> dict:
    """按连通域汇总使用的参考范围与显式参考框用量。"""
    h, w = outcome.mask.shape
    P = result.patch_size
    per_component: dict[int, dict] = {}
    ref_counts: dict[int, int] = {i: 0 for i, _b in outcome.ref_boxes_used}
    for comp in outcome.components:
        ev = [e for e in result.events if e[0] == comp.cid]
        ranges = _rect_from_events(ev, P, h, w)
        per_component[comp.cid] = {
            "component_id": comp.cid,
            "bbox_xywh": [comp.x0, comp.y0, comp.x1 - comp.x0, comp.y1 - comp.y0],
            "area_px": comp.area,
            "touches_border": comp.touches,
            "zones": comp.zones,
            "filled_px": comp.filled_px,
            "unfilled_px": comp.unfilled_px,
            "patch_events": len(ev),
            "reference_ranges": ranges[:10],
        }
        for _cid, qy, qx, _cost, _mse in ev:
            cy, cx = qy + P // 2, qx + P // 2
            for i, box in outcome.ref_boxes_used:
                if box.contains(cx, cy):
                    ref_counts[i] = ref_counts.get(i, 0) + 1
    return {
        "per_component": list(per_component.values()),
        "explicit_ref_box_uses": [
            {"ref_index": i, "box_xywh": box.to_json(), "patch_uses": n}
            for i, box in outcome.ref_boxes_used
            for n in [ref_counts.get(i, 0)]
        ],
    }


def compute_metrics(a: np.ndarray, b: np.ndarray, mask: np.ndarray | None = None) -> dict:
    a = a.astype(np.float64)
    b = b.astype(np.float64)
    if mask is not None:
        diff = (a - b)[mask]
        n = int(mask.sum())
    else:
        diff = a - b
        n = int(a.shape[0] * a.shape[1] * a.shape[2])
    mse = float(np.mean(diff ** 2)) if diff.size else 0.0
    mae = float(np.mean(np.abs(diff))) if diff.size else 0.0
    psnr = float(10.0 * math.log10((255.0 ** 2) / max(mse, 1e-12))) if mse > 0 else float("inf")
    return {"psnr_db": round(psnr, 3), "mae": round(mae, 3), "mse": round(mse, 3), "pixels": n}


def build_report_dict(
    outcome: RepairOutcome,
    result: FillResult,
    ref_summary: dict,
    input_paths: dict,
    truth_path: str | None,
    metrics: dict | None,
    cfg: RepairConfig | None = None,
) -> dict:
    cfg = cfg or RepairConfig()
    zs = outcome.stats
    return {
        "tool": "fabric_repair",
        "version": "1.0.0",
        "inputs": input_paths,
        "size_wh": [int(outcome.mask.shape[1]), int(outcome.mask.shape[0])],
        "parameters": {
            "patch_size_px": outcome.patch_size,
            "candidate_index": result.candidate_index,
            "seed": result.seed,
            "candidates_total": len(outcome.results),
            "weights": {
                "structure": cfg.w_struct,
                "zone": cfg.w_zone,
                "orientation": cfg.w_ori,
                "max_rgb_mse_gate": cfg.max_rgb_mse,
            },
            "iterations": result.iterations,
            "elapsed_sec": round(result.elapsed, 2),
            "mean_best_rgb_mse": round(result.mean_best_rgb_mse, 5),
        },
        "texture_zones": [
            {
                "zone": z,
                "representative_rgb": [int(v) for v in outcome.zone_model.colors[z]],
                "tone_center": round(float(outcome.zone_model.tone_centers[z]), 2)
                if z < len(outcome.zone_model.tone_centers) else None,
                "orientation_deg": round(zs.angle_per_zone.get(z, float("nan")), 2),
                "weave_period_px": round(zs.period_px.get(z, float("nan")), 2),
                "mask_pixels": int((outcome.mask & (outcome.zone_model.zone == z)).sum()),
            }
            for z in (0, 1)
        ],
        "partition_lines": [ln.to_json() for ln in outcome.lines],
        "source_pool": {
            "mode": "explicit_refs" if outcome.ref_boxes_used else "outside_mask",
            "pool_pixels": outcome.analysis["pool_px"],
            "explicit_ref_boxes": [
                {"ref_index": i, "box_xywh": b.to_json()} for i, b in outcome.ref_boxes_used
            ],
        },
        "components": ref_summary["per_component"],
        "explicit_ref_box_uses": ref_summary["explicit_ref_box_uses"],
        "totals": {
            "mask_pixels": int(outcome.mask.sum()),
            "filled_pixels": int((outcome.mask & ~result.unfilled).sum()),
            "unfilled_pixels": int(result.unfilled.sum()),
            "unfilled_fraction": round(float(result.unfilled.sum()) / max(int(outcome.mask.sum()), 1), 4),
        },
        "truth_metrics_in_mask": metrics,
        "outputs": input_paths.get("_outputs", {}),
    }


def write_report_json(report: dict, path: str | Path) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


def write_report_markdown(report: dict, path: str | Path) -> None:
    lines: list[str] = []
    lines.append("# 织物划痕补图报告")
    lines.append("")
    inp = report["inputs"]
    lines.append(f"- 输入图像：`{inp.get('image')}`")
    lines.append(f"- 修补遮罩：`{inp.get('mask')}`")
    if inp.get("refs"):
        lines.append(f"- 参考框：{', '.join('`'+r+'`' for r in inp['refs'])}")
    lines.append(f"- 图像尺寸：{report['size_wh'][0]}×{report['size_wh'][1]} (宽×高)")
    p = report["parameters"]
    lines.append(f"- 块大小：{p['patch_size_px']} px；候选 {p['candidate_index'] + 1}"
                 f"/{p['candidates_total']}；迭代 {p['iterations']}；耗时 {p['elapsed_sec']}s")
    t = report["totals"]
    lines.append(f"- 遮罩面积：{t['mask_pixels']} px；已补：{t['filled_pixels']} px；"
                 f"未补：**{t['unfilled_pixels']} px**（{t['unfilled_fraction'] * 100:.2f}%）")
    lines.append("")
    lines.append("## 识别到的纹理分区")
    lines.append("")
    lines.append("| 分区 | 代表色 RGB | 色调中心 | 织纹方向(°) | 织距(px) | 遮罩内像素 |")
    lines.append("|---|---|---|---|---|---|")
    for z in report["texture_zones"]:
        lines.append(
            f"| {z['zone']} | {z['representative_rgb']} | {z['tone_center']} | "
            f"{z['orientation_deg']} | {z['weave_period_px']} | {z['mask_pixels']} |"
        )
    lines.append("")
    lines.append("## 笔直分区线")
    lines.append("")
    if report["partition_lines"]:
        lines.append("| 直线方向角(°) | 法线角(°) | rho(px) | 支撑点数 | 支撑长度(px) |")
        lines.append("|---|---|---|---|---|")
        for ln in report["partition_lines"]:
            lines.append(
                f"| {ln['line_angle_deg']} | {ln['normal_angle_deg']} | {ln['rho_px']} | "
                f"{ln['inliers']} | {ln['span_px']} |"
            )
    else:
        lines.append("未检测到显著的笔直分区线（可能整幅为单一调子）。")
    lines.append("")
    lines.append("## 各修补区域与使用的参考范围")
    lines.append("")
    lines.append("| 区域 | 坐标 x,y,w,h | 面积 | 接触图边 | 跨分区 | 已补/未补 | 取块次数 | 实际参考范围(前若干) |")
    lines.append("|---|---|---|---|---|---|---|---|")
    for c in report["components"]:
        ranges = "<br>".join(
            f"[{r['x']},{r['y']},{r['w']},{r['h']}]×{r['patch_uses']}"
            for r in c["reference_ranges"][:5]
        ) or "—"
        lines.append(
            f"| #{c['component_id']} | {c['bbox_xywh']} | {c['area_px']} | "
            f"{','.join(c['touches_border']) or '否'} | {c['zones']} | "
            f"{c['filled_px']}/{c['unfilled_px']} | {c['patch_events']} | {ranges} |"
        )
    lines.append("")
    if report["explicit_ref_box_uses"]:
        lines.append("## 显式参考框用量")
        lines.append("")
        for r in report["explicit_ref_box_uses"]:
            lines.append(f"- 参考框 #{r['ref_index']} `x,y,w,h={r['box_xywh']}`：被取块 {r['patch_uses']} 次")
        lines.append("")
    if report.get("truth_metrics_in_mask"):
        m = report["truth_metrics_in_mask"]
        lines.append("## 与未受损参考的遮罩内指标")
        lines.append("")
        lines.append(f"- PSNR = {m['psnr_db']} dB；MAE = {m['mae']}；像素数 = {m['pixels']}")
        lines.append("")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text("\n".join(lines), encoding="utf-8")


def _mask_contour_overlay(rgb: np.ndarray, mask: np.ndarray, color=(255, 64, 64)) -> np.ndarray:
    vis = rgb.copy()
    er = ndi.binary_erosion(mask, structure=np.ones((3, 3), bool), border_value=0)
    contour = mask & ~er
    vis[contour] = color
    return vis


def make_compare_sheet(
    image: np.ndarray,
    mask: np.ndarray,
    result: np.ndarray,
    components: list,
    out_path: str | Path,
    truth: np.ndarray | None = None,
    title: str = "局部对照（同坐标裁剪；红边为待补范围）",
    max_rows: int | None = None,
) -> Path:
    """每个连通域一行：受损局部 | 修补结果 | （可选）未受损参考，裁剪坐标完全一致。"""
    font = load_font(15)
    font_small = load_font(13)
    margin = 30
    panel_gap = 14
    header_h = 30
    label_h = 22
    comps = components if max_rows is None else components[:max_rows]
    panels_per_row = 3 if truth is not None else 2

    crops = []
    for comp in comps:
        cx0 = max(0, comp.x0 - margin)
        cy0 = max(0, comp.y0 - margin)
        cx1 = min(image.shape[1], comp.x1 + margin)
        cy1 = min(image.shape[0], comp.y1 + margin)
        damaged_vis = _mask_contour_overlay(image, mask)
        crop_d = damaged_vis[cy0:cy1, cx0:cx1]
        crop_r = result[cy0:cy1, cx0:cx1]
        crop_t = truth[cy0:cy1, cx0:cx1] if truth is not None else None
        crops.append((comp, (cx0, cy0, cx1, cy1), crop_d, crop_r, crop_t))

    row_widths = [
        panels_per_row * c[2].shape[1] + (panels_per_row - 1) * panel_gap
        for c in crops
    ]
    sheet_w = max(row_widths, default=400) + 24
    sheet_h = 64 + sum(c[2].shape[0] + header_h + label_h + 18 for c in crops) + 12
    sheet = Image.new("RGB", (sheet_w, sheet_h), (245, 245, 245))
    draw = ImageDraw.Draw(sheet)
    draw.text((12, 10), title, fill=(20, 20, 20), font=load_font(18))

    y = 56
    for comp, (cx0, cy0, cx1, cy1), crop_d, crop_r, crop_t in crops:
        ch, cw = crop_d.shape[:2]
        # 行标题
        border = f" 触边:{','.join(comp.touches) or '无'}" if comp.touches else ""
        row_title = (f"区域 #{comp.cid}  坐标 x={cx0},y={cy0},"
                     f"w={cx1-cx0},h={cy1-cy0}  面积={comp.area}{border}")
        draw.text((12, y), row_title, fill=(40, 40, 40), font=font_small)
        y += header_h - 8
        labels = ["受损（红边=遮罩）", "修补结果"]
        imgs = [crop_d, crop_r]
        if crop_t is not None:
            labels.append("未受损参考")
            imgs.append(crop_t)
        x = 12
        for lab, crop in zip(labels, imgs):
            pil = Image.fromarray(np.ascontiguousarray(crop), mode="RGB")
            sheet.paste(pil, (x, y + label_h))
            draw.text((x, y), lab, fill=(0, 90, 160), font=font)
            draw.rectangle([x, y + label_h, x + cw - 1, y + label_h + ch - 1],
                           outline=(120, 120, 120), width=1)
            x += cw + panel_gap
        y += label_h + ch + 18

    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path)
    return out_path


def make_annotated(
    image: np.ndarray,
    mask: np.ndarray,
    components: list,
    refs: list[Box],
    lines: list,
    out_path: str | Path,
) -> Path:
    vis = Image.fromarray(np.ascontiguousarray(image), mode="RGB").copy()
    draw = ImageDraw.Draw(vis)
    font = load_font(16)
    h, w = image.shape[:2]
    # 分区线（规范表示：n=(nx,ny)，直线方向 d=(-ny,nx)，线上最近原点的点为 rho*n）
    for ln in lines:
        nx, ny = ln.nx, ln.ny
        dx, dy = -ny, nx
        px, py = ln.rho * nx, ln.rho * ny
        pts = []
        for t in np.linspace(-2000, 2000, 4001):
            qx, qy = px + t * dx, py + t * dy
            if 0 <= qx < w and 0 <= qy < h:
                pts.append((qx, qy))
        if len(pts) >= 2:
            draw.line([pts[0], pts[-1]], fill=(0, 220, 255), width=2)
    # 显式参考框
    for i, box in enumerate(refs):
        draw.rectangle([box.x, box.y, box.x1 - 1, box.y1 - 1],
                       outline=(0, 220, 90), width=3)
        ty = max(0, box.y - 22)
        draw.rectangle([box.x, ty, box.x + 52, ty + 22], fill=(0, 110, 50))
        draw.text((box.x + 6, ty + 3), f"R{i + 1}", fill=(220, 255, 230), font=font)
    # 连通域框 + 编号（贴边时把标签收进画面内）
    for comp in components:
        draw.rectangle([comp.x0, comp.y0, comp.x1 - 1, comp.y1 - 1],
                       outline=(255, 200, 0), width=2)
        ly = max(0, comp.y0 - 20)
        draw.rectangle([comp.x0, ly, comp.x0 + 46, ly + 20], fill=(255, 200, 0))
        draw.text((comp.x0 + 4, ly + 1), f"#{comp.cid}", fill=(0, 0, 0), font=font)
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    vis.save(out_path)
    return out_path


def make_candidates_sheet(
    results: list[FillResult], out_path: str | Path, tile_width: int = 480
) -> Path:
    """多候选总览网格。"""
    tiles = []
    for res in results:
        im = Image.fromarray(res.rgb, mode="RGB")
        scale = tile_width / im.width
        im = im.resize((tile_width, int(im.height * scale)), Image.LANCZOS)
        tiles.append((res, im))
    pad, header = 12, 26
    cols = 2 if len(tiles) > 1 else 1
    rows = math.ceil(len(tiles) / cols)
    tw = tiles[0][1].width
    th = tiles[0][1].height
    sheet = Image.new("RGB", (cols * tw + (cols + 1) * pad,
                              rows * (th + header) + (rows + 1) * pad), (240, 240, 240))
    draw = ImageDraw.Draw(sheet)
    font = load_font(15)
    for i, (res, im) in enumerate(tiles):
        r, c = divmod(i, cols)
        x = pad + c * (tw + pad)
        y = pad + r * (th + header + pad)
        draw.text((x, y),
                  f"候选 {i + 1}  seed={res.seed}  块={res.patch_size}  "
                  f"均匹配MSE={res.mean_best_rgb_mse:.4f}  {res.elapsed:.1f}s",
                  fill=(20, 20, 20), font=font)
        sheet.paste(im, (x, y + header))
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path)
    return out_path
