"""16 位 PNG 读写、坏点表与修补报告的 CSV 处理。"""

from __future__ import annotations

import csv
from pathlib import Path

import numpy as np
from PIL import Image

from .repair import RepairRecord

# 报告固定列顺序；额外列可追加在末尾。
REPORT_FIELDS = [
    "crop_row",
    "crop_col",
    "sensor_row",
    "sensor_col",
    "color",
    "original",
    "replacement",
    "status",
    "method",
    "n_references",
    "axes_used",
    "min_gradient",
    "edge_threshold",
    "notes",
]


def read_png16(path: str | Path) -> np.ndarray:
    """读入灰度 PNG，返回二维 uint16 数组。

    8 位图会被左移 8 位映射到 16 位量程（保持相对亮度），其它模式报错。
    """
    with Image.open(path) as im:
        if im.mode not in ("I;16", "I", "L", "I;16B", "I;16L"):
            # 彩色输入不符合“去马赛克前灰度裁片”的约定。
            raise ValueError(f"仅支持灰度 PNG，实际模式 {im.mode}：{path}")
        arr = np.array(im)
    if arr.ndim != 2:
        raise ValueError(f"图像不是二维灰度：{path}")
    if arr.dtype == np.uint16:
        return arr
    if arr.dtype == np.uint8:
        return arr.astype(np.uint16) << 8
    raise ValueError(f"不支持的位深 dtype={arr.dtype}：{path}")


def write_png16(path: str | Path, image: np.ndarray) -> None:
    """原样写出 16 位灰度 PNG，可直接送入后续流程。

    Pillow 会把 uint16 二维数组存为 ``I;16`` PNG（不显式指定 mode，
    以兼容 Pillow 10/13 两代 API）。
    """
    if image.dtype != np.uint16 or image.ndim != 2:
        raise ValueError("write_png16 仅接受二维 uint16 数组")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(image).save(path, format="PNG")


def read_defect_csv(
    path: str | Path,
    frame: str = "sensor",
    crop_origin: tuple[int, int] = (0, 0),
) -> tuple[list[tuple[int, int]], list[str]]:
    """读取坏点坐标表。

    表头需含 row/col（可带 sensor_/crop_ 前缀）。
    ``frame='sensor'``（默认）时坐标按原传感器坐标给出，函数换算成裁片坐标；
    ``frame='crop'`` 时直接采用。返回 (裁片坐标列表, 原始行备注列表)。
    """
    origin_r, origin_c = crop_origin
    points: list[tuple[int, int]] = []
    raw_rows: list[str] = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        if reader.fieldnames is None:
            raise ValueError(f"坏点表缺少表头：{path}")
        headers = {h.strip().lower(): h for h in reader.fieldnames}

        def pick(*names: str) -> str | None:
            for n in names:
                if n in headers:
                    return headers[n]
            return None

        r_key = pick("sensor_row", "crop_row", "row", "y")
        c_key = pick("sensor_col", "crop_col", "col", "x")
        if not r_key or not c_key:
            raise ValueError(f"坏点表需包含 row/col 列，实际表头：{reader.fieldnames}")
        for row in reader:
            r_text, c_text = row[r_key].strip(), row[c_key].strip()
            if not r_text or not c_text:
                continue
            sr, sc = int(r_text), int(c_text)
            raw_rows.append(f"{sr},{sc}")
            if frame == "sensor":
                points.append((sr - origin_r, sc - origin_c))
            elif frame == "crop":
                points.append((sr, sc))
            else:
                raise ValueError("frame 只支持 'sensor' 或 'crop'")
    return points, raw_rows


def write_report_csv(path: str | Path, records: list[RepairRecord]) -> None:
    """写出逐点处置报告（坐标同时含裁片系与传感器系）。"""
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=REPORT_FIELDS)
        writer.writeheader()
        for rec in records:
            writer.writerow(
                {
                    "crop_row": rec.crop_row,
                    "crop_col": rec.crop_col,
                    "sensor_row": rec.sensor_row,
                    "sensor_col": rec.sensor_col,
                    "color": rec.color,
                    "original": rec.original,
                    "replacement": "" if rec.replacement is None else rec.replacement,
                    "status": rec.status,
                    "method": rec.method,
                    "n_references": rec.n_references,
                    "axes_used": "|".join(rec.axes_used),
                    "min_gradient": ""
                    if rec.min_gradient is None
                    else rec.min_gradient,
                    "edge_threshold": rec.edge_threshold,
                    "notes": rec.notes,
                }
            )


def write_unprocessed_csv(path: str | Path, records: list[RepairRecord]) -> int:
    """单独写出未处理清单，返回条数。"""
    bad = [r for r in records if r.status != "repaired"]
    write_report_csv(path, bad)
    return len(bad)
