"""批处理：多条独立任务可共用同一源片，单条失败不影响其他成品。"""
from __future__ import annotations

import json

from .core import CropError, build_plan, make_preview, plan_report, run_crop
from .probe import ProbeError, UnsupportedTransform, probe


def run_task(task: dict, info_cache: dict) -> dict:
    src = task["src"]
    out = task.get("out")
    result = {"id": task.get("id"), "src": src, "out": out}
    try:
        if src not in info_cache:
            info_cache[src] = probe(src)
        info = info_cache[src]
        plan = build_plan(info, task["rect"],
                          mode=task.get("mode", "intersect"),
                          pad_color=task.get("pad_color", "black"))
        if task.get("preview"):
            make_preview(plan, task["preview"], time=task.get("time"))
        if out:
            run_crop(plan, out)
        result["status"] = "ok"
        result["report"] = plan_report(plan, out_path=out)
    except (CropError, ProbeError, UnsupportedTransform, KeyError, OSError) as e:
        result["status"] = "error"
        result["error"] = str(e)
    return result


def run_batch(tasks_path: str, report_path: str | None = None) -> tuple[list[dict], bool]:
    with open(tasks_path, encoding="utf-8") as f:
        spec = json.load(f)
    tasks = spec["tasks"] if isinstance(spec, dict) else spec
    info_cache: dict = {}
    results = [run_task(t, info_cache) for t in tasks]
    ok = all(r["status"] == "ok" for r in results)
    if report_path:
        with open(report_path, "w", encoding="utf-8") as f:
            json.dump({"tasks": results, "all_ok": ok}, f,
                      ensure_ascii=False, indent=2)
    return results, ok
