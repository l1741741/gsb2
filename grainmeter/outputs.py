"""把 RunBundle / 对照结果写成 run 目录中的各类产物。"""

from __future__ import annotations

import csv
import json
import os
import shutil
from datetime import datetime, timezone
from typing import Any, Dict, List

from .model import RunBundle
from .pngcodec import write_gray16
from .render import render_boundaries_overlay, render_labels_color

METRICS_HEADER = [
    "label_id", "status", "component_id", "seed_ids", "seed_sources", "n_seeds",
    "area_px", "area_calibrated", "cal_unit",
    "eq_diameter_px", "eq_diameter_calibrated",
    "centroid_x_px", "centroid_y_px", "centroid_x_cal", "centroid_y_cal",
    "bbox_x0", "bbox_y0", "bbox_x1", "bbox_y1",
    "touches_border", "truncated", "neighbor_labels",
]


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def region_rows(bundle: RunBundle) -> List[Dict[str, Any]]:
    rows = []
    cal = bundle.cal
    for lab in sorted(bundle.stats):
        st = bundle.stats[lab]
        meta = bundle.region_meta.get(lab, {})
        rows.append({
            "label_id": lab,
            "status": meta.get("status", "allocated"),
            "component_id": meta.get("component_id", ""),
            "seed_ids": ";".join(meta.get("seed_ids", [])),
            "seed_sources": ";".join(meta.get("seed_sources", [])),
            "n_seeds": len(meta.get("seed_ids", [])),
            "area_px": st.area_px,
            "area_calibrated": round(st.area_unit2(cal), 6),
            "cal_unit": cal.area_unit,
            "eq_diameter_px": round(st.eq_diameter_px(), 4),
            "eq_diameter_calibrated": round(st.eq_diameter_unit(cal), 4),
            "centroid_x_px": round(st.cx_px, 3),
            "centroid_y_px": round(st.cy_px, 3),
            "centroid_x_cal": round(st.cx_px * cal.length_per_pixel, 4),
            "centroid_y_cal": round(st.cy_px * cal.length_per_pixel, 4),
            "bbox_x0": st.bbox[0], "bbox_y0": st.bbox[1],
            "bbox_x1": st.bbox[2], "bbox_y1": st.bbox[3],
            "touches_border": str(st.touches_border).lower(),
            "truncated": str(st.touches_border).lower(),
            "neighbor_labels": ";".join(str(n) for n in st.neighbor_labels),
        })
    return rows


def write_metrics_csv(bundle: RunBundle, path: str) -> None:
    rows = region_rows(bundle)
    with open(path, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=METRICS_HEADER)
        w.writeheader()
        for r in rows:
            w.writerow(r)


def write_seeds_csv(bundle: RunBundle, path: str) -> None:
    fields = ["seed_id", "x", "y", "source", "origin", "note", "status",
              "px", "py", "component_id", "basin_key", "duplicate_of", "reason"]
    with open(path, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        for s in bundle.seeds:
            w.writerow({k: getattr(s, k, None) for k in fields})


def build_report_json(bundle: RunBundle, run_dir: str) -> Dict[str, Any]:
    rows = region_rows(bundle)
    adj = {str(lab): st.neighbor_labels for lab, st in bundle.stats.items()}
    allocated_px = sum(r["area_px"] for r in rows if r["status"] == "allocated")
    pending_px = sum(r["area_px"] for r in rows if r["status"] == "pending")
    cal = bundle.cal
    return {
        "tool": "grainmeter",
        "tool_version": bundle.tool_version,
        "format": "grainmeter-run/1",
        "created_utc": _now_iso(),
        "run_dir": os.path.abspath(run_dir),
        "width": bundle.w,
        "height": bundle.h,
        "inputs": bundle.source_paths,
        "hashes": bundle.hashes,
        "calibration": cal.to_dict(),
        "counts": {
            "components": len(bundle.components),
            "labels": len(bundle.stats),
            "allocated_regions": sum(1 for r in rows if r["status"] == "allocated"),
            "pending_regions": sum(1 for r in rows if r["status"] == "pending"),
            "seeds_total": len(bundle.seeds),
            "seeds_used": sum(1 for s in bundle.seeds if s.status == "used"),
            "seeds_rejected": sum(1 for s in bundle.seeds if s.status != "used"),
        },
        "reconciliation": {
            **bundle.recon,
            "allocated_px": allocated_px,
            "pending_px": pending_px,
            "allocated_area_calibrated": round(allocated_px * cal.length_per_pixel ** 2, 6),
            "pending_area_calibrated": round(pending_px * cal.length_per_pixel ** 2, 6),
            "area_unit": cal.area_unit,
            "reconciled": bundle.recon["difference_px"] == 0
            and bundle.recon["unlabeled_foreground_px"] == 0
            and bundle.recon["label_on_background_px"] == 0,
        },
        "seeds": [s.to_dict() for s in bundle.seeds],
        "regions": rows,
        "region_meta": [dict(m) for m in bundle.region_meta.values()],
        "adjacency": adj,
        "warnings": bundle.warnings,
        "notices": bundle.notices,
        "parameters": bundle.params,
        "lineage": bundle.lineage,
        "lineage_chain": bundle.lineage_chain,
    }


def write_report_json(bundle: RunBundle, path: str, run_dir: str) -> Dict[str, Any]:
    rep = build_report_json(bundle, run_dir)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(rep, f, ensure_ascii=False, indent=2)
        f.write("\n")
    return rep


def _md_table(headers: List[str], rows: List[List[Any]]) -> str:
    out = ["| " + " | ".join(headers) + " |",
           "| " + " | ".join(["---"] * len(headers)) + " |"]
    for r in rows:
        cells = []
        for v in r:
            s = "" if v is None else str(v)
            s = s.replace("|", "\\|").replace("\n", " ")
            cells.append(s)
        out.append("| " + " | ".join(cells) + " |")
    return "\n".join(out)


def write_report_md(bundle: RunBundle, path: str, report: Dict[str, Any]) -> None:
    cal = bundle.cal
    c = report["counts"]
    rec = report["reconciliation"]
    L: List[str] = []
    L.append("# 分粒计量报告")
    L.append("")
    L.append(f"- 生成时间（UTC）：{report['created_utc']}")
    L.append(f"- 图像尺寸：{bundle.w} × {bundle.h}（坐标为原图 0 基像素，x 列 / y 行）")
    L.append(f"- 标定：每像素 {cal.length_per_pixel:g} {cal.unit} "
             f"（面积单位 {cal.area_unit}，等效直径单位 {cal.unit}）")
    L.append(f"- 工具版本：grainmeter {bundle.tool_version}")
    if bundle.lineage:
        op = bundle.lineage.get("op")
        L.append(f"- 本次操作：`{op}`（父运行：`{bundle.lineage.get('parent_run', '')}`）")
    L.append("")
    L.append("## 1. 结果概览")
    L.append("")
    L.append(_md_table(
        ["指标", "数值"],
        [
            ["前景连通区数", c["components"]],
            ["输出区域（标签）数", c["labels"]],
            ["已分配区域（有可信种子）", c["allocated_regions"]],
            ["待确认区域（无可信种子）", c["pending_regions"]],
            ["种子总数 / 已采用 / 未采用", f"{c['seeds_total']} / {c['seeds_used']} / {c['seeds_rejected']}"],
        ]))
    L.append("")
    L.append("## 2. 前景面积对账")
    L.append("")
    L.append("二值前景 PNG 的每个前景像素都必须落入且仅落入一个标签（含待确认）；"
             "孔洞与背景不计入前景。")
    L.append("")
    L.append(_md_table(
        ["对账项", "像素数", f"标定面积（{cal.area_unit}）"],
        [
            ["原二值前景面积", rec["mask_foreground_px"],
             round(rec["mask_foreground_px"] * cal.length_per_pixel ** 2, 4)],
            ["已分配区域合计", rec["allocated_px"], rec["allocated_area_calibrated"]],
            ["待确认区域合计", rec["pending_px"], rec["pending_area_calibrated"]],
            ["标签图覆盖合计", rec["labeled_px"],
             round(rec["labeled_px"] * cal.length_per_pixel ** 2, 4)],
            ["丢失到背景的前景像素", rec["unlabeled_foreground_px"], "—"],
            ["越界分配到背景的像素", rec["label_on_background_px"], "—"],
            ["差异（标签-前景）", rec["difference_px"], "—"],
        ]))
    L.append("")
    L.append(f"**对账结论：{'✅ 完全一致（差异为 0）' if rec['reconciled'] else '❌ 存在差异，请检查'}**")
    L.append("")

    L.append("## 3. 检验提示（分别列出）")
    L.append("")
    seed_issues = [w for w in bundle.warnings if w["code"] in
                   ("duplicate", "on_background", "out_of_bounds")]
    trunc = [w for w in bundle.warnings if w["code"] == "truncated_region"]
    pend = bundle.notices
    L.append(f"### 3.1 重复种子点（{len([w for w in seed_issues if w['code']=='duplicate'])}）")
    if seed_issues:
        rows = [[w.get("seed_id"), w.get("x"), w.get("y"), w.get("duplicate_of") or "", w["message"]]
                for w in seed_issues if w["code"] == "duplicate"]
        L.append(_md_table(["种子", "x", "y", "重复于", "说明"], rows) if rows else "无")
    else:
        L.append("无。")
    L.append("")
    L.append(f"### 3.2 落在背景/孔洞的种子（{len([w for w in seed_issues if w['code']=='on_background'])}）")
    rows = [[w.get("seed_id"), w.get("x"), w.get("y"), w["message"]]
            for w in seed_issues if w["code"] == "on_background"]
    L.append(_md_table(["种子", "x", "y", "说明"], rows) if rows else "无。")
    L.append("")
    L.append(f"### 3.3 越界种子（{len([w for w in seed_issues if w['code']=='out_of_bounds'])}）")
    rows = [[w.get("seed_id"), w.get("x"), w.get("y"), w["message"]]
            for w in seed_issues if w["code"] == "out_of_bounds"]
    L.append(_md_table(["种子", "x", "y", "说明"], rows) if rows else "无。")
    L.append("")
    L.append(f"### 3.4 贴图边截断区域（{len(trunc)}）")
    rows = [[w.get("label_id"), w.get("component_id"), "/".join(w.get("edges", [])), w["message"]]
            for w in trunc]
    L.append(_md_table(["标签", "连通区", "触及边", "说明"], rows) if rows else "无。")
    L.append("")
    L.append(f"### 3.5 待确认连通区（{len(pend)}）")
    rows = [[n.get("component_id"), n.get("label_id"), n.get("area_px"), n["message"]] for n in pend]
    L.append(_md_table(["连通区", "标签", "面积 px", "说明"], rows) if rows else "无。")
    L.append("")

    L.append("## 4. 种子来历与原图坐标")
    L.append("")
    rows = [[s.seed_id, f"{s.x:g}", f"{s.y:g}", s.source, s.origin, s.status,
             s.component_id or "", s.duplicate_of or ""] for s in bundle.seeds]
    L.append(_md_table(["种子ID", "x", "y", "来历类型", "来源", "状态", "连通区", "重复于"], rows))
    L.append("")

    L.append("## 5. 区域面积与等效直径")
    L.append("")
    rows = []
    for r in region_rows(bundle):
        rows.append([
            r["label_id"], r["status"], r["component_id"], r["seed_ids"] or "—",
            r["area_px"], r["area_calibrated"], r["cal_unit"],
            r["eq_diameter_px"], r["eq_diameter_calibrated"],
            f"({r['centroid_x_px']},{r['centroid_y_px']})",
            "是" if r["truncated"] == "true" else "",
            r["neighbor_labels"] or "—",
        ])
    L.append(_md_table(
        ["标签", "状态", "连通区", "种子", "面积px", f"面积({cal.area_unit})",
         "单位", "当量径px", f"当量径({cal.unit})", "质心(px)", "截断", "邻区标签"], rows))
    L.append("")

    L.append("## 6. 邻区标签关系（4 邻接）")
    L.append("")
    adj_rows = [[lab, ", ".join(str(n) for n in ns) if ns else "（无标签邻居，仅邻背景）"]
                for lab, ns in report["adjacency"].items()]
    L.append(_md_table(["标签", "相邻标签"], adj_rows) if adj_rows else "无标签区域。")
    L.append("")

    if bundle.lineage_chain:
        L.append("## 7. 操作谱系")
        L.append("")
        chain_rows = []
        for i, op in enumerate(bundle.lineage_chain, 1):
            chain_rows.append([i, op.get("op"), op.get("parent_run", ""),
                               json.dumps({k: v for k, v in op.items()
                                           if k not in ("op", "parent_run")},
                                          ensure_ascii=False)[:300]])
        L.append(_md_table(["步", "操作", "父运行", "参数"], chain_rows))
        L.append("")

    L.append("## 8. 产物文件")
    L.append("")
    L.append("- `labels.png`：16 位灰度标签图，与原图同尺寸同坐标；像素值即标签号，0 为背景/孔洞")
    L.append("- `labels_color.png`：标签彩色预览（待确认区域为橙色斜纹）")
    L.append("- `boundaries.png`：覆在灰度原图上的边界（红=区域分界，绿=前景外轮廓）、"
             "种子标记（蓝十字=人工，黄点=自动，紫叉=无效/重复）、标签号与比例尺")
    L.append("- `metrics.csv`：面积、等效直径、质心、包围盒、截断标记、邻区标签")
    L.append("- `seeds.csv` / `report.json`：种子来历坐标与全部机器可读结果")
    L.append("- `inputs/`：本次运行使用的输入副本与标定，保证可复现")
    L.append("")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(L))


def write_compare_outputs(comparison: Dict[str, Any], md_path: str,
                          json_path: str) -> None:
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(comparison, f, ensure_ascii=False, indent=2)
        f.write("\n")
    a, b, d = comparison["a_summary"], comparison["b_summary"], comparison["delta"]
    L: List[str] = ["# 修改局部种子前后对照", ""]
    L.append(f"- 前（A）：`{comparison['a_dir']}`")
    L.append(f"- 后（B）：`{comparison['b_dir']}`")
    L.append(f"- 图像：{comparison['width']} × {comparison['height']}")
    L.append("")
    L.append("## 1. 总量对照")
    L.append("")
    L.append(_md_table(
        ["指标", "修改前 A", "修改后 B", "变化 B-A"],
        [
            ["区域（标签）总数", a["n_labels"], b["n_labels"], d["n_labels"]],
            ["已分配区域数", a["n_allocated"], b["n_allocated"], d["n_allocated"]],
            ["待确认区域数", a["n_pending"], b["n_pending"], d["n_pending"]],
            ["前景面积 px", a["foreground_px"], b["foreground_px"], d["foreground_px"]],
            ["已分配面积 px", a["allocated_px"], b["allocated_px"], d["allocated_px"]],
            ["待确认面积 px", a["pending_px"], b["pending_px"], d["pending_px"]],
            [f"已分配面积({a['unit']}^2)",
             round(a["allocated_area_unit2"], 4), round(b["allocated_area_unit2"], 4),
             d["allocated_area_unit2"]],
        ]))
    L.append("")
    L.append("> 前景遮罩不变时，前景总面积与对账合计必须不变；变化的只是区域归属与统计量。")
    L.append("")
    ev = comparison["events"]
    L.append("## 2. 结构事件")
    L.append("")
    L.append(f"- 分裂（一个旧标签 → 多个新标签）：{len(ev['splits'])} 组")
    for s in ev["splits"]:
        L.append(f"  - 旧标签 {s['a_label']}（{s['a_area_px']} px）→ 新标签 {s['b_labels']}")
    L.append(f"- 合并（多个旧标签 → 一个新标签）：{len(ev['merges'])} 组")
    for m in ev["merges"]:
        L.append(f"  - 旧标签 {m['a_labels']} → 新标签 {m['b_label']}（{m['b_area_px']} px）")
    L.append(f"- 新增标签：{ev['new_labels'] or '无'}")
    L.append(f"- 退役标签：{ev['retired_labels'] or '无'}")
    L.append("")
    L.append("## 3. 标签空间匹配与面积变化")
    L.append("")
    rows = []
    for m in comparison["matches"]:
        rows.append([
            m["b_label"], m["a_label"] if m["a_label"] is not None else "—",
            m["relation"], m["overlap_px"],
            m["a_area_px"] if m["a_area_px"] is not None else "—",
            m["b_area_px"], m["area_delta_px"],
        ])
    L.append(_md_table(["新标签B", "旧标签A", "关系", "重叠px", "A面积px", "B面积px", "面积差"], rows))
    L.append("")
    L.append("## 4. 邻区标签变化")
    L.append("")
    if comparison["adjacency_diff"]:
        rows = [[x["a_label"], x["b_label"],
                 ", ".join(map(str, x["neighbors_before"])) or "（无）",
                 ", ".join(map(str, x["neighbors_after"])) or "（无）",
                 ", ".join(map(str, x["added"])) or "—",
                 ", ".join(map(str, x["removed"])) or "—"]
                for x in comparison["adjacency_diff"]]
        L.append(_md_table(["旧标签A", "新标签B", "邻区A(前)", "邻区B(后)", "新增邻区", "消失邻区"], rows))
    else:
        L.append("各匹配标签的邻接关系没有变化。")
    L.append("")
    L.append("## 5. 两侧完整邻接表")
    L.append("")
    L.append("**修改前 A**")
    L.append("")
    L.append(_md_table(["标签", "邻区标签"],
                       [[k, ", ".join(map(str, v)) or "（无）"]
                        for k, v in sorted(comparison["adjacency_a"].items(), key=lambda kv: int(kv[0]))]))
    L.append("")
    L.append("**修改后 B**")
    L.append("")
    L.append(_md_table(["标签", "邻区标签"],
                       [[k, ", ".join(map(str, v)) or "（无）"]
                        for k, v in sorted(comparison["adjacency_b"].items(), key=lambda kv: int(kv[0]))]))
    L.append("")
    with open(md_path, "w", encoding="utf-8") as f:
        f.write("\n".join(L))


def write_run(bundle: RunBundle, out_dir: str,
              gray_src: str = "", mask_src: str = "",
              seed_src: str = "") -> str:
    """落盘整个 run 目录，返回 report.json 路径。"""
    os.makedirs(out_dir, exist_ok=True)
    in_dir = os.path.join(out_dir, "inputs")
    os.makedirs(in_dir, exist_ok=True)
    # 标签图（16 位）
    write_gray16(os.path.join(out_dir, "labels.png"), bundle.w, bundle.h,
                 bundle.label_map, text={"grainmeter": "labels", "version": bundle.tool_version})
    # 彩色预览
    render_labels_color(bundle.label_map, bundle.w, bundle.h,
                        os.path.join(out_dir, "labels_color.png"),
                        pending_labels=bundle.pending_labels())
    # 边界叠加
    render_boundaries_overlay(
        bundle.gray, bundle.w, bundle.h, bundle.label_map, bundle.stats,
        bundle.seeds, bundle.cal, os.path.join(out_dir, "boundaries.png"),
        pending_labels=bundle.pending_labels())
    # 表格
    write_metrics_csv(bundle, os.path.join(out_dir, "metrics.csv"))
    write_seeds_csv(bundle, os.path.join(out_dir, "seeds.csv"))
    with open(os.path.join(out_dir, "calibration.json"), "w", encoding="utf-8") as f:
        json.dump(bundle.cal.to_dict(), f, ensure_ascii=False, indent=2)
    # 输入副本
    if gray_src and os.path.isfile(gray_src):
        shutil.copyfile(gray_src, os.path.join(in_dir, "gray.png"))
    if mask_src and os.path.isfile(mask_src):
        shutil.copyfile(mask_src, os.path.join(in_dir, "mask.png"))
    if seed_src and os.path.isfile(seed_src):
        shutil.copyfile(seed_src, os.path.join(in_dir, "seeds_input" + os.path.splitext(seed_src)[1]))
    rep = write_report_json(bundle, os.path.join(out_dir, "report.json"), out_dir)
    write_report_md(bundle, os.path.join(out_dir, "report.md"), rep)
    return os.path.join(out_dir, "report.json")
