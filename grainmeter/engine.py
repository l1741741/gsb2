"""分粒计量引擎：从种子到标签图/统计，以及合并、补种子重分、前后对照。

设计要点：
- 一次完整 run 对全部连通区做确定性分割，标签号按 (连通区扫描序, 种子登记序) 规范编号。
- merge / add-seed 基于上一次 run 的标签图做**局部补丁**：只重算受影响的一个连通区，
  其他连通区的标签像素逐字节保持不变；新区域复用旧标签号或分配 max+1 新号。
- compare 对任意两个 run 目录做数量/面积/邻区标签对照。
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import __version__
from .geom import (Component, edt_squared_to_background, label_components,
                   watershed_component, adjacency)
from .metrics import Calibration, compute_region_stats, reconciliation
from .model import RunBundle
from .pngcodec import read_png
from .seeds import (Seed, SeedIssue, STATUS_USED, STATUS_DUPLICATE,
                    STATUS_ON_BACKGROUND, STATUS_OUT_OF_BOUNDS, round_pixel,
                    validate_seeds)


class EngineError(Exception):
    def __init__(self, message: str, code: str = "engine_error", exit_code: int = 2):
        super().__init__(message)
        self.code = code
        self.exit_code = exit_code


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_gray_and_mask(gray_path: str, mask_path: str
                       ) -> Tuple[bytearray, bytearray, int, int, Dict[str, str]]:
    gimg = read_png(gray_path)
    mimg = read_png(mask_path)
    if gimg.width != mimg.width or gimg.height != mimg.height:
        raise EngineError(
            f"灰度图与前景图尺寸不一致: {gray_path}={gimg.width}x{gimg.height}, "
            f"{mask_path}={mimg.width}x{mimg.height}", code="size_mismatch")
    w, h = gimg.width, gimg.height
    gray = gimg.gray8()
    mraw = mimg.gray8()
    mask = bytearray(w * h)
    for i, v in enumerate(mraw):
        mask[i] = 1 if v >= 128 else 0
    hashes = {"gray_sha256": sha256_file(gray_path), "mask_sha256": sha256_file(mask_path)}
    return gray, mask, w, h, hashes


def read_label_map(path: str, w: Optional[int] = None, h: Optional[int] = None) -> List[int]:
    img = read_png(path)
    if w is not None and (img.width != w or img.height != h):
        raise EngineError(f"标签图尺寸与输入不一致: {path}")
    if img.color_type == 0 and img.bit_depth == 16:
        d = img.data
        return [(d[2 * i] << 8) | d[2 * i + 1] for i in range(img.width * img.height)]
    g = img.gray8()
    return list(g)


def warnings_from_seeds(seeds: Sequence[Seed]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for s in seeds:
        if s.status == STATUS_USED:
            continue
        code = s.status
        out.append({
            "code": code,
            "severity": "warning",
            "message": s.reason or f"种子 {s.seed_id} 未被使用（{s.status}）",
            "seed_id": s.seed_id,
            "x": s.x, "y": s.y,
            "duplicate_of": s.duplicate_of,
        })
    return out


def build_bundle(gray: bytearray, mask: bytearray, w: int, h: int,
                 cal: Calibration, seeds: List[Seed],
                 params: Dict[str, Any],
                 source_paths: Optional[Dict[str, str]] = None,
                 hashes: Optional[Dict[str, str]] = None,
                 lineage: Optional[Dict[str, Any]] = None,
                 lineage_chain: Optional[List[Dict[str, Any]]] = None) -> RunBundle:
    """从已登记种子构建完整 run bundle（规范全量分割）。"""
    comp_of, components = label_components(mask, w, h)
    dist2 = edt_squared_to_background(mask, w, h)
    issues = validate_seeds(seeds, mask, w, h, comp_of)

    label_map = [0] * (w * h)
    region_meta: Dict[int, Dict[str, Any]] = {}
    notices: List[Dict[str, Any]] = []
    next_label = 1

    for comp in components:
        cid = comp.component_id
        used = [s for s in seeds if s.status == STATUS_USED and s.component_id == cid]
        used.sort(key=lambda s: s.basin_key or 0)
        if not used:
            for p in comp.pixels:
                label_map[p] = next_label
            region_meta[next_label] = {
                "label_id": next_label, "status": "pending",
                "component_id": cid, "seed_ids": [], "seed_sources": [],
            }
            notices.append({
                "code": "pending_component", "severity": "notice",
                "message": f"连通区 {cid}（{comp.area} px）没有可信种子，整体留为待确认区域 {next_label}",
                "component_id": cid, "label_id": next_label, "area_px": comp.area,
            })
            next_label += 1
            continue

        owners = watershed_component(
            mask, w, h, comp,
            [(s.px, s.py, s.basin_key) for s in used], dist2)
        key_to_label: Dict[int, int] = {}
        for s in used:
            key_to_label[s.basin_key] = next_label
            region_meta[next_label] = {
                "label_id": next_label, "status": "allocated",
                "component_id": cid, "seed_ids": [s.seed_id],
                "seed_sources": [s.source],
            }
            next_label += 1
        for p, key in owners:
            label_map[p] = key_to_label[key]

    stats = compute_region_stats(label_map, w, h)
    # 给 stats 挂 w/h 供截断提示
    for st in stats.values():
        st._w = w  # type: ignore[attr-defined]
        st._h = h  # type: ignore[attr-defined]
    recon = reconciliation(mask, label_map)
    if recon["unlabeled_foreground_px"] != 0 or recon["label_on_background_px"] != 0:
        raise EngineError(
            f"分割覆盖不变量失败: {recon}", code="coverage_invariant")

    warnings = warnings_from_seeds(seeds)
    warnings += truncated_warnings_with_dims(stats, region_meta, w, h)

    return RunBundle(
        gray=gray, mask=mask, w=w, h=h, cal=cal, seeds=seeds, issues=issues,
        comp_of=comp_of, components=components, dist2=dist2,
        label_map=label_map, region_meta=region_meta, stats=stats, recon=recon,
        warnings=warnings, notices=notices, lineage=lineage,
        lineage_chain=lineage_chain or ([lineage] if lineage else []),
        params=params, hashes=hashes or {}, source_paths=source_paths or {},
        tool_version=__version__,
    )


def truncated_warnings_with_dims(stats: Dict[int, Any], meta: Dict[int, Dict[str, Any]],
                                 w: int, h: int) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for lab, st in sorted(stats.items()):
        x0, y0, x1, y1 = st.bbox
        if not (x0 == 0 or y0 == 0 or x1 == w - 1 or y1 == h - 1):
            continue
        m = meta.get(lab, {})
        edges = []
        if x0 == 0: edges.append("左")
        if y0 == 0: edges.append("上")
        if x1 == w - 1: edges.append("右")
        if y1 == h - 1: edges.append("下")
        out.append({
            "code": "truncated_region", "severity": "warning",
            "message": f"区域 {lab}（{m.get('component_id', '?')}）触及图像{'/'.join(edges)}边，"
                       f"可能是贴图边截断颗粒，面积仅为可见部分",
            "label_id": lab, "component_id": m.get("component_id"), "edges": edges,
        })
    return out


@dataclass
class RunState:
    run_dir: str
    report: Dict[str, Any]
    label_map: List[int]
    gray: bytearray
    mask: bytearray
    w: int
    h: int
    cal: Calibration
    seeds: List[Seed]


def load_run_state(run_dir: str) -> RunState:
    report_path = os.path.join(run_dir, "report.json")
    if not os.path.isfile(report_path):
        raise EngineError(f"找不到 run 报告 {report_path}，请先用 run 生成", code="no_run")
    with open(report_path, "r", encoding="utf-8") as f:
        report = json.load(f)
    w, h = report["width"], report["height"]
    label_map = read_label_map(os.path.join(run_dir, "labels.png"), w, h)
    # 输入优先取 run 内自包含副本
    in_dir = os.path.join(run_dir, "inputs")
    gray_path = os.path.join(in_dir, "gray.png") if os.path.exists(os.path.join(in_dir, "gray.png")) \
        else report["inputs"]["gray"]
    mask_path = os.path.join(in_dir, "mask.png") if os.path.exists(os.path.join(in_dir, "mask.png")) \
        else report["inputs"]["mask"]
    gray_img = read_png(gray_path)
    gray = gray_img.gray8()
    mraw = read_png(mask_path).gray8()
    mask = bytearray(w * h)
    for i, v in enumerate(mraw):
        mask[i] = 1 if v >= 128 else 0
    cal = Calibration.from_dict(report.get("calibration"))
    seeds = [Seed(**d) for d in report.get("seeds", [])]
    return RunState(run_dir=os.path.abspath(run_dir), report=report, label_map=label_map,
                    gray=gray, mask=mask, w=w, h=h, cal=cal, seeds=seeds)


def _finalize_patch(state: RunState, new_map: List[int], seeds: List[Seed],
                    region_meta: Dict[int, Dict[str, Any]],
                    op: Dict[str, Any], chain: List[Dict[str, Any]],
                    params: Dict[str, Any]) -> RunBundle:
    stats = compute_region_stats(new_map, state.w, state.h)
    recon = reconciliation(state.mask, new_map)
    if recon["unlabeled_foreground_px"] != 0 or recon["label_on_background_px"] != 0:
        raise EngineError(f"补丁后覆盖不变量失败: {recon}", code="coverage_invariant")
    # 只保留图中仍存在的标签元数据
    region_meta = {lab: m for lab, m in region_meta.items() if lab in stats}
    warnings = warnings_from_seeds(seeds) + truncated_warnings_with_dims(
        stats, region_meta, state.w, state.h)
    notices: List[Dict[str, Any]] = []
    for lab, m in sorted(region_meta.items()):
        if m.get("status") == "pending":
            notices.append({
                "code": "pending_component", "severity": "notice",
                "message": f"连通区 {m['component_id']} 仍为待确认区域 {lab}",
                "component_id": m["component_id"], "label_id": lab,
                "area_px": stats[lab].area_px,
            })
    old_report = state.report
    # 遮罩未变，连通区结构与父运行一致；重新计算以便报告给出正确的连通区计数
    comp_of, components = label_components(state.mask, state.w, state.h)
    return RunBundle(
        gray=state.gray, mask=state.mask, w=state.w, h=state.h, cal=state.cal,
        seeds=seeds, issues=[], comp_of=comp_of, components=components, dist2=[],
        label_map=new_map, region_meta=region_meta, stats=stats, recon=recon,
        warnings=warnings, notices=notices, lineage=op, lineage_chain=chain,
        params=params or old_report.get("parameters", {}),
        hashes=old_report.get("hashes", {}),
        source_paths={"gray": old_report["inputs"]["gray"], "mask": old_report["inputs"]["mask"]},
        tool_version=__version__,
    )


def _region_meta_list(report: Dict[str, Any]) -> List[Dict[str, Any]]:
    """从报告取结构化区域元数据（seed_ids 为列表）；兼容只有 CSV 行的旧报告。"""
    raw = report.get("region_meta")
    if raw:
        return [dict(m) for m in raw]
    out: List[Dict[str, Any]] = []
    for r in report.get("regions", []):
        def split(k: str) -> List[str]:
            return [x for x in str(r.get(k, "") or "").split(";") if x]
        out.append({
            "label_id": r["label_id"], "status": r.get("status", "allocated"),
            "component_id": r.get("component_id", ""),
            "seed_ids": split("seed_ids"), "seed_sources": split("seed_sources"),
        })
    return out


def apply_merge(state: RunState, label_a: int, label_b: int) -> RunBundle:
    lm = state.label_map
    present = set(lm) - {0}
    if label_a not in present or label_b not in present:
        raise EngineError(f"标签 {label_a} 或 {label_b} 不存在于 {state.run_dir}/labels.png",
                          code="label_not_found")
    if label_a == label_b:
        raise EngineError("不能合并同一个标签", code="same_label")
    meta_by_label = {m["label_id"]: m for m in _region_meta_list(state.report)}
    ma, mb = meta_by_label.get(label_a), meta_by_label.get(label_b)
    if not ma or not mb:
        raise EngineError("报告中缺少区域元数据，无法合并", code="bad_run")
    if ma["component_id"] != mb["component_id"]:
        raise EngineError(
            f"标签 {label_a}（{ma['component_id']}）与 {label_b}（{mb['component_id']}）"
            f"属于不同前景连通区，不能合并；如需跨区请分别处理",
            code="merge_cross_component")
    keep, retired = sorted((label_a, label_b))
    new_map = [keep if v == retired else v for v in lm]

    meta: Dict[int, Dict[str, Any]] = {m["label_id"]: dict(m) for m in _region_meta_list(state.report)}
    mk, mr = meta[keep], meta[retired]
    seed_ids: List[str] = list(mk.get("seed_ids", []))
    for sid in mr.get("seed_ids", []):
        if sid not in seed_ids:
            seed_ids.append(sid)
    seed_by_id = {s.seed_id: s for s in state.seeds}
    sources = [seed_by_id[sid].source for sid in seed_ids if sid in seed_by_id]
    mk["seed_ids"] = seed_ids
    mk["seed_sources"] = sources
    mk["status"] = "pending" if (mk.get("status") == "pending" and mr.get("status") == "pending") else "allocated"
    del meta[retired]

    op = {"op": "merge_labels", "parent_run": state.run_dir,
          "label_a": label_a, "label_b": label_b, "survivor_label": keep,
          "retired_label": retired, "component_id": ma["component_id"]}
    chain = list(state.report.get("lineage_chain", [])) + [op]
    return _finalize_patch(state, new_map, list(state.seeds), meta, op, chain,
                           state.report.get("parameters", {}))


def apply_add_seed(state: RunState, x: float, y: float,
                    source: str = "manual", note: str = "") -> RunBundle:
    w, h, mask = state.w, state.h, state.mask
    px, py = round_pixel(x), round_pixel(y)
    if px < 0 or py < 0 or px >= w or py >= h:
        raise EngineError(f"种子坐标 ({x:g},{y:g}) 超出图像 {w}x{h}",
                          code=STATUS_OUT_OF_BOUNDS)
    if not mask[py * w + px]:
        raise EngineError(f"种子 ({x:g},{y:g}) 栅格化到像素 ({px},{py})，该像素在前景遮罩之外"
                          f"（背景或孔洞），请改点前景颗粒中心",
                          code=STATUS_ON_BACKGROUND)
    for s in state.seeds:
        if s.status == STATUS_USED and s.px == px and s.py == py:
            raise EngineError(f"该像素 ({px},{py}) 已有使用中的种子 {s.seed_id}，重复点无需补",
                              code=STATUS_DUPLICATE)

    comp_of, components = label_components(mask, w, h)
    cid = comp_of[py * w + px]
    comp = components[cid - 1]
    cid_str = comp.component_id

    new_key = max([s.basin_key or 0 for s in state.seeds] + [0]) + 1
    new_seed = Seed(seed_id=f"S{new_key:04d}", x=float(x), y=float(y), source=source,
                    origin="operator-add-seed", note=note, status=STATUS_USED,
                    px=px, py=py, component_id=cid_str, basin_key=new_key)
    seeds = list(state.seeds) + [new_seed]

    meta: Dict[int, Dict[str, Any]] = {m["label_id"]: dict(m)
                                       for m in _region_meta_list(state.report)}
    # 该连通区现有“组”（合并后的标签 -> 成员种子 basin_key）
    key_to_code: Dict[int, int] = {}
    for m in _region_meta_list(state.report):
        if m["component_id"] != cid_str:
            continue
        code = m["label_id"]
        for sid in m.get("seed_ids", []):
            s = next((z for z in state.seeds if z.seed_id == sid), None)
            if s is not None and s.basin_key is not None:
                key_to_code[s.basin_key] = code

    c_seeds = [s for s in seeds if s.status == STATUS_USED and s.component_id == cid_str]
    c_seeds.sort(key=lambda s: s.basin_key or 0)
    dist2 = edt_squared_to_background(mask, w, h)
    owners = watershed_component(
        mask, w, h, comp,
        [(s.px, s.py, s.basin_key) for s in c_seeds], dist2)

    new_code = max(state.label_map) + 1
    new_map = list(state.label_map)
    for p, key in owners:
        if key == new_key:
            code = new_code
        else:
            code = key_to_code.get(key)
            if code is None:
                raise EngineError(f"补种子重分时找不到 basin_key={key} 对应的旧标签",
                                  code="patch_mapping")
        new_map[p] = code

    meta[new_code] = {
        "label_id": new_code, "status": "allocated", "component_id": cid_str,
        "seed_ids": [new_seed.seed_id], "seed_sources": [source],
    }

    op = {"op": "add_seed", "parent_run": state.run_dir,
          "seed": new_seed.to_dict(), "component_id": cid_str,
          "new_label": new_code, "resegmented_pixels": comp.area}
    chain = list(state.report.get("lineage_chain", [])) + [op]
    return _finalize_patch(state, new_map, seeds, meta, op, chain,
                           state.report.get("parameters", {}))


# ---------------------------------------------------------------------------
# 前后对照
# ---------------------------------------------------------------------------

def _run_summary(report: Dict[str, Any], label_map: List[int]) -> Dict[str, Any]:
    cal = Calibration.from_dict(report.get("calibration"))
    labels = sorted(set(label_map) - {0})
    regions = report.get("regions", [])
    meta_by = {m["label_id"]: m for m in regions}
    allocated = [l for l in labels if meta_by.get(l, {}).get("status") != "pending"]
    pending = [l for l in labels if meta_by.get(l, {}).get("status") == "pending"]
    recon = report.get("reconciliation", {})
    return {
        "dir": report.get("run_dir"),
        "width": report["width"], "height": report["height"],
        "calibration": cal.to_dict(),
        "unit": cal.unit,
        "n_labels": len(labels),
        "n_allocated": len(allocated),
        "n_pending": len(pending),
        "labels": labels,
        "foreground_px": recon.get("mask_foreground_px"),
        "allocated_px": sum(r["area_px"] for r in regions if r["status"] == "allocated"),
        "pending_px": sum(r["area_px"] for r in regions if r["status"] == "pending"),
        "allocated_area_unit2": sum(r.get("area_calibrated", 0.0) for r in regions
                                     if r["status"] == "allocated"),
        "pending_area_unit2": sum(r.get("area_calibrated", 0.0) for r in regions
                                   if r["status"] == "pending"),
        "eq_diameters_unit": [r.get("eq_diameter_calibrated", 0.0) for r in regions
                              if r["status"] == "allocated"],
        "adjacency": {int(k): v for k, v in report.get("adjacency", {}).items()},
        "regions": regions,
    }


def compare_runs(a_dir: str, b_dir: str) -> Dict[str, Any]:
    ra_path = os.path.join(a_dir, "report.json")
    rb_path = os.path.join(b_dir, "report.json")
    for p in (ra_path, rb_path):
        if not os.path.isfile(p):
            raise EngineError(f"缺少报告 {p}", code="no_run")
    with open(ra_path, "r", encoding="utf-8") as f:
        ra = json.load(f)
    with open(rb_path, "r", encoding="utf-8") as f:
        rb = json.load(f)
    if ra["width"] != rb["width"] or ra["height"] != rb["height"]:
        raise EngineError("两个 run 尺寸不同，无法逐像素对照", code="compare_size")
    w, h = ra["width"], ra["height"]
    la = read_label_map(os.path.join(a_dir, "labels.png"), w, h)
    lb = read_label_map(os.path.join(b_dir, "labels.png"), w, h)

    sa = _run_summary(ra, la)
    sb = _run_summary(rb, lb)

    # 重叠计数
    overlap: Dict[Tuple[int, int], int] = {}
    for va, vb in zip(la, lb):
        if va and vb:
            k = (va, vb)
            overlap[k] = overlap.get(k, 0) + 1

    a_areas = {r["label_id"]: r["area_px"] for r in ra["regions"]}
    b_areas = {r["label_id"]: r["area_px"] for r in rb["regions"]}

    # 每个 b 标签 -> 重叠最大的 a 标签
    b_to_a: Dict[int, Tuple[int, int]] = {}
    for bl in sb["labels"]:
        best = None
        for (al, bl2), cnt in overlap.items():
            if bl2 != bl:
                continue
            if best is None or cnt > best[1] or (cnt == best[1] and al < best[0]):
                best = (al, cnt)
        if best:
            b_to_a[bl] = best
    a_to_b: Dict[int, Tuple[int, int]] = {}
    for al in sa["labels"]:
        best = None
        for (al2, bl), cnt in overlap.items():
            if al2 != al:
                continue
            if best is None or cnt > best[1] or (cnt == best[1] and bl < best[0]):
                best = (bl, cnt)
        if best:
            a_to_b[al] = best

    matches = []
    for bl in sorted(sb["labels"]):
        if bl not in b_to_a:
            matches.append({"b_label": bl, "a_label": None, "overlap_px": 0,
                            "b_area_px": b_areas.get(bl, 0), "a_area_px": None,
                            "area_delta_px": b_areas.get(bl, 0), "relation": "new"})
            continue
        al, cnt = b_to_a[bl]
        matches.append({
            "b_label": bl, "a_label": al, "overlap_px": cnt,
            "b_area_px": b_areas.get(bl, 0), "a_area_px": a_areas.get(al, 0),
            "area_delta_px": b_areas.get(bl, 0) - a_areas.get(al, 0),
            "relation": _relation(al, bl, cnt, a_areas, b_areas, overlap),
        })

    events = {"splits": [], "merges": [], "new_labels": [], "retired_labels": []}
    a_covered = set()
    for m in matches:
        if m["a_label"] is not None:
            a_covered.add(m["a_label"])
    for al in sa["labels"]:
        b_parts = [(bl, cnt) for (a2, bl), cnt in overlap.items() if a2 == al]
        b_parts.sort(key=lambda t: (-t[1], t[0]))
        if len(b_parts) >= 2 and sum(c for _, c in b_parts) > 0:
            events["splits"].append({
                "a_label": al, "a_area_px": a_areas.get(al),
                "b_labels": [bl for bl, _ in b_parts],
                "overlap": {str(bl): cnt for bl, cnt in b_parts},
            })
    for bl in sb["labels"]:
        a_parts = [(al, cnt) for (al, b2), cnt in overlap.items() if b2 == bl]
        a_parts.sort(key=lambda t: (-t[1], t[0]))
        if len(a_parts) >= 2:
            events["merges"].append({
                "b_label": bl, "b_area_px": b_areas.get(bl),
                "a_labels": [al for al, _ in a_parts],
                "overlap": {str(al): cnt for al, cnt in a_parts},
            })
    for bl in sb["labels"]:
        if bl not in b_to_a:
            events["new_labels"].append(bl)
    for al in sa["labels"]:
        if al not in a_to_b:
            events["retired_labels"].append(al)

    # 邻区标签对照（经空间匹配映射旧标签号到新标签号）
    adj_diff = []
    for al in sorted(sa["labels"]):
        if al not in a_to_b:
            continue
        bl_match = a_to_b[al][0]
        before = set(sa["adjacency"].get(str(al), sa["adjacency"].get(al, set())))
        after = set(sb["adjacency"].get(str(bl_match), sb["adjacency"].get(bl_match, set())))
        # 把 before 的旧邻号映射到 b 侧最佳匹配号
        before_mapped = set()
        for nb in before:
            if nb in a_to_b:
                before_mapped.add(a_to_b[nb][0])
            else:
                before_mapped.add(nb)
        added = sorted(after - before_mapped)
        removed = sorted(before_mapped - after)
        if added or removed or al != bl_match:
            adj_diff.append({
                "a_label": al, "b_label": bl_match,
                "neighbors_before": sorted(before),
                "neighbors_before_mapped": sorted(before_mapped),
                "neighbors_after": sorted(after),
                "added": added, "removed": removed,
            })

    def num(x):
        if isinstance(x, float):
            x = round(x, 6)
            return 0.0 if abs(x) < 1e-12 else x
        return x

    delta = {
        "n_labels": sb["n_labels"] - sa["n_labels"],
        "n_allocated": sb["n_allocated"] - sa["n_allocated"],
        "n_pending": sb["n_pending"] - sa["n_pending"],
        "foreground_px": (sb["foreground_px"] or 0) - (sa["foreground_px"] or 0),
        "allocated_px": sb["allocated_px"] - sa["allocated_px"],
        "pending_px": sb["pending_px"] - sa["pending_px"],
        "allocated_area_unit2": num(sb["allocated_area_unit2"] - sa["allocated_area_unit2"]),
        "pending_area_unit2": num(sb["pending_area_unit2"] - sa["pending_area_unit2"]),
    }
    return {
        "format": "grainmeter-compare/1",
        "a_dir": sa["dir"], "b_dir": sb["dir"],
        "width": w, "height": h,
        "a_summary": _public_summary(sa), "b_summary": _public_summary(sb),
        "delta": delta, "matches": matches, "events": events,
        "adjacency_diff": adj_diff,
        "adjacency_a": {str(k): v for k, v in sa["adjacency"].items()},
        "adjacency_b": {str(k): v for k, v in sb["adjacency"].items()},
    }


def _relation(al, bl, cnt, a_areas, b_areas, overlap) -> str:
    aa = a_areas.get(al, 0)
    ba = b_areas.get(bl, 0)
    frac_a = cnt / aa if aa else 0
    frac_b = cnt / ba if ba else 0
    # 该 a 是否还与别的 b 重叠
    other_b = sum(c for (a2, b2), c in overlap.items() if a2 == al and b2 != bl)
    other_a = sum(c for (a2, b2), c in overlap.items() if b2 == bl and a2 != al)
    if other_b > cnt * 0.05 and frac_a < 0.9:
        return "split-part"
    if other_a > cnt * 0.05 and frac_b < 0.9:
        return "merged-part"
    if frac_a > 0.98 and frac_b > 0.98:
        return "same"
    return "changed"


def _public_summary(s: Dict[str, Any]) -> Dict[str, Any]:
    return {k: s[k] for k in (
        "dir", "width", "height", "calibration", "unit", "n_labels",
        "n_allocated", "n_pending", "foreground_px", "allocated_px", "pending_px",
        "allocated_area_unit2", "pending_area_unit2", "eq_diameters_unit")}
