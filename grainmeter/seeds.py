"""人工/自动种子的载入、登记与校验。

种子坐标一律使用原图 0 基像素坐标：x 为列、y 为行，可为浮点；
栅格化到最近像素用 half-up（floor(v+0.5)），与 labels.png 下标一致。
"""

from __future__ import annotations

import csv
import json
import math
import os
from dataclasses import dataclass, field, asdict
from typing import Any, Dict, List, Optional, Sequence, Tuple

SEED_FORMAT = "grainmeter-seeds/1"

STATUS_USED = "used"
STATUS_DUPLICATE = "duplicate"
STATUS_ON_BACKGROUND = "on_background"
STATUS_OUT_OF_BOUNDS = "out_of_bounds"

SOURCE_MANUAL = "manual"
SOURCE_AUTO = "auto"


@dataclass
class Seed:
    seed_id: str
    x: float
    y: float
    source: str = SOURCE_MANUAL          # manual | auto
    origin: str = ""                     # 来历说明，如 user-file / distance-peak-cluster
    note: str = ""
    # 校验结果（运行时填充）
    status: str = STATUS_USED
    px: Optional[int] = None             # 栅格化像素列
    py: Optional[int] = None
    component_id: Optional[str] = None
    basin_key: Optional[int] = None      # 分水线堆键（= 登记序号 seq）
    duplicate_of: Optional[str] = None
    reason: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


def round_pixel(v: float) -> int:
    """half-up 取整（对负数也按“远离零方向的半值”处理，坐标场景够用且确定）。"""
    return int(math.floor(float(v) + 0.5))


def load_seed_file(path: str) -> List[Dict[str, Any]]:
    """读取种子文件，返回原始条目列表（dict 含 x,y 及可选 source/id/note/origin）。

    支持：
    - JSON：{"format":..., "seeds":[{...}]} 或直接 [...]
    - CSV：表头至少 x,y；可选列 source,note,id,origin
    """
    ext = os.path.splitext(path)[1].lower()
    if ext == ".json":
        with open(path, "r", encoding="utf-8") as f:
            obj = json.load(f)
        if isinstance(obj, dict):
            rows = obj.get("seeds", [])
        elif isinstance(obj, list):
            rows = obj
        else:
            raise ValueError(f"种子 JSON 结构无法识别: {path}")
        out: List[Dict[str, Any]] = []
        for r in rows:
            if "x" not in r or "y" not in r:
                raise ValueError(f"种子条目缺少 x/y: {r!r}")
            out.append(dict(r))
        return out
    if ext == ".csv":
        out = []
        with open(path, "r", encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            for row in reader:
                if row.get("x") is None or row.get("y") is None:
                    continue
                item: Dict[str, Any] = {
                    "x": float(row["x"]),
                    "y": float(row["y"]),
                }
                for k in ("source", "note", "id", "origin"):
                    if row.get(k):
                        item[k] = row[k]
                out.append(item)
        return out
    raise ValueError(f"不支持的种子文件格式（请用 .json 或 .csv）: {path}")


def write_seed_file(path: str, seeds: Sequence[Seed], fmt: str = "json") -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    if fmt == "json" or path.lower().endswith(".json"):
        obj = {
            "format": SEED_FORMAT,
            "seeds": [
                {
                    "seed_id": s.seed_id,
                    "x": s.x,
                    "y": s.y,
                    "source": s.source,
                    "origin": s.origin,
                    "note": s.note,
                }
                for s in seeds
            ],
        }
        with open(path, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
            f.write("\n")
    else:
        with open(path, "w", encoding="utf-8", newline="") as f:
            w = csv.writer(f)
            w.writerow(["seed_id", "x", "y", "source", "origin", "note"])
            for s in seeds:
                w.writerow([s.seed_id, s.x, s.y, s.source, s.origin, s.note])


def make_registry(raw_entries: Sequence[Dict[str, Any]],
                  auto_seeds: Optional[Sequence[Any]] = None,
                  id_prefix: str = "S") -> List[Seed]:
    """把原始条目 + 自动种子组装成带稳定编号的登记册。

    顺序即优先级：先人工（文件顺序），后自动（组件/峰序）。
    seed_id 为 S0001...；basin_key 直接用 1-based 序号，保证同输入可重复。
    auto_seeds 元素需有 x,y,component_cid（geom.AutoSeed 或同类）。
    """
    seeds: List[Seed] = []
    for i, r in enumerate(raw_entries, start=1):
        source = str(r.get("source") or SOURCE_MANUAL).lower()
        if source not in (SOURCE_MANUAL, SOURCE_AUTO):
            source = SOURCE_MANUAL
        sid = str(r.get("id") or f"{id_prefix}{i:04d}")
        seeds.append(Seed(
            seed_id=sid,
            x=float(r["x"]),
            y=float(r["y"]),
            source=source,
            origin=str(r.get("origin") or ("user-file" if source == SOURCE_MANUAL else "provided")),
            note=str(r.get("note") or ""),
        ))
    if auto_seeds:
        for j, a in enumerate(auto_seeds, start=len(seeds) + 1):
            seeds.append(Seed(
                seed_id=f"{id_prefix}{j:04d}",
                x=float(a.x), y=float(a.y),
                source=SOURCE_AUTO,
                origin=getattr(a, "origin", "distance-peak-cluster") or "distance-peak-cluster",
                note=f"自动峰簇 cid={getattr(a, 'component_cid', '?')} d2={getattr(a, 'd2', '?')}",
            ))
    for i, s in enumerate(seeds, start=1):
        s.basin_key = i
    return seeds


@dataclass
class SeedIssue:
    code: str
    message: str
    seed_id: str = ""
    x: Optional[float] = None
    y: Optional[float] = None
    duplicate_of: Optional[str] = None


def validate_seeds(seeds: Sequence[Seed], mask: Sequence[int], w: int, h: int,
                    comp_of: Sequence[int]) -> List[SeedIssue]:
    """就地填充每个 Seed 的校验状态，并返回问题清单（重复/背景/越界）。

    重复判定：栅格化到同一像素即视为重复点（含浮点坐标落入同一像素）。
    登记顺序中第一个保留 used，其余标 duplicate。
    """
    issues: List[SeedIssue] = []
    seen_pixel: Dict[Tuple[int, int], str] = {}
    for s in seeds:
        px = round_pixel(s.x)
        py = round_pixel(s.y)
        s.px, s.py = px, py
        if px < 0 or py < 0 or px >= w or py >= h:
            s.status = STATUS_OUT_OF_BOUNDS
            s.reason = f"坐标 ({s.x:g},{s.y:g}) 超出图像 {w}x{h}"
            issues.append(SeedIssue(
                code=STATUS_OUT_OF_BOUNDS, message=s.reason, seed_id=s.seed_id, x=s.x, y=s.y))
            continue
        p = py * w + px
        if not mask[p]:
            s.status = STATUS_ON_BACKGROUND
            s.reason = f"种子像素 ({px},{py}) 为前景遮罩之外（背景/孔洞）"
            issues.append(SeedIssue(
                code=STATUS_ON_BACKGROUND, message=s.reason, seed_id=s.seed_id, x=s.x, y=s.y))
            continue
        key = (px, py)
        if key in seen_pixel:
            first_id = seen_pixel[key]
            s.status = STATUS_DUPLICATE
            s.duplicate_of = first_id
            s.reason = f"与种子 {first_id} 落在同一像素 ({px},{py})，按重复点忽略"
            issues.append(SeedIssue(
                code=STATUS_DUPLICATE, message=s.reason, seed_id=s.seed_id,
                x=s.x, y=s.y, duplicate_of=first_id))
            continue
        seen_pixel[key] = s.seed_id
        s.status = STATUS_USED
        cid = comp_of[p]
        s.component_id = f"C{cid:04d}" if cid else None
    return issues


def used_seeds_for_component(seeds: Sequence[Seed], cid: int) -> List[Seed]:
    return [s for s in seeds if s.status == STATUS_USED and s.component_id == f"C{cid:04d}"]
