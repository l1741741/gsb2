"""残差/质量报告的 CSV 与 JSON 写出。"""
from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Any, Iterable


def write_json(path: str | Path, payload: Any) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(payload, ensure_ascii=False, indent=2,
                            default=_json_default), encoding="utf-8")
    return p


def _json_default(obj: Any) -> Any:
    if hasattr(obj, "to_dict"):
        return obj.to_dict()
    if isinstance(obj, Path):
        return str(obj)
    if hasattr(obj, "item"):  # numpy scalar
        return obj.item()
    raise TypeError(f"不可 JSON 序列化的对象: {type(obj)!r}")


CSV_COLUMNS = [
    "image", "chart_id", "patch_id", "name", "role", "usable",
    "reasons", "warnings",
    "rect_x", "rect_y", "rect_w", "rect_h",
    "roi_x0", "roi_y0", "roi_x1", "roi_y1", "n_pixels",
    "obs_r", "obs_g", "obs_b",
    "mean_r", "mean_g", "mean_b",
    "corr_r", "corr_g", "corr_b",
    "ref_r", "ref_g", "ref_b",
    "err_r", "err_g", "err_b", "rgb_rmse_patch",
    "de76", "de2000",
    "hard_clip_frac", "near_clip_frac", "bright_neutral_frac",
    "std_luma", "median_luma",
]


def write_patch_csv(path: str | Path, rows: Iterable[dict[str, Any]]) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    rows = list(rows)
    with p.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=CSV_COLUMNS,
                                extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            flat = _flatten_row(row)
            writer.writerow({k: flat.get(k, "") for k in CSV_COLUMNS})
    return p


def _flatten_row(row: dict[str, Any]) -> dict[str, Any]:
    flat: dict[str, Any] = {}
    for key, value in row.items():
        if key in ("reasons", "warnings") and isinstance(value, (list, tuple)):
            flat[key] = ";".join(str(v) for v in value)
        elif isinstance(value, (list, tuple)) and value and isinstance(value[0], (int, float)):
            for i, suffix in enumerate(("r", "g", "b")):
                if key.endswith("_rgb") and len(value) == 3:
                    base = key[:-4]
                    flat[f"{base}_{suffix}"] = _num(value[i])
                elif key in ("obs", "corr", "ref", "err", "mean"):
                    flat[f"{key}_{suffix}"] = _num(value[i])
                else:
                    flat[key] = ";".join(str(v) for v in value)
        else:
            flat[key] = _num(value) if isinstance(value, float) else value
    # 矩形/ROI 展开
    rect = row.get("rect")
    if isinstance(rect, (list, tuple)) and len(rect) == 4:
        for name, v in zip(("rect_x", "rect_y", "rect_w", "rect_h"), rect):
            flat[name] = v
    box = row.get("used_box")
    if isinstance(box, (list, tuple)) and len(box) == 4:
        for name, v in zip(("roi_x0", "roi_y0", "roi_x1", "roi_y1"), box):
            flat[name] = v
    return flat


def _num(v: float) -> float | int:
    if isinstance(v, float):
        return round(v, 4)
    return v


def write_summary_csv(path: str | Path, rows: list[dict[str, Any]],
                      columns: list[str] | None = None) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    if columns is None:
        keys: list[str] = []
        for r in rows:
            for k in r:
                if k not in keys:
                    keys.append(k)
        columns = keys
    with p.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=columns, extrasaction="ignore")
        writer.writeheader()
        for r in rows:
            out = {}
            for k in columns:
                v = r.get(k, "")
                if isinstance(v, (list, tuple)):
                    v = ";".join(str(x) for x in v)
                if isinstance(v, float):
                    v = round(v, 4)
                if isinstance(v, bool):
                    v = str(v).lower()
                out[k] = v
            writer.writerow(out)
    return p
