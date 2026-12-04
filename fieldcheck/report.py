"""同一文件多个检查区间的汇总：分类分桶、定位推荐不一致的区间。"""

from __future__ import annotations

import os
from datetime import datetime
from typing import Any

from . import __version__
from .html_report import render_report_markdown, write_json
from .pipeline import output_root
from .probe import VideoInfo, constant_rate_warning


def build_report(info: VideoInfo, results: list[dict[str, Any]]) -> dict[str, Any]:
    intervals = []
    bucket_tff: list[dict[str, Any]] = []
    bucket_bff: list[dict[str, Any]] = []
    bucket_static: list[dict[str, Any]] = []
    bucket_cut: list[dict[str, Any]] = []
    bucket_ambiguous: list[dict[str, Any]] = []
    bucket_oor: list[dict[str, Any]] = []
    bucket_empty: list[dict[str, Any]] = []

    opinions: list[dict[str, str]] = []  # 区间级明确推荐
    internal_conflicts: list[dict[str, Any]] = []

    for res in results:
        ri = res.get("resolved", {})
        an = res.get("analysis")
        entry = {
            "id": res["id"],
            "dir": res.get("dir"),
            "resolved": ri,
            "actual_frames": res.get("actual_frames", 0),
            "analysis": an,
        }
        intervals.append(entry)
        spec = ri.get("spec", "")
        status = ri.get("status")

        if status in ("out_of_range",):
            bucket_oor.append({"id": res["id"], "spec": spec, "note": ri.get("reason", "")})
            continue
        if status in ("empty", "invalid"):
            bucket_empty.append({"id": res["id"], "spec": spec,
                                 "note": ri.get("reason", status)})
            continue
        if not an:
            bucket_empty.append({"id": res["id"], "spec": spec,
                                 "note": ri.get("reason", "无分析结果")})
            continue

        cat = an.get("category")
        order = an.get("recommended_order")
        conf = an.get("confidence")
        note = "；".join(an.get("reasons", [])[:2])
        if cat == "recommend_tff":
            bucket_tff.append({"id": res["id"], "spec": spec, "confidence": conf, "note": note})
            opinions.append({"id": res["id"], "order": "tff", "confidence": conf or "low"})
        elif cat == "recommend_bff":
            bucket_bff.append({"id": res["id"], "spec": spec, "confidence": conf, "note": note})
            opinions.append({"id": res["id"], "order": "bff", "confidence": conf or "low"})
        elif cat == "static":
            bucket_static.append({"id": res["id"], "spec": spec, "note": note})
        elif cat == "scene_cut":
            cuts = an.get("cuts", [])
            bucket_cut.append({"id": res["id"], "spec": spec,
                               "note": f"{len(cuts)} 处切换；" + note})
            # 段内各干净段的意见可能相反
            run_orders = [r.get("recommended_order") for r in an.get("runs", [])
                          if r.get("recommended_order")]
            if {"tff", "bff"}.issubset(set(run_orders)):
                internal_conflicts.append({
                    "interval_id": res["id"], "spec": spec,
                    "detail": "同一含切换区间内的不同干净段给出了相反场序，"
                              "应按切换分段确认，不能对整个区间取一个顺序",
                    "run_orders": run_orders,
                })
            for r in an.get("runs", []):
                if r.get("recommended_order"):
                    opinions.append({"id": f"{res['id']}#run{r['r0']}",
                                     "order": r["recommended_order"],
                                     "confidence": r.get("confidence") or "low",
                                     "parent": res["id"]})
        elif cat == "ambiguous":
            bucket_ambiguous.append({"id": res["id"], "spec": spec, "note": note})

    disagreements: list[dict[str, Any]] = []
    # 只比较区间主意见（不带 #run 后缀的），定位“不同区间意见不一致”
    primary = [o for o in opinions if "#" not in o["id"]]
    for i in range(len(primary)):
        for j in range(i + 1, len(primary)):
            a, b = primary[i], primary[j]
            if a["order"] != b["order"]:
                disagreements.append({
                    "interval_a": a["id"], "order_a": a["order"],
                    "interval_b": b["id"], "order_b": b["order"],
                    "confidence_a": a["confidence"], "confidence_b": b["confidence"],
                    "detail": f"区间 {a['id']} 运动证据指向 {a['order'].upper()}，"
                              f"区间 {b['id']} 指向 {b['order'].upper()}；"
                              "这是同一文件不同片段的真实场序差异（或其中一段判定不可靠），"
                              "请逐段打开 compare.html 人工核对后分别导出，"
                              "不要用片头标记给整片统一场序",
                })

    report = {
        "tool": "fieldcheck",
        "tool_version": __version__,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "file": os.path.abspath(info.path),
        "probe": info.to_dict(),
        "rate_warning": constant_rate_warning(info),
        "hint_policy": "ffprobe field_order 标记仅记录，未参与任何区间判定",
        "intervals": intervals,
        "summary": {
            "total_intervals": len(results),
            "analyzed": sum(1 for r in results if r.get("analysis")),
            "recommendations_tff": [o["id"] for o in primary if o["order"] == "tff"],
            "recommendations_bff": [o["id"] for o in primary if o["order"] == "bff"],
            "disagreements": disagreements,
            "internal_conflicts": internal_conflicts,
            "bucket_tff": bucket_tff,
            "bucket_bff": bucket_bff,
            "bucket_static": bucket_static,
            "bucket_scene_cut": bucket_cut,
            "bucket_ambiguous": bucket_ambiguous,
            "bucket_out_of_range": bucket_oor,
            "bucket_empty": bucket_empty,
        },
    }
    return report


def write_report_files(report: dict[str, Any], out_dir: str, info: VideoInfo) -> tuple[str, str]:
    root = output_root(out_dir, info)
    os.makedirs(root, exist_ok=True)
    json_path = os.path.join(root, "report.json")
    md_path = os.path.join(root, "report.md")
    write_json(json_path, report)
    with open(md_path, "w", encoding="utf-8") as fh:
        fh.write(render_report_markdown(report))
    return json_path, md_path


def print_report_summary(report: dict[str, Any], log=print) -> None:
    s = report["summary"]
    log("=" * 72)
    log(f"报告：{report['file']}")
    log(f"区间 {s['total_intervals']} 个，完成分析 {s['analyzed']} 个；"
        f"TFF 意见 {len(s['recommendations_tff'])}，BFF 意见 {len(s['recommendations_bff'])}")
    for it in report["intervals"]:
        an = it.get("analysis")
        ri = it.get("resolved", {})
        if an:
            log(f"  - {it['id']:<12} {ri.get('spec',''):<14} "
                f"{an.get('category_label_zh','')} 推荐={an.get('recommended_order') or '-'} "
                f"置信={an.get('confidence') or '-'} 帧数={it.get('actual_frames')}")
        else:
            log(f"  - {it['id']:<12} {ri.get('spec',''):<14} "
                f"[未取样 {ri.get('status')}] {ri.get('reason','')}")
    if s["disagreements"]:
        log("")
        log("⚠️ 发现区间间场序意见不一致：")
        for d in s["disagreements"]:
            log(f"  * {d['interval_a']}={d['order_a'].upper()}  vs  "
                f"{d['interval_b']}={d['order_b'].upper()}")
    if s["internal_conflicts"]:
        log("⚠️ 含切换区间内部存在相反段意见：")
        for c in s["internal_conflicts"]:
            log(f"  * {c['interval_id']}: {c['run_orders']}")
    for key, title in (("bucket_static", "静止单列"), ("bucket_scene_cut", "切换单列"),
                       ("bucket_ambiguous", "无法判定单列"),
                       ("bucket_out_of_range", "超出片尾"), ("bucket_empty", "空区间")):
        items = s.get(key, [])
        if items:
            log(f"  [{title}] " + ", ".join(i["id"] for i in items))
    log("=" * 72)
